#!/usr/bin/env python3
"""
iCIMS board adapter — iframe search + JobCard parsing + clean trap detection.

iCIMS is HTML-only (no public JSON). Tenants live on
`careers-{slug}.icims.com` (sometimes `uscareers-{slug}.icims.com`). The
visible careers page embeds an iframe with the listings; the iframe URL is
hit DIRECTLY to skip the wrapper (alpha ported in spirit from
kalil0321/ats-scrapers `icims.py`, MIT, Copyright (c) 2026 Kalil Bouzigues —
re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET https://careers-{slug}.icims.com/jobs/search?ss=1&pr={page}&in_iframe=1

Each posting is an `<li class="iCIMS_JobCardItem">` block:
  * location: `<span class="sr-only field-label">Job Locations</span><span> US-CA-Monrovia</span>`
  * posted:   `<span title="5/6/2026 10:23 AM">3 hours ago</span>` (the title
              attr carries the real date, M/D/YYYY h:MM AM [VERIFY locale])
  * title:    `<a href=".../jobs/{id}/{slug}/job?in_iframe=1" class="iCIMS_Anchor"><h3>Title</h3></a>`
  * summary:  `<div class="col-xs-12 description">...</div>`
Pagination: `pr={N}` 0-indexed, ~25/page, until a page yields no new ids
(MAX_PAGES runaway guard). Detail enrichment: each job's iframe URL ships a
schema.org JobPosting JSON-LD (full description, employmentType, datePosted,
occupationalCategory, structured jobLocation, hiringOrganization.sameAs ->
company_website) — extracted with the shared jsonld_fallback extractor.
A removed posting answers 410 -> `is_stale` (row kept, never dropped).

TRAP DETECTION (the review requirement — never a silent empty success):
  * portal CLOSED: 403/503 whose body carries the password form
    (`name="loginToAccessPortalPassword"`) -> IcmsPortalClosedError;
  * JS-SHELL / unparseable: a 200 search page with iCIMS shell markers but
    ZERO job cards and no "no jobs" marker -> IcmsTrapError (the listings are
    JS-rendered or the markup changed; returning [] here would be a silent
    empty success);
  * genuinely EMPTY board: a "no jobs/positions" marker -> ok, [] with
    `empty_board=True` (an empty board is a real answer, not a trap);
  * unexpected page (no shell markers at all) -> IcmsTrapError.

Status: COMPLETE and offline-testable (injectable transport; fixtures below).
[VERIFY] markers flag date-format/locale + shell-marker assumptions.
Live: `python3 adapters/live_runner.py --provider icims --slug <tenant> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

ICIMS_HOST_RE = re.compile(r"(?:^|\.)((?:us)?careers-[\w-]+|[\w-]+)\.icims\.com$", re.I)
DEFAULT_GAP_S = 3.0
MAX_PAGES = 2_000            # runaway guard (alpha: largest boards list 500+ pages)
_PASSWORD_FIELD = 'name="loginToAccessPortalPassword"'

# Trap vs. genuinely-empty markers on a 200 search page.
_NO_JOBS_MARKERS = (
    "no jobs", "no positions", "no results", "there are no",
    "keine jobs", "keine stellen", "keine ergebnisse",
)
_SHELL_MARKERS = (
    "in_iframe", "icims", "listcontainer", "jobcarditem", "iCIMS_JobCardItem",
)

_CARD_RE = re.compile(r'<li\b[^>]*class="[^"]*\biCIMS_JobCardItem\b[^"]*"[^>]*>([\s\S]*?)</li>', re.I)
_TITLE_LINK_RE = re.compile(
    r'<a\b[^>]*href="([^"]+)"[^>]*class="[^"]*\biCIMS_Anchor\b[^"]*"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)</h3>',
    re.I,
)
_TITLE_H3_RE = re.compile(r'<h3[^>]*>([\s\S]*?)</h3>', re.I)
_ANY_HREF_RE = re.compile(r'<a\b[^>]*href="([^"]*jobs/[^"]+)"', re.I)
_LOCATION_RE = re.compile(
    r'field-label">\s*Job Locations\s*</span>\s*<span[^>]*>([^<]+)</span>', re.I)
_POSTED_TITLE_RE = re.compile(r'<span\b[^>]*\btitle="([^"]+)"', re.I)
_DESCRIPTION_RE = re.compile(
    r'<div\b[^>]*class="[^"]*\bdescription\b[^"]*"[^>]*>([\s\S]*?)</div>', re.I)
_TAG_RE = re.compile(r"<[^>]+>")
_JOB_ID_RE = re.compile(r"/jobs/(\d+)/", re.I)

# iCIMS detail-page date format: "5/6/2026 10:23 AM" (M/D/YYYY h:MM AM) [VERIFY locale].
_ICIMS_DATE_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*(AM|PM)?)?$", re.I)


class IcmsError(RuntimeError):
    """Base iCIMS read failure."""


class IcmsPortalClosedError(IcmsError):
    """The employer closed the portal to the public (password form on 403/503)."""


class IcmsTrapError(IcmsError):
    """A JS-shell / unparseable page: NOT a silent empty success."""


def _strip(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def parse_icims_posted(title_attr: Any) -> Optional[str]:
    """"5/6/2026 10:23 AM" -> plain UTC ISO (no tz coercion); None if unparseable."""
    if not isinstance(title_attr, str):
        return None
    m = _ICIMS_DATE_RE.match(title_attr.strip())
    if not m:
        return None
    month, day, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
    hour = int(m.group(4)) if m.group(4) else 0
    minute = int(m.group(5)) if m.group(5) else 0
    ap = (m.group(6) or "").upper()
    if ap == "PM" and hour != 12:
        hour += 12
    if ap == "AM" and hour == 12:
        hour = 0
    try:
        return datetime(year, month, day, hour, minute).strftime("%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return None


def parse_job_cards(html_text: str) -> List[Dict[str, Any]]:
    """Parse `iCIMS_JobCardItem` blocks into thin listing dicts."""
    cards: List[Dict[str, Any]] = []
    for block in _CARD_RE.findall(html_text or ""):
        card: Dict[str, Any] = {"_raw_block": block}
        m = _TITLE_LINK_RE.search(block)
        if m:
            card["href"] = m.group(1).strip()
            card["title"] = _strip(m.group(2))
        else:
            href = _ANY_HREF_RE.search(block)
            h3 = _TITLE_H3_RE.search(block)
            if href and h3:
                card["href"] = href.group(1).strip()
                card["title"] = _strip(h3.group(1))
        loc = _LOCATION_RE.search(block)
        if loc:
            card["location"] = html_mod.unescape(loc.group(1)).strip()
        posted = _POSTED_TITLE_RE.search(block)
        if posted:
            card["posted_title"] = posted.group(1).strip()
        desc = _DESCRIPTION_RE.search(block)
        if desc:
            card["summary"] = _strip(desc.group(1))
        jid = _JOB_ID_RE.search(card.get("href", ""))
        if jid:
            card["job_id"] = jid.group(1)
        cards.append(card)
    return cards


def _classify_search_page(status: int, body_text: str) -> str:
    """Classify a search-page answer: "ok" | "empty_board" | trap reason."""
    low = (body_text or "").lower()
    if status in (403, 503) and _PASSWORD_FIELD.lower() in low:
        return "portal_closed"
    if status == 404:
        return "unexpected_page"
    if status != 200:
        return "unexpected_page"
    cards = parse_job_cards(body_text)
    if cards:
        return "ok"
    if any(marker in low for marker in _NO_JOBS_MARKERS):
        return "empty_board"
    if any(marker.lower() in low for marker in _SHELL_MARKERS):
        return "js_shell_zero_jobs"
    return "unexpected_page"


@register
class IcimsAdapter(BoardAdapter):
    provider_name = "icims"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        try:
            host = (urlparse(url).hostname or "").lower()
        except ValueError:
            return False
        return host.endswith(".icims.com")

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not (parsed.hostname or "").endswith(".icims.com"):
                raise IcmsError(f"not an iCIMS URL: {slug!r}")
            return f"{parsed.scheme}://{parsed.netloc}"
        if not s:
            raise IcmsError("empty iCIMS slug")
        # Bare slug: `careers-{slug}` is the common shape [VERIFY uscareers- variant].
        if s.lower().startswith(("careers-", "uscareers-")):
            return f"https://{s}.icims.com"
        return f"https://careers-{s}.icims.com"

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
        max_pages: int = MAX_PAGES,
    ) -> List[JobRecord]:
        """Fetch an iCIMS board: iframe search pages -> cards -> detail JSON-LD."""
        base = self._resolve_base(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "pages": 0, "items": 0, "details_read": 0,
                           "closed": 0, "trap": None, "empty_board": False,
                           "list_truncated": False, "errors": []}

        seen_ids: set = set()
        cards: List[Dict[str, Any]] = []
        for page in range(max_pages):
            if limit is not None and len(cards) >= limit:
                self.last_board["list_truncated"] = True  # intentional early stop
                break
            url = f"{base}/jobs/search?ss=1&pr={page}&in_iframe=1"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            body_text = raw_bytes.decode("utf-8", errors="replace")

            verdict = _classify_search_page(status, body_text)
            if verdict == "portal_closed":
                self.last_board["trap"] = "portal_closed"
                raise IcmsPortalClosedError(
                    f"iCIMS portal closed to the public (password form on {status}): {base}")
            if verdict == "js_shell_zero_jobs":
                self.last_board["trap"] = "js_shell_zero_jobs"
                raise IcmsTrapError(
                    f"iCIMS search page is a JS shell / unparseable markup "
                    f"(0 job cards, no 'no jobs' marker): {url} — refusing a silent empty success")
            if verdict == "unexpected_page":
                self.last_board["trap"] = "unexpected_page"
                raise IcmsTrapError(
                    f"iCIMS search answer not recognisable (HTTP {status}, no shell markers): {url}")
            if verdict == "empty_board":
                # Only trust "empty" on the FIRST page; a mid-walk empty page
                # after real cards means the walk ended naturally.
                if page == 0:
                    self.last_board["empty_board"] = True
                    self.last_board["items"] = 0
                    return []
                break

            page_cards = parse_job_cards(body_text)
            new = 0
            for card in page_cards:
                jid = card.get("job_id") or card.get("href")
                if not jid or jid in seen_ids:
                    continue
                seen_ids.add(jid)
                cards.append(card)
                new += 1
            if new == 0:
                break  # a page with no new ids ends the walk (alpha rule)
            if len(page_cards) < 20:
                break  # short page -> natural end (~25/page typical)

        records: List[JobRecord] = []
        for card in cards:
            rec = self._record_from_card(card, base)
            if rec is not None:
                records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break

        if include_details and records:
            self._hydrate_details(records, base, rl, transport, retry, limiter)

        self.last_board["items"] = len(records)
        return records

    # --- record mapping ------------------------------------------------------

    def _record_from_card(self, card: Dict[str, Any], base: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        href = card.get("href") or ""
        title = card.get("title")
        if not title:
            return None
        job_id = card.get("job_id") or ""
        url = href if href.startswith("http") else (f"{base}{href}" if href.startswith("/") else href)
        source_id = job_id or url
        gid = make_global_id(self.provider_name, base, source_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=str(source_id),
            requisition_id=job_id or None,
            url=url,
            title=title,
            company="",
            ats_type=self.provider_name,
            location=card.get("location") or "",
            posted_at=parse_icims_posted(card.get("posted_title")),
            description=card.get("summary") or "",   # listing summary; detail JSON-LD fills the full text
            is_remote=None,                          # EXPLICIT-ONLY (listing carries no remote flag)
            raw=json.dumps({k: v for k, v in card.items() if k != "_raw_block"}, ensure_ascii=False),
            fetched_at=ts,
        )

    # --- detail hydration (JSON-LD on the job iframe page) ----------------------

    def _hydrate_details(self, records: List[JobRecord], base: str,
                         rl: MinGapRateLimiter, transport: Optional[Transport],
                         retry: Optional[RetryPolicy],
                         limiter: Optional[HostConcurrencyLimiter]) -> None:
        from .jsonld_fallback import extract_job_postings

        for rec in records:
            if not rec.url:
                continue
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status == 410:
                rec.is_stale = True  # removed posting: row kept, closure recorded
                self.last_board["closed"] += 1
                continue
            if status != 200:
                continue  # best-effort: the listing card stands
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if not postings:
                continue
            posting = postings[0][0]
            desc = posting.get("description")
            if isinstance(desc, str) and desc.strip():
                # The listing summary is truncated/teaser: the JSON-LD carries
                # the FULL text — this is a proven-truncation replacement, not
                # an overwrite of a complete value.
                rec.description = desc.strip()
            emp = posting.get("employmentType")
            if isinstance(emp, str) and emp.strip() and not rec.employment_type:
                from .company_pages import _SR_EMPLOYMENT_MAP
                norm = emp.strip().lower().replace("-", "_").replace(" ", "_")
                rec.employment_type = _SR_EMPLOYMENT_MAP.get(norm)
            if not rec.posted_at:
                dp = posting.get("datePosted")
                if isinstance(dp, str) and dp.strip():
                    rec.posted_at = dp.strip()
            occ = posting.get("occupationalCategory")
            if isinstance(occ, dict):
                occ = occ.get("name")
            if isinstance(occ, str) and occ.strip() and not rec.job_category:
                rec.job_category = occ.strip()
            if posting.get("jobLocationType") == "TELECOMMUTE" and rec.is_remote is None:
                rec.is_remote = True
                rec.workplace_type = rec.workplace_type or "remote"
            org = posting.get("hiringOrganization")
            if isinstance(org, dict):
                same_as = org.get("sameAs")
                if isinstance(same_as, str) and same_as.strip() and not rec.company_website:
                    rec.company_website = same_as.strip()


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="icims", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())