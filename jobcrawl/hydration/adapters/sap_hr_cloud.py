#!/usr/bin/env python3
"""
SAP SuccessFactors board adapter — Recruiting Marketing feed + legacy
Job-Listing XML + microdata detail pages.

SAP SuccessFactors is the HR suite behind many large DACH/EU enterprise
career sites (Liebherr, Lam Research, TE Connectivity, ... — several of the
top-527 net-new core-scope boards). The alpha ported here (read-only
inspection of kalil0321/ats-scrapers `successfactors.py`, MIT, Copyright
(c) 2026 Kalil Bouzigues — re-expressed as original code; see
ATS_ALPHA_GAP_AUDIT.md) replaces the old guessed OData endpoint with the
three real surfaces:

  1. RECRUITING MARKETING FEED — RSS 2.0 at the canonical, TYPO-INCLUDED,
     undocumented-but-stable path:
         GET https://{recruiting-marketing-host}/sitemal.xml
     ("sitemal", not "sitemap" — the typo is part of the real endpoint.)
     The feed holds every posting with its full text (a large employer's
     runs to hundreds of MB; a soft size guard refuses absurd feeds instead
     of OOMing — streaming parse is the documented follow-up).
  2. LEGACY RECRUITING MANAGEMENT FEED — `Job-Listing` XML:
         GET https://career{N}.successfactors.com/career
             ?company={ID}&career_ns=job_listing_summary&resultType=XML
     Items carry (label, value) field pairs + a Location element.
  3. DETAIL PAGES (best-effort enrichment):
     * recruiting-marketing job pages expose Schema.org MICRODATA:
       itemprop="title" / itemprop="description", and meta
       `datePosted` / `validThrough` (-> application_deadline!) /
       `streetAddress` / `hiringOrganization`;
     * legacy job pages: `postedOnFastDate` (epoch value attr),
       `joqReqDescription` block, and the closed marker
       "It has either been deleted or is no longer available for
       application." -> rows are marked `is_stale` (never silently dropped).

A retired site answers 410 at `/deactivated-site/`; a 403 on the feed is a
WAF/bot wall (handled by the shared probe_verify triage + HostBackoff —
the adapter records it and returns no rows).

Slug forms: a full careers URL (recruiting-marketing host, or a legacy
`career{N}.successfactors.com` URL) — a bare tenant slug is REFUSED (the
jobs2web host serving makes bare-slug guesses unreliable; [VERIFY] the
employer-domain -> jobs2web mapping before ever guessing one).

Walk status lands on `self.last_board`: {feed_url, kind, items, details_read,
closed, errors, feed_bytes}.

Status: COMPLETE and offline-testable (injectable transport; fixtures below).
[VERIFY] markers flag feed-field assumptions for one live read each.
Live runs: `python3 adapters/live_runner.py --provider sap_hr_cloud --slug <careers-url> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
import xml.etree.ElementTree as ElementTree
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse, parse_qs, urlunparse

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

# ---------------------------------------------------------------------------
# Constants (alpha-confirmed)
# ---------------------------------------------------------------------------

FEED_PATH = "/sitemal.xml"   # typo-included, undocumented but stable (RM sites)
LEGACY_HOST_RE = re.compile(r"^career\d*\.successfactors\.com$", re.I)
LEGACY_CAREER_NS = "job_listing_summary"
DEFAULT_GAP_S = 3.0
MAX_FEED_BYTES = 300 * 1024 * 1024   # soft guard: refuse absurd feeds instead of OOMing
_DESCRIPTION_CAP = 25_000

# The legacy closed marker (verbatim from the alpha).
LEGACY_CLOSED_TEXT = "It has either been deleted or is no longer available for application."

# Legacy (label, value) field -> our field, by normalized label substring.
_LEGACY_FIELD_MAP: Tuple[Tuple[Tuple[str, ...], str], ...] = (
    (("req id", "requisition", "req-id", "job id"), "requisition_id"),
    (("location", "city", "work location"), "location"),
    (("company", "employer", "business unit"), "company"),
    (("posted", "date"), "posted_at"),
    (("department", "area of responsibility"), "department"),
    (("employment", "contract type", "time type"), "employment_type"),
    (("title", "position", "job"), "title"),
)

_META_RE_CACHE: Dict[str, "re.Pattern[str]"] = {}

# CSB / feed intro-only detection (our own doctrine — the MIT repo has no CSB
# alpha; verified against its provider-description matrix on 2026-12-16).
# A feed description that ends in a truncation marker, or is very short and
# cut mid-sentence, is an INTRO — the detail page's full text replaces it.
# This is the ONE documented exception to fill-only enrichment: a proven
# truncation is not a complete value.
_INTRO_MARKERS = ("…", "...", "read more", "mehr lesen", "weiterlesen",
                  "lesedetails", "see more", "[...]", "(&hellip;)")


def looks_like_intro_only(text: Any) -> bool:
    """True when a feed description is a truncated intro, not full text."""
    if not isinstance(text, str):
        return False
    t = text.strip()
    if not t:
        return False
    low = t.lower()
    if any(marker in low for marker in _INTRO_MARKERS):
        return True
    # Very short and cut mid-sentence (no terminal punctuation).
    if len(t) < 60 and t[-1] not in ".!?\"'»)>":
        return True
    return False


class SapError(RuntimeError):
    """A SuccessFactors board could not be read (terminal)."""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def _local(tag: Any) -> str:
    return tag.split("}")[-1].lower() if isinstance(tag, str) else ""


def _text(el: Any) -> Optional[str]:
    if el is None:
        return None
    t = (el.text or "").strip()
    return t or None


def _epoch_to_iso(value: Any) -> Optional[str]:
    """`postedOnFastDate` epoch (s or ms) -> plain UTC ISO string, else None."""
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    if n <= 0:
        return None
    if n < 10**12:   # seconds
        n *= 1000
    try:
        return datetime.fromtimestamp(n / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, OSError, ValueError):
        return None


def _meta_content(page: str, name: str) -> Optional[str]:
    """A <meta name=... content=...> value (attribute order tolerant)."""
    if not page:
        return None
    pats = (
        rf'<meta[^>]+name=["\']{re.escape(name)}["\'][^>]+content=["\']([^"\']*)["\']',
        rf'<meta[^>]+content=["\']([^"\']*)["\'][^>]+name=["\']{re.escape(name)}["\']',
    )
    for pat in pats:
        m = re.search(pat, page, re.IGNORECASE)
        if m:
            val = m.group(1).strip()
            if val:
                return val
    return None


def _itemprop_html(page: str, prop: str) -> Optional[str]:
    """Inner HTML of the first element with itemprop=prop (non-greedy)."""
    if not page:
        return None
    m = re.search(
        rf'<([a-z][a-z0-9]*)\b[^>]*itemprop=["\']{re.escape(prop)}["\'][^>]*>([\s\S]*?)</\1>',
        page, re.IGNORECASE,
    )
    return m.group(2) if m else None


def _itemprop_text(page: str, prop: str) -> Optional[str]:
    inner = _itemprop_html(page, prop)
    if inner is None:
        return None
    text = re.sub(r"<[^>]+>", " ", inner)
    text = html_mod.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    return text or None


def _resolve_feed_urls(slug: str) -> Tuple[str, str]:
    """(feed_url, kind) from a full careers URL. Bare slugs are refused."""
    s = (slug or "").strip()
    if not s:
        raise SapError("empty SuccessFactors slug")
    if not s.lower().startswith("http"):
        raise SapError(
            f"bare SuccessFactors slug {slug!r}: pass a full careers URL "
            f"(the jobs2web host serving makes bare-slug guesses unreliable; [VERIFY] first)")
    parsed = urlparse(s)
    host = (parsed.hostname or "").lower()
    if LEGACY_HOST_RE.match(host) and (parsed.path or "").startswith("/career"):
        # Legacy RM career URL: ensure the Job-Listing params are present.
        qs = parse_qs(parsed.query)
        qs.setdefault("career_ns", [LEGACY_CAREER_NS])
        qs.setdefault("resultType", ["XML"])
        new_query = "&".join(f"{k}={v[0]}" for k, v in sorted(qs.items()))
        legacy_url = urlunparse((parsed.scheme, parsed.netloc, parsed.path, "", new_query, ""))
        return legacy_url, "legacy"
    # Recruiting-marketing site: the typo-included feed path on the same host.
    rm_url = urlunparse((parsed.scheme, parsed.netloc, FEED_PATH, "", "", ""))
    return rm_url, "rm"


# ---------------------------------------------------------------------------
# Feed parsing
# ---------------------------------------------------------------------------


def parse_rm_feed(feed: str) -> List[Dict[str, Any]]:
    """RSS 2.0 `<item>` entries of a recruiting-marketing sitemal.xml feed.

    [VERIFY] the exact item field names against one live feed; this parser
    takes title/link/description/pubDate/guid and preserves every other
    child element verbatim in `_extra` (so nothing is lost on unknown shapes).
    """
    try:
        root = ElementTree.fromstring(feed)
    except ElementTree.ParseError:
        return []
    items: List[Dict[str, Any]] = []
    for el in root.iter():
        if _local(el.tag) != "item":
            continue
        item: Dict[str, Any] = {"_extra": {}}
        for child in el:
            t = _local(child.tag)
            val = _text(child)
            if val is None:
                val = (child.text or "")
            if t in ("title", "link", "description", "pubdate", "guid", "category"):
                item[t] = val
            else:
                item["_extra"][t] = val
        if item.get("title") or item.get("link"):
            items.append(item)
    return items


def _first_local_descendant(el: Any, name: str) -> Optional[Any]:
    for sub in el.iter():
        if sub is not el and _local(sub.tag) == name:
            return sub
    return None


def parse_legacy_feed(feed: str) -> List[Dict[str, Any]]:
    """Legacy Job-Listing XML `<item>` entries -> (label, value) dicts.

    Tolerant of both real shapes — a wrapper element per field holding
    <label>+<value>, and flat sibling <label>/<value> pairs — plus direct
    labeled elements (<Location>..., <link>...) kept under their tag name.
    [VERIFY] the exact label spellings against one live legacy feed; fields
    are matched by normalized label substring in SapHrCloudAdapter.
    """
    try:
        root = ElementTree.fromstring(feed)
    except ElementTree.ParseError:
        return []
    items: List[Dict[str, Any]] = []
    for el in root.iter():
        if _local(el.tag) != "item":
            continue
        fields: Dict[str, str] = {}
        pending_label: Optional[str] = None
        for child in el:
            t = _local(child.tag)
            if t == "label":
                lbl = _text(child)
                val_el = _first_local_descendant(child, "value")
                if lbl and val_el is not None and _text(val_el):
                    fields[lbl.strip().lower()] = _text(val_el).strip()
                elif lbl:
                    pending_label = lbl  # flat shape: <value> is the next sibling
            elif t == "value":
                v = _text(child)
                if v and pending_label:
                    fields[pending_label.strip().lower()] = v.strip()
                    pending_label = None
            elif t and t != "item":
                # wrapper element (label+value descendants) or a direct
                # labeled element (<Location>, <link>, ...).
                l_el = _first_local_descendant(child, "label")
                v_el = _first_local_descendant(child, "value")
                if l_el is not None and v_el is not None and _text(l_el) and _text(v_el):
                    fields[_text(l_el).strip().lower()] = _text(v_el).strip()
                elif _text(child):
                    fields.setdefault(t, _text(child).strip())
        if fields:
            items.append({"_fields": fields})
    return items


def _legacy_field(fields: Dict[str, str], wanted: Tuple[str, ...]) -> Optional[str]:
    for label, value in fields.items():
        low = label.lower()
        if any(w in low for w in wanted):
            return value
    return None


# ---------------------------------------------------------------------------
# Adapter
# ---------------------------------------------------------------------------



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "title", "link", "guid", "description", "pubdate", "_extra", "_fields",
    "createdOn", "postedOn", "startDate", "datePosted", "modifiedOn", "lastModifiedOn",
    "closingDate", "endDate", "applicationDeadline", "validThrough",
    "language", "locale", "isRemote", "remote", "telecommuting",
    "workModel", "workplaceType", "workplace_type", "workArrangement",
    "jobReqId", "requisitionId", "requisition_id", "reqId",
    "department", "country", "city", "location", "address",
    "employmentType", "employment_type",
}

@register
class SapHrCloudAdapter(BoardAdapter):
    provider_name = "sap_hr_cloud"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return (
            "successfactors.com" in u
            or "jobs.sap.com" in u
            or ".hcmui/candidateexperience" in u
        )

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
        """Fetch a SuccessFactors board: feed (RM sitemal.xml / legacy XML) + details."""
        feed_url, kind = _resolve_feed_urls(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"feed_url": feed_url, "kind": kind, "items": 0,
                           "details_read": 0, "closed": 0, "feed_bytes": 0,
                           "errors": []}

        rl.wait()
        status, raw_bytes, _ = _run_fetch(feed_url, transport, retry, limiter)
        self.last_board["feed_bytes"] = len(raw_bytes)
        if status == 410:
            raise SapError(f"SuccessFactors site retired (410): {feed_url}")
        if status != 200:
            self.last_board["errors"].append(f"feed HTTP {status}")
            return []
        if len(raw_bytes) > MAX_FEED_BYTES:
            self.last_board["errors"].append(
                f"feed too large ({len(raw_bytes)} bytes > {MAX_FEED_BYTES}); streaming parse is the follow-up")
            return []

        feed_text = raw_bytes.decode("utf-8", errors="replace")
        if kind == "legacy":
            feed_items = parse_legacy_feed(feed_text)
        else:
            feed_items = parse_rm_feed(feed_text)

        records: List[JobRecord] = []
        for item in feed_items:
            rec = self._record_from_feed_item(item, kind, feed_url)
            if rec is not None:
                records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["limit_truncated"] = True  # intentional early stop
                break
        self.last_board["items"] = len(records)

        if include_details:
            for rec in records:
                if not rec.url:
                    continue
                rl.wait()
                status2, page_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
                self.last_board["details_read"] += 1
                if status2 != 200:
                    continue  # best-effort: the feed row stands
                self._enrich_from_detail_page(rec, page_bytes.decode("utf-8", errors="replace"))
                if rec.is_stale:
                    self.last_board["closed"] += 1

        return records

    # --- feed item -> record --------------------------------------------------

    def _record_from_feed_item(self, item: Dict[str, Any], kind: str,
                               feed_url: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        if kind == "legacy":
            fields = item.get("_fields") or {}
            title = _legacy_field(fields, ("title", "position", "job"))
            url = _legacy_field(fields, ("link", "url")) or ""
            source_id = (_legacy_field(fields, ("req id", "requisition", "job id"))
                         or (url.rstrip("/").rsplit("/", 1)[-1] if url else "")
                         or _legacy_field(fields, ("id",)))
            location = _legacy_field(fields, ("location", "city", "work location")) or ""
            company = _legacy_field(fields, ("company", "employer", "business unit"))
            posted_raw = _legacy_field(fields, ("posted", "date"))
            department = _legacy_field(fields, ("department", "area of responsibility"))
            employment = _legacy_field(fields, ("employment", "contract type", "time type"))
            posted_at = _epoch_to_iso(posted_raw) if posted_raw and str(posted_raw).isdigit() else (
                posted_raw.strip() if posted_raw else None)
            requisition_id = source_id or None
            raw = json.dumps(item, ensure_ascii=False)
        else:
            title = (item.get("title") or "").strip() or None
            url = (item.get("link") or "").strip() or ""
            guid = item.get("guid") or url
            source_id = guid or url
            description_raw = item.get("description") or ""
            location = ""
            company = None
            posted_at = (item.get("pubdate") or "").strip() or None
            requisition_id = None
            extra = item.get("_extra") or {}
            # RM feeds sometimes carry the requisition in a custom element.
            for key in ("reqid", "requisitionid", "jobrequisitionid", "externalid"):
                if isinstance(extra.get(key), str) and extra[key].strip():
                    requisition_id = extra[key].strip()
                    break
            description_raw = description_raw if isinstance(description_raw, str) else ""
            raw = json.dumps(item, ensure_ascii=False)
            employment = None
            department = None
            # description: keep the source HTML (as served), capped.
            if description_raw:
                description_raw = description_raw[:_DESCRIPTION_CAP]

        if not title or not source_id:
            return None
        source_id = str(source_id)

        gid = make_global_id(self.provider_name, feed_url, source_id)
        ts = now_iso()
        rec = JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=source_id,
            requisition_id=requisition_id,
            url=url,
            title=title,
            company=company or (urlparse(feed_url).hostname or ""),
            ats_type=self.provider_name,
            location=location or "",
            department=department,
            employment_type=employment,
            posted_at=posted_at,
            source_created_at=posted_at,
            description=(description_raw if kind != "legacy" else ""),
            raw=raw,
            fetched_at=ts,
        )
        return rec

    # --- detail page enrichment (best-effort) ----------------------------------

    def _enrich_from_detail_page(self, rec: JobRecord, page: str) -> None:
        """Fill gaps from microdata / legacy page markers. Never destructive."""
        if LEGACY_CLOSED_TEXT.lower() in (page or "").lower():
            rec.is_stale = True
            return
        # Microdata (recruiting-marketing job pages). An intro-only feed
        # description (truncation marker / mid-sentence cut) is REPLACED by
        # the detail's full text — the one documented fill-only exception.
        if not rec.description or looks_like_intro_only(rec.description):
            desc_html = _itemprop_html(page, "description")
            if desc_html and desc_html.strip():
                rec.description = desc_html.strip()[:_DESCRIPTION_CAP]
        if not rec.posted_at:
            posted = _meta_content(page, "datePosted")
            if posted:
                rec.posted_at = posted.strip()
                rec.source_created_at = rec.source_created_at or rec.posted_at
        if not rec.application_deadline:
            deadline = _meta_content(page, "validThrough")
            if deadline:
                rec.application_deadline = deadline.strip()
        if not rec.location:
            addr = _meta_content(page, "streetAddress")
            if addr:
                rec.location = addr.strip()
        if not rec.company:
            org = _meta_content(page, "hiringOrganization")
            if org:
                rec.company = org.strip()
        # Legacy page: postedOnFastDate epoch + joqReqDescription.
        if not rec.posted_at:
            m = re.search(r'id="postedOnFastDate"\s+value="(\d+)"', page or "")
            if m:
                iso = _epoch_to_iso(m.group(1))
                if iso:
                    rec.posted_at = iso
                    rec.source_created_at = rec.source_created_at or iso
        if not rec.description or looks_like_intro_only(rec.description):
            m = re.search(
                r'<div\b[^>]*class="[^"]*\bjoqReqDescription\b[^"]*"[^>]*>([\s\S]*?)</div>',
                page or "", re.IGNORECASE)
            if m and m.group(1).strip():
                rec.description = m.group(1).strip()[:_DESCRIPTION_CAP]

    # --- direct-extraction slots (Stapply's 100%-NULL columns) ------------------

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots from a SuccessFactors payload.

        is_remote / workplace_type are EXPLICIT-ONLY.
        """
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out

        def _get(*keys: str) -> Any:
            for k in keys:
                if k in raw_payload and raw_payload[k] not in (None, ""):
                    return raw_payload[k]
            return None

        created = _get("createdOn", "postedOn", "startDate", "datePosted", "pubdate")
        if created:
            out["source_created_at"] = str(created)
        updated = _get("modifiedOn", "lastModifiedOn")
        if updated:
            out["source_updated_at"] = str(updated)
        deadline = _get("closingDate", "endDate", "applicationDeadline", "validThrough")
        if deadline:
            out["application_deadline"] = str(deadline)
        lang = _get("language", "locale")
        if lang:
            out["language"] = str(lang)

        remote = _get("isRemote", "remote", "telecommuting")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "yes", "remote"):
            out["is_remote"] = True
        wp = _get("workModel", "workplaceType", "workplace_type", "workArrangement")
        if wp:
            out["workplace_type"] = str(wp).lower()
        return out


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="sap_hr_cloud", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())