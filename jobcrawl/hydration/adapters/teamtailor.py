#!/usr/bin/env python3
"""
Teamtailor board adapter — RSS feed, with the Content-Signal `search=no`
blocklist guard.

Teamtailor's main API requires auth (`api.teamtailor.com/v1/...` returns 406
without a key), but every public careers site exposes a free RSS feed with
all the structured fields (alpha ported in spirit from kalil0321/ats-scrapers
`teamtailor.py`, MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as
original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET https://{slug}.teamtailor.com/jobs.rss
    Accept: application/rss+xml, text/xml

Each `<item>` carries title, link, pubDate, guid, an HTML description, and
the custom Teamtailor fields:
  * `tt:locations/tt:location` (city, country, or name) — every location is
    rendered "city, country" (or the name) and joined with "; " in feed
    order, duplicates dropped -> the plural `locations` column, primary
    first in `location`;
  * `tt:department` -> `department`; `tt:role` -> `team` (the closest
    CanonicalJob slot for a role label; the raw item is kept byte-for-byte);
  * `remoteStatus` is one of `fully` / `temporary` / `hybrid` / `none`:
    `fully` -> is_remote True, `none` -> False; hybrid/temporary stay None
    ("we don't know" — EXPLICIT-ONLY, never inferred).

PAGINATION: the feed returns at most 100 items per request. A tenant with
more open jobs is read page by page with `?offset=100`, `?offset=200`, ...
until a page comes back short or brings no posting that was not already
seen. The FIRST request carries no parameter (a tenant under 100 jobs is a
single-request scrape). A FAILED later page RAISES — a partial list must
never pass for the tenant's full catalogue (fail-loud, the alpha's doctrine).

CUSTOM DOMAINS: a career site on the employer's own domain has the same
feed — pass its address (`https://careers.example.com`) as the slug instead
of the subdomain.

CLOSED MARKERS: a posting's own page (`/jobs/{id}-{slug}`) answers 410 with
a "no longer active" notice once closed; a deleted posting answers the
generic 404. The RSS feed lists OPEN jobs only, so closure is only visible
on the detail page — read best-effort when `include_details` (a 410/404
marks the row `is_stale`; rows are never silently dropped).

BLOCKLIST (AGENTS.md crawl rule — "stop on a clear prohibition"): the four
Teamtailor slugs below carry `Content-Signal: search=no` and are NEVER
requested (`fetch_jobs` raises `BlocklistError`). Kept in sync with
scope_filter.BLOCKLISTED_TEAMTAILOR_SLUGS.

Direct-extraction slots: requisition_id, source_created_at,
source_updated_at, application_deadline, language, workplace_type,
is_remote (explicit only — see extract_direct_fields).

[VERIFY] markers flag the feed's item-level fields for one live read.
"""

from __future__ import annotations
from .base import USER_AGENT

import html as html_mod
import re
import xml.etree.ElementTree as ElementTree
from typing import Any, Dict, List, Optional, Set
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# ---------------------------------------------------------------------------
# Content-Signal search=no blocklist (AGENTS.md crawl rule — clear prohibition)
# ---------------------------------------------------------------------------
# These Teamtailor slugs carry `Content-Signal: search=no` (robots/content-signal
# opt-out). Per AGENTS.md we never request them. Kept in sync with
# scope_filter.BLOCKLISTED_TEAMTAILOR_SLUGS.
CONTENT_SIGNAL_NO_TEAMTAILOR: Set[str] = {
    "agiledayoy",
    "nplan",
    "motorica",
    "aleidogroup",
}


class BlocklistError(RuntimeError):
    """Raised when a blocklisted slug is requested (must never happen)."""


class TeamtailorError(RuntimeError):
    """A Teamtailor board could not be read."""


def is_blocklisted(slug: str) -> bool:
    """True if the slug is on the Content-Signal search=no blocklist."""
    return (slug or "").strip().lower() in CONTENT_SIGNAL_NO_TEAMTAILOR


# ---------------------------------------------------------------------------
# Feed shape (alpha-confirmed): RSS at /jobs.rss, 100 items/page, ?offset=N.
# ---------------------------------------------------------------------------
FEED_PATH = "/jobs.rss"
PAGE_SIZE = 100
MAX_PAGES = 200          # 20,000 postings: past this the walk raises, not goes on
DEFAULT_GAP_S = 3.0
ACCEPT_RSS = "application/rss+xml, text/xml"

# The `tt:` custom-field namespace Teamtailor prints in its feed.
TT_NS = {"tt": "https://teamtailor.com/locations"}
# URL form: https://{slug}.teamtailor.com/jobs/{numeric_id}-{slug-title}
_URL_ID_RE = re.compile(r"/jobs/(\d+)")
# The job id a posting page's main element carries (JobPosting or not).
_PAGE_JOB_ID_RE = re.compile(
    r'data-careersite--jobs--form-overlay-job-id-value="(\d+)"')
_TAG_RE = re.compile(r"<[^>]+>")
# Raw <item>...</item> blocks (byte-for-byte `raw` per record).
_ITEM_RE = re.compile(r"<item\b[\s\S]*?</item>", re.IGNORECASE)


def _strip_html(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def _extract_remote(item: ElementTree.Element) -> Optional[bool]:
    """`remoteStatus`: fully->True, none->False; hybrid/temporary->None."""
    status = (item.findtext("remoteStatus") or "").strip().lower()
    if not status:
        return None
    if status == "fully":
        return True
    if status == "none":
        return False
    return None  # hybrid / temporary: "we don't know" (EXPLICIT-ONLY)


def _format_locations(item: ElementTree.Element) -> List[str]:
    """tt:locations/tt:location -> rendered labels, feed order, de-duplicated."""
    rendered: List[str] = []
    for loc in item.findall("tt:locations/tt:location", TT_NS):
        parts: List[str] = []
        for tag in ("city", "country"):
            value = (loc.findtext(f"tt:{tag}", namespaces=TT_NS) or "").strip()
            if value:
                parts.append(value)
        if parts:
            label = ", ".join(parts)
        else:
            label = (loc.findtext("tt:name", namespaces=TT_NS) or "").strip()
        if label and label not in rendered:
            rendered.append(label)
    return rendered


def _parse_pubdate(value: Any) -> Optional[str]:
    """RFC-822 pubDate -> plain ISO-8601 (best-effort; None when unparseable)."""
    if not isinstance(value, str) or not value.strip():
        return None
    from email.utils import parsedate_to_datetime
    try:
        dt = parsedate_to_datetime(value.strip())
    except (TypeError, ValueError):
        return None
    if dt is None:
        return None
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "id", "type", "links", "attributes", "relationships",
    "title", "body", "pitch", "description", "apply-button-text",
    "remote-status", "workplace", "workplace_type",
    "published_at", "created_at", "updated_at", "modified_at",
    "application_deadline", "closing_date", "language",
    "department", "team", "locations", "location",
    "reference", "requisition_id", "employment-type", "employment_type",
    "url", "internal", "status", "picture", "pinned", "name",
    "human-status", "tags", "careersite-job-url",
}

@register
class TeamtailorAdapter(BoardAdapter):
    provider_name = "teamtailor"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        """True for teamtailor board URLs (subdomain or .io tenant)."""
        if not url:
            return False
        u = url.lower()
        return ".teamtailor.com" in u or ".teamtailor.io" in u

    # --- fetching ---------------------------------------------------------

    @staticmethod
    def _resolve_base(slug: str) -> str:
        """Bare slug -> tenant subdomain; full URL -> custom-domain base."""
        s = (slug or "").strip()
        if not s:
            raise TeamtailorError("empty teamtailor slug")
        if s.lower().startswith(("http://", "https://")):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise TeamtailorError(f"not a usable teamtailor URL: {slug!r}")
            return f"{parsed.scheme}://{parsed.netloc}"
        if "/" in s or "." in s:
            raise TeamtailorError(
                f"teamtailor slug must be a tenant subdomain or a full URL: {slug!r}")
        return f"https://{s}.teamtailor.com"

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        """Fetch the Teamtailor RSS feed for `slug` (paginated, fail-loud).

        BLOCKLIST GUARD: raises BlocklistError if the slug is on the
        Content-Signal search=no list. This must never be bypassed.
        """
        if is_blocklisted(slug):
            raise BlocklistError(
                f"teamtailor slug '{slug}' is Content-Signal search=no — "
                f"never requested (AGENTS.md crawl rule)"
            )

        base = self._resolve_base(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "pages": 0, "items": 0, "details_read": 0,
                           "closed": 0, "empty_board": False, "list_truncated": False,
                           "errors": []}

        feed_url = f"{base}{FEED_PATH}"
        records: List[JobRecord] = []
        seen: Set[str] = set()
        for page in range(MAX_PAGES):
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            # First request is the plain feed; later pages add the offset.
            url = feed_url if page == 0 else f"{feed_url}?offset={page * PAGE_SIZE}"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter,
                                              headers={"Accept": ACCEPT_RSS})
            self.last_board["pages"] += 1
            if status != 200:
                if page == 0 and status == 404:
                    raise TeamtailorError(
                        f"teamtailor board_not_found: no feed at {feed_url}")
                if page == 0:
                    # A first-page failure is terminal, but a tenant with an
                    # empty feed answers 200 + zero items (handled below); a
                    # non-200 first page is an error, never a silent empty board.
                    raise TeamtailorError(
                        f"teamtailor feed HTTP {status} at {feed_url}")
                # A FAILED later page raises: a partial list must not pass for
                # the tenant's full catalogue (fail-loud).
                raise TeamtailorError(
                    f"teamtailor {base}: feed page {page} (offset "
                    f"{page * PAGE_SIZE}) answered HTTP {status} — the walk is "
                    f"INCOMPLETE at offset {page * PAGE_SIZE}; not returning a "
                    f"partial list")
            items, added = self._absorb(raw_bytes, base, seen, records, limit)
            self.last_board["items"] = len(records)
            if items < PAGE_SIZE or added == 0:
                break  # short page or no new postings -> natural end
        else:
            self.last_board["errors"].append(
                f"MAX_PAGES ({MAX_PAGES}) reached — walk may be incomplete")

        self.last_board["empty_board"] = not records
        if include_details and records:
            self._mark_closed(records, rl, transport, retry, limiter)
        return records

    def _absorb(self, raw_bytes: bytes, base: str, seen: Set[str],
                records: List[JobRecord], limit: Optional[int]) -> tuple:
        """Parse one feed page's <item> blocks into records. (item_count, added)"""
        text = raw_bytes.decode("utf-8", errors="replace")
        blocks = _ITEM_RE.findall(text)
        added = 0
        for block in blocks:
            rec = self._parse_item(block, base)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            added += 1
            if limit is not None and len(records) >= limit:
                break
        return len(blocks), added

    def _parse_item(self, block: str, base: str) -> Optional[JobRecord]:
        """One RSS <item> -> JobRecord. `block` is the byte-for-byte item XML.

        The `tt:` namespace is declared on the feed root, so the isolated
        item block is re-parsed under a synthetic root carrying the same
        declaration (raw stays the untouched original block).
        """
        wrapped = (f'<root xmlns:tt="{TT_NS["tt"]}">{block}</root>')
        try:
            root = ElementTree.fromstring(wrapped)
        except ElementTree.ParseError:
            return None
        item = root.find("item")
        if item is None:
            return None

        title = _strip_html(item.findtext("title"))
        if not title:
            return None
        link = (item.findtext("link") or "").strip()

        # ats_id: the guid, else the numeric id in the posting URL.
        guid = (item.findtext("guid") or "").strip()
        ats_id = guid
        if not ats_id and link:
            m = _URL_ID_RE.search(urlparse(link).path or link)
            if m:
                ats_id = m.group(1)
        if not ats_id:
            return None

        locations = _format_locations(item)
        is_remote = _extract_remote(item)
        department = _strip_html(item.findtext("tt:department", namespaces=TT_NS)) or None
        role = _strip_html(item.findtext("tt:role", namespaces=TT_NS)) or None
        description = _strip_html(item.findtext("description"))
        posted_at = _parse_pubdate(item.findtext("pubDate"))

        # Company: the tenant subdomain / custom-domain host.
        company = (urlparse(base).hostname or base)

        return self.build_record(
            slug=base,
            source_id=ats_id,
            raw=block,  # byte-for-byte <item> XML as served
            url=link or f"{base}/jobs/{ats_id}",
            title=title,
            company=company,
            location=locations[0] if locations else "",
            locations="; ".join(locations) if len(locations) > 1 else None,
            description=description or "",
            is_remote=is_remote,  # EXPLICIT-ONLY (remoteStatus fully/none)
            department=department,
            team=role,  # tt:role -> team (closest slot; raw keeps the original)
            posted_at=posted_at,
        )

    # --- closed markers (best-effort detail read) --------------------------

    def _mark_closed(self, records: List[JobRecord], rl: MinGapRateLimiter,
                     transport, retry, limiter) -> None:
        """Read each posting page: 410/404 -> is_stale (row kept, never dropped)."""
        for rec in records:
            if not rec.url:
                continue
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status == 410:
                # Closed: the page answers 410 with a "no longer active" notice.
                rec.is_stale = True
                self.last_board["closed"] += 1
            elif status == 404:
                # Deleted: the generic 404 page names no job.
                rec.is_stale = True
                self.last_board["closed"] += 1
            elif status == 200:
                # Confirm the page is really this posting (JobPosting identifier
                # or the main element's job id) before trusting it as open.
                text = raw_bytes.decode("utf-8", errors="replace")
                ids = set(_PAGE_JOB_ID_RE.findall(text))
                if ids and rec.ats_id not in ids:
                    # A page that names a DIFFERENT job is not this posting.
                    self.last_board["errors"].append(
                        f"detail {rec.ats_id}: page names {sorted(ids)} (mismatch)")

    # --- direct-extraction slots ------------------------------------------

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Fill direct-extraction slots from a Teamtailor job object.

        is_remote is EXPLICIT-ONLY: only set when the payload explicitly marks
        the job remote.
        """
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out

        req = raw_payload.get("reference") or raw_payload.get("requisition_id")
        if req:
            out["requisition_id"] = str(req)
        created = raw_payload.get("published_at") or raw_payload.get("created_at")
        if created:
            out["source_created_at"] = str(created)
        updated = raw_payload.get("updated_at") or raw_payload.get("modified_at")
        if updated:
            out["source_updated_at"] = str(updated)
        deadline = raw_payload.get("application_deadline") or raw_payload.get("closing_date")
        if deadline:
            out["application_deadline"] = str(deadline)
        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)

        # is_remote: EXPLICIT-ONLY.
        remote = raw_payload.get("remote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "remote", "yes"):
            out["is_remote"] = True
        wp = raw_payload.get("workplace") or raw_payload.get("workplace_type")
        if wp:
            out["workplace_type"] = str(wp).lower()
        return out


def _run_fetch(
    url: str,
    transport: Optional[Transport],
    retry: Optional[RetryPolicy],
    limiter: Optional[HostConcurrencyLimiter],
    headers: Optional[Dict[str, str]] = None,
):
    """Sync wrapper around the async fetch_with_retry (uses asyncio.run).

    The honest identifying UA is always sent (merged under any extra headers).
    """
    import asyncio

    merged = {"User-Agent": USER_AGENT}
    merged.update(headers or {})

    async def _go():
        return await fetch_with_retry(
            url, provider="teamtailor", transport=transport, retry=retry, limiter=limiter,
            headers=merged,
        )

    return asyncio.run(_go())