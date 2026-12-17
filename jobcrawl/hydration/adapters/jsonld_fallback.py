#!/usr/bin/env python3
"""
Schema.org/JobPosting JSON-LD fallback extractor + `get_scraper_for_url`
auto-router.

Why this exists (audit-driven): the 527 net-new core-scope boards include
employer-branded `career_site:` boards (e.g. Rheinmetall, 1,378 jobs) and
long-tail carriers that no provider adapter pattern-matches. Most modern
career pages embed a Schema.org `JobPosting` JSON-LD block. A generic
extractor + URL auto-router gives every unknown carrier a best-effort path
without writing a bespoke adapter per tenant.

Extraction (stdlib only — no bs4):
  * find `<script type="application/ld+json">` blocks,
  * walk dict / list / `@graph` nesting for `@type` containing "JobPosting",
  * map to JobRecord fields (documented below), `raw` = the EXACT script-block
    text (byte-for-byte source retention),
  * blocks that do not parse as JSON are skipped (never fatal).

Mapping notes:
  * `datePosted` -> posted_at, `validThrough` -> application_deadline (plain
    ISO strings, no tz coercion).
  * `hiringOrganization` (dict or list) -> company (+ `url` -> company_website).
  * `jobLocation` (PostalAddress dict / list / Place) -> location
    ("locality, region"), country_iso (2-letter passthrough or a bounded
    country-name map), region.
  * `employmentType` (str or list) -> canonical enum; CONTRACTOR -> CONTRACT.
  * `baseSalary` MonetaryAmount/QuantitativeValue -> salary_min/max/currency/
    period (unitText) + summary.
  * `identifier` (PropertyValue or str) -> requisition_id, placeholder-filtered.
  * `jobLocationType == "TELECOMMUTE"` -> is_remote True (EXPLICIT-ONLY;
    absence stays None, never inferred False).
  * `occupationalCategory` -> job_category.

`get_scraper_for_url(url)` routes: registry pattern detectors first
(workday / company_pages greenhouse-lever-sr-oracle seeds / teamtailor / ...),
then the JSON-LD fallback as the last resort. It never invents a provider.

Licensing: the pattern (generic JSON-LD JobPosting fallback + sitemap-driven
career-site reading) is informed by kalil0321/ats-scrapers (MIT,
Copyright (c) 2026 Kalil Bouzigues) `career_site.py` / per-job JSON-LD
enrichment, re-expressed here as original code. See ATS_ALPHA_GAP_AUDIT.md.
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord, make_global_id, make_uuid, now_iso
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

# ---------------------------------------------------------------------------
# JSON-LD block discovery (+ double-encoded JSON and embedded SPA state blobs)
# ---------------------------------------------------------------------------

_JSONLD_BLOCK_RE = re.compile(
    r"<script[^>]+type=[\"']application/ld\+json[\"'][^>]*>([\s\S]*?)</script\s*>",
    re.IGNORECASE,
)

# Embedded SPA state blobs. `__NEXT_DATA__` is a pure-JSON script block; the
# others are JS assignments whose value is (often) a JSON object — decoded with
# a raw JSON decoder, and SKIPPED when the value is a JS expression (a Nuxt 2
# `__NUXT__` factory function is not JSON and must never be forced).
_NEXT_DATA_RE = re.compile(
    r"<script[^>]+id=[\"']__NEXT_DATA__[\"'][^>]*>([\s\S]*?)</script\s*>",
    re.IGNORECASE,
)
_JS_BLOB_MARKERS = (
    re.compile(r"window\.__NUXT__\s*=\s*"),
    re.compile(r"window\.__INITIAL_STATE__\s*=\s*"),
    re.compile(r"window\.__appData\s*=\s*"),
    re.compile(r"(?<!window\.)\b__INITIAL_STATE__\s*=\s*"),
)
_SPA_BLOB_MAX = 400_000  # never raw_decode a blob larger than this (runaway guard)


def _decode_json_block(block_text: str) -> Any:
    """json.loads, unwrapping DOUBLE/TRIPLE-encoded JSON strings (bounded).

    Some pages embed a JSON-LD block that is itself a quoted JSON string
    (`"{\"@type\":\"JobPosting\"...}"`); the inner string is decoded again so
    the JobPosting is still found. A value that stops being a JSON string is
    returned as-is; a non-JSON value raises JSONDecodeError (caller skips).
    """
    data = json.loads(block_text)
    for _ in range(3):
        if not isinstance(data, str):
            break
        stripped = data.strip()
        if not stripped:
            break
        try:
            data = json.loads(stripped)
        except (json.JSONDecodeError, ValueError):
            break
    return data


def _walk_postings(node: Any, captured: str, found: List[Tuple[Dict[str, Any], str]]) -> None:
    """Collect every schema.org JobPosting node (dict/list/@graph nesting)."""
    if isinstance(node, dict):
        at = node.get("@type")
        types = at if isinstance(at, list) else [at] if isinstance(at, str) else []
        if "JobPosting" in types:
            found.append((node, captured))
        graph = node.get("@graph")
        if graph is not None:
            _walk_postings(graph, captured, found)
        for value in node.values():
            if value is not graph:
                _walk_postings(value, captured, found)
    elif isinstance(node, list):
        for item in node:
            _walk_postings(item, captured, found)


def _scan_spa_blobs(text: str, found: List[Tuple[Dict[str, Any], str]]) -> None:
    """Harvest JobPosting nodes embedded in SPA state blobs (never fatal)."""
    decoder = json.JSONDecoder()
    # __NEXT_DATA__: a pure-JSON script block.
    for match in _NEXT_DATA_RE.finditer(text):
        block = match.group(1).strip()
        if not block or len(block) > _SPA_BLOB_MAX:
            continue
        try:
            data = _decode_json_block(block)
        except (json.JSONDecodeError, ValueError):
            continue
        _walk_postings(data, block, found)
    # JS-assigned blobs: raw_decode the JSON object after the `=` marker.
    for marker in _JS_BLOB_MARKERS:
        for match in marker.finditer(text):
            start = match.end()
            chunk = text[start:start + _SPA_BLOB_MAX]
            try:
                obj, _end = decoder.raw_decode(chunk.lstrip())
            except ValueError:
                continue  # a JS expression (Nuxt 2 factory), not JSON: skip
            _walk_postings(obj, chunk, found)


def extract_job_postings(html_text: str) -> List[Tuple[Dict[str, Any], str]]:
    """Return [(JobPosting dict, source text)] from an HTML page.

    Scans, in order: `<script type="application/ld+json">` blocks (with
    double/triple-encoded JSON unwrapped), then embedded SPA state blobs
    (`__NEXT_DATA__`, `__NUXT__`, `__INITIAL_STATE__`, `window.__appData`).
    Walks dict / list / `@graph` nesting for `@type` containing "JobPosting".
    A block/blob that fails to parse is SKIPPED (never fatal); `@type` may be
    a string or a list. `raw` for a JSON-LD block is its exact script text;
    for an SPA blob it is the enclosing blob source.
    """
    found: List[Tuple[Dict[str, Any], str]] = []
    text = html_text or ""

    for match in _JSONLD_BLOCK_RE.finditer(text):
        block_text = match.group(1).strip()
        if not block_text:
            continue
        try:
            data = _decode_json_block(block_text)
        except (json.JSONDecodeError, ValueError):
            continue  # never fatal: a malformed block is skipped
        _walk_postings(data, block_text, found)

    _scan_spa_blobs(text, found)
    return found


# ---------------------------------------------------------------------------
# RSS / Atom job feeds (a careers URL that serves a feed, not an HTML page)
# ---------------------------------------------------------------------------

_ATOM_NS = "http://www.w3.org/2005/Atom"
_FEED_HEAD_RE = re.compile(r"^\s*(?:<\?xml[^>]*\>\s*)?(?:<!--[\s\S]*?-->\s*)?"
                           r"(?:<\?[^\>]+\>\s*)?(<rss|<feed|<rdf)", re.IGNORECASE)


def _looks_like_feed(text: str) -> bool:
    head = (text or "").lstrip("\ufeff \t\r\n")[:400]
    return bool(_FEED_HEAD_RE.match(head))


def _ftext(value: Any) -> Optional[str]:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _feed_entries(root: Any) -> List[Tuple[Optional[str], Optional[str], Optional[str],
                                            Optional[str], Optional[str], str]]:
    """(title, url, description, date, id, raw_xml) from an RSS or Atom root."""
    import xml.etree.ElementTree as ElementTree
    tag = (root.tag.split("}")[-1] if isinstance(root.tag, str) else "").lower()
    out: List[Tuple[Optional[str], Optional[str], Optional[str], Optional[str],
                    Optional[str], str]] = []

    def raw_of(el: Any) -> str:
        try:
            return ElementTree.tostring(el, encoding="unicode")
        except Exception:
            return ""

    if tag == "rss" or tag == "rdf":
        channel = root.find("channel") if tag == "rss" else root
        if channel is None:
            return out
        items = channel.findall("item")
        for it in items:
            out.append((_ftext(it.findtext("title")), _ftext(it.findtext("link")),
                        _ftext(it.findtext("description")), _ftext(it.findtext("pubDate")),
                        _ftext(it.findtext("guid")), raw_of(it)))
    elif tag == "feed":  # Atom
        ns = f"{{{_ATOM_NS}}}"
        entries = root.findall(f"{ns}entry") or root.findall("entry")
        for en in entries:
            title = _ftext(en.findtext(f"{ns}title")) or _ftext(en.findtext("title"))
            link_el = en.find(f"{ns}link")
            if link_el is None:
                link_el = en.find("link")
            url = link_el.get("href") if link_el is not None else None
            desc = (_ftext(en.findtext(f"{ns}summary")) or _ftext(en.findtext(f"{ns}content"))
                    or _ftext(en.findtext("summary")) or _ftext(en.findtext("content")))
            date = (_ftext(en.findtext(f"{ns}updated")) or _ftext(en.findtext(f"{ns}published"))
                    or _ftext(en.findtext("updated")) or _ftext(en.findtext("published")))
            gid = _ftext(en.findtext(f"{ns}id")) or _ftext(en.findtext("id"))
            out.append((title, url.strip() if isinstance(url, str) else None, desc, date, gid,
                        raw_of(en)))
    return out


def _parse_feed_date(value: Optional[str]) -> Optional[str]:
    """RSS RFC-2822 / ISO-8601 -> 'YYYY-MM-DDTHH:MM:SSZ' UTC (naive tz kept).

    Same normaliser shape as teamtailor/varbi so feed `posted_at` values match
    the rest of the pipeline; unparseable strings pass through unchanged.
    """
    if not value or not value.strip():
        return None
    from datetime import datetime, timezone
    from email.utils import parsedate_to_datetime
    s = value.strip()
    try:
        dt = parsedate_to_datetime(s)
    except (TypeError, ValueError):
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            return s
    return (dt.astimezone(timezone.utc) if dt.tzinfo else dt).strftime("%Y-%m-%dT%H:%M:%SZ")


def extract_feed_job_records(xml_text: str, *, source_url: str = "",
                             provider: str = "jsonld_fallback") -> List[JobRecord]:
    """RSS/Atom `<item>`/`<entry>` -> JobRecords (None entries dropped).

    `raw` is the re-serialized `<item>`/`<entry>` element (ElementTree does not
    keep byte offsets); title/link/description/date/id map to the canonical
    slots. is_remote stays None (a feed carries no explicit remote flag).
    """
    import xml.etree.ElementTree as ElementTree
    from .base import make_global_id, make_uuid, now_iso

    try:
        root = ElementTree.fromstring(xml_text)
    except ElementTree.ParseError:
        return []
    records: List[JobRecord] = []
    ts = now_iso()
    for title, url, desc, date, gid, raw in _feed_entries(root):
        if not title:
            continue
        date = _parse_feed_date(date)
        ats_id = gid or url or ("feed:" + hashlib.sha1((title).encode()).hexdigest()[:16])
        rec_id = make_global_id(provider, source_url or url or title, str(ats_id))
        records.append(JobRecord(
            global_id=rec_id,
            uuid=make_uuid(provider, rec_id, ts),
            ats_id=str(ats_id),
            url=url or "",
            title=title,
            company="",
            ats_type=provider,
            location="",
            description=desc or "",
            is_remote=None,  # EXPLICIT-ONLY: a feed carries no remote flag
            posted_at=date,
            source_created_at=date,
            raw=raw,
            fetched_at=ts,
        ))
    return records


# ---------------------------------------------------------------------------
# Embedded ATS iframe routing (a career page hosting an ATS widget in an iframe)
# ---------------------------------------------------------------------------

_IFRAME_SRC_RE = re.compile(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", re.IGNORECASE)


def find_embedded_ats_urls(html_text: str) -> List[Tuple[str, str]]:
    """[(iframe_src, provider)] for iframes whose src routes to a real provider.

    The fallback itself is never returned (that would loop); only URLs a
    registry detector recognises are listed.
    """
    from . import registry
    out: List[Tuple[str, str]] = []
    for match in _IFRAME_SRC_RE.finditer(html_text or ""):
        src = match.group(1).strip()
        if not src.lower().startswith("http"):
            continue
        provider = registry.detect(src)
        if provider and provider != "jsonld_fallback":
            out.append((src, provider))
    return out


def route_via_embedded_iframes(html_text: str) -> Optional[Tuple[type, str, str, str]]:
    """(cls, src, provider, reason) for the FIRST embedded iframe that routes to
    a registry provider (one level; never re-routes to the fallback)."""
    from . import registry
    for src, provider in find_embedded_ats_urls(html_text):
        cls = registry.get_adapter(provider)
        if cls is not None:
            return cls, src, provider, f"embedded iframe -> {provider}"
    return None


# ---------------------------------------------------------------------------
# Field mapping helpers
# ---------------------------------------------------------------------------

_EMPLOYMENT_MAP = {
    "FULL_TIME": "FULL_TIME",
    "PART_TIME": "PART_TIME",
    "CONTRACT": "CONTRACT",
    "CONTRACTOR": "CONTRACT",
    "INTERN": "INTERN",
    "INTERNSHIP": "INTERN",
    "TEMPORARY": "TEMPORARY",
    "OTHER": None,  # no canonical equivalent -> stay None
}

# Bounded country-name -> ISO-2 map (documented heuristic; anything else
# passes through only when already 2 letters).
_COUNTRY_NAME_ISO = {
    "GERMANY": "DE", "DEUTSCHLAND": "DE", "AUSTRIA": "AT", "ÖSTERREICH": "AT",
    "OESTERREICH": "AT", "SWITZERLAND": "CH", "SCHWEIZ": "CH",
    "UNITED STATES": "US", "USA": "US", "UNITED KINGDOM": "GB",
    "FRANCE": "FR", "NETHERLANDS": "NL", "IRELAND": "IE", "POLAND": "PL",
    "ITALY": "IT", "SPAIN": "ES", "SWEDEN": "SE", "NORWAY": "NO",
    "DENMARK": "DK", "FINLAND": "FI", "BELGIUM": "BE", "LUXEMBOURG": "LU",
    "CZECHIA": "CZ", "CZECH REPUBLIC": "CZ", "HUNGARY": "HU", "ROMANIA": "RO",
}

_UNIT_PERIOD = {"YEAR": "YEAR", "MONTH": "MONTH", "WEEK": "WEEK",
                "DAY": "DAY", "HOUR": "HOUR"}


def _text(value: Any) -> Optional[str]:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _country_iso(value: Any) -> Optional[str]:
    s = _text(value)
    if not s:
        return None
    up = s.upper()
    if len(up) == 2 and up.isalpha():
        return up
    return _COUNTRY_NAME_ISO.get(up)


def _map_location(value: Any) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """jobLocation (dict | list | Place) -> (location, country_iso, region)."""
    if isinstance(value, list):
        for item in value:
            loc, ctry, reg = _map_location(item)
            if loc or ctry or reg:
                return loc, ctry, reg
        return None, None, None
    if not isinstance(value, dict):
        return None, None, None
    # Place form: {"@type": "Place", "name": "..."}
    name = _text(value.get("name"))
    addr = value.get("address") if isinstance(value.get("address"), dict) else (
        value if "addressLocality" in value or "addressCountry" in value else None)
    locality = _text(addr.get("addressLocality")) if addr else None
    region = _text(addr.get("addressRegion")) if addr else None
    country = _country_iso(addr.get("addressCountry")) if addr else None
    if not (locality or region or country or name):
        return None, None, None
    location = ", ".join(p for p in (locality, region) if p) or name
    return location, country, region


def _map_employment_type(value: Any) -> Optional[str]:
    if isinstance(value, list):
        value = value[0] if value else None
    s = _text(value)
    if not s:
        return None
    norm = s.strip().upper().replace("-", "_").replace(" ", "_")
    return _EMPLOYMENT_MAP.get(norm)


def _map_salary(value: Any) -> Dict[str, Any]:
    """baseSalary MonetaryAmount -> dict of salary fields (empty when absent)."""
    out: Dict[str, Any] = {}
    if not isinstance(value, dict):
        return out
    currency = _text(value.get("currency"))
    if currency:
        out["salary_currency"] = currency.upper()[:6]
    inner = value.get("value")
    sal_min = sal_max = None
    period = None
    if isinstance(inner, dict):
        unit = _text(inner.get("unitText"))
        if unit:
            period = _UNIT_PERIOD.get(unit.strip().upper())
        v = inner.get("minValue")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            sal_min = float(v)
        v = inner.get("maxValue")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            sal_max = float(v)
        if sal_min is None:
            v = inner.get("value")
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                sal_min = float(v)
    elif isinstance(inner, (int, float)) and not isinstance(inner, bool):
        sal_min = float(inner)
    if sal_max is None and sal_min is not None:
        sal_max = sal_min
    if sal_min is not None:
        out["salary_min"] = sal_min
    if sal_max is not None:
        out["salary_max"] = sal_max
    if period:
        out["salary_period"] = period
    if sal_min is not None or sal_max is not None:
        cur = out.get("salary_currency", "")
        if sal_min == sal_max:
            base = f"{cur} {sal_min:,.0f}".strip()
        else:
            lo = f"{sal_min:,.0f}" if sal_min is not None else "?"
            hi = f"{sal_max:,.0f}" if sal_max is not None else "?"
            base = f"{cur} {lo}-{hi}".strip()
        out["salary_summary"] = f"{base} / {period.lower()}" if period else base
    return out


def _normalize_posted_at(value: Optional[str]) -> Optional[str]:
    """Normalize `datePosted` to ISO-8601.

    - Date-only values ('YYYY-MM-DD') are preserved as date-only.
    - Datetime values are normalized to UTC ISO-8601 ('YYYY-MM-DDTHH:MM:SSZ').
    - Space-separated datetimes like '2026-09-01 00:00:00' are accepted.
    - Naive datetimes are assumed UTC.
    - Unparseable values pass through unchanged so nothing is silently lost.
    """
    if not value or not value.strip():
        return None
    raw = value.strip()
    s = raw
    # Space-separated date/time -> ISO 'T' separator.
    if " " in s and "T" not in s:
        s = s.replace(" ", "T", 1)
    # Date-only: keep stable.
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return s
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return raw
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _ats_id_from_url(url: Optional[str]) -> Optional[str]:
    """Extract a numeric/slug posting ID from a URL path.

    Tries the last non-empty path segment that looks like a posting id
    (numeric id >= 3 digits, or a slug-like hyphenated segment), skipping
    generic path words like 'job', 'jobs', 'career', etc. Returns None when
    no plausible id segment is found, so the caller falls back to
    `url:<hash>`.
    """
    if not url:
        return None
    path = urlparse(url).path or ""
    segments = [seg for seg in path.split("/") if seg]
    _GENERIC = frozenset({
        "job", "jobs", "career", "careers", "position", "positions",
        "vacancy", "vacancies", "posting", "postings", "listing", "listings",
        "apply", "apply-now", "join-us", "werkstudent", "stellen",
    })
    for seg in reversed(segments):
        low = seg.lower()
        if low in _GENERIC:
            continue
        if seg.isdigit() and len(seg) >= 3:
            return seg
        if re.fullmatch(r"\d+(?:-\d+)+", seg) and len(seg) >= 5:
            return seg
        if re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)+", seg, re.IGNORECASE) and len(seg) >= 3:
            return seg
    return None


def _map_identifier(value: Any) -> Optional[str]:
    """identifier (str | PropertyValue dict | list) -> requisition id or None."""
    from .canonical45 import is_real_requisition_id

    if isinstance(value, list):
        value = value[0] if value else None
    if isinstance(value, dict):
        value = value.get("value")
    return is_real_requisition_id(value)


def job_posting_to_record(
    posting: Dict[str, Any],
    raw_block: str,
    *,
    source_url: str = "",
    provider: str = "jsonld_fallback",
) -> Optional[JobRecord]:
    """Map one JobPosting JSON-LD object to a JobRecord (None if unusable)."""
    title = _text(posting.get("title"))
    if not title:
        return None  # a posting without a title says nothing

    org = posting.get("hiringOrganization")
    if isinstance(org, list):
        org = org[0] if org else None
    company = _text(org.get("name")) if isinstance(org, dict) else _text(org)
    company_website = _text(org.get("url")) if isinstance(org, dict) else None

    location, country_iso, region = _map_location(posting.get("jobLocation"))

    identifier = _map_identifier(posting.get("identifier"))

    url = _text(posting.get("url")) or source_url
    ats_id = identifier or _ats_id_from_url(url) or ("url:" + hashlib.sha1((source_url or title).encode()).hexdigest()[:16])

    sal = _map_salary(posting.get("baseSalary"))

    emp_raw = posting.get("employmentType")
    if isinstance(emp_raw, list):
        emp_raw = emp_raw[0] if emp_raw else None

    occ = posting.get("occupationalCategory")
    if isinstance(occ, dict):
        occ = occ.get("name")

    is_remote: Optional[bool] = None
    if _text(posting.get("jobLocationType")) == "TELECOMMUTE":
        is_remote = True

    gid = make_global_id(provider, source_url or url, ats_id)
    ts = now_iso()
    description = posting.get("description")
    return JobRecord(
        global_id=gid,
        uuid=make_uuid(provider, gid, ts),
        ats_id=str(ats_id),
        requisition_id=identifier,
        url=url,
        title=title,
        company=company or "",
        ats_type=provider,
        location=location or "",
        country_iso=country_iso,
        region=region,
        is_remote=is_remote,
        **sal,
        employment_type=_map_employment_type(emp_raw),
        job_category=_text(occ),
        description=description if isinstance(description, str) else "",
        posted_at=_normalize_posted_at(posting.get("datePosted")),
        apply_url=_text(posting.get("applicationContact", {}).get("url"))
        if isinstance(posting.get("applicationContact"), dict) else None,
        company_website=company_website,
        source_created_at=_normalize_posted_at(posting.get("datePosted")),
        application_deadline=_text(posting.get("validThrough")),
        workplace_type="remote" if is_remote else None,
        raw=raw_block,  # BYTE-FOR-BYTE source script block
        fetched_at=ts,
    )


# ---------------------------------------------------------------------------
# The fallback adapter
# ---------------------------------------------------------------------------


@register
class JsonLdFallbackAdapter(BoardAdapter):
    """Last-resort adapter: reads a careers URL's Schema.org JobPosting blocks.

    `slug` is the careers page URL (one posting per page — the common
    career_site shape). `fetch_jobs` fetches that page and extracts its
    JobPosting block(s). Boards whose listings live behind a sitemap are a
    documented follow-up (the MIT `career_site.py` sitemap-walk pattern is
    the port path; this adapter covers the per-page extraction now).
    """

    provider_name = "jsonld_fallback"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {"embedded": None}

    @staticmethod
    def detect(url: str) -> bool:
        # NEVER pattern-routed: the last resort is chosen explicitly by
        # get_scraper_for_url when no provider detector matches.
        return False

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,  # accepted for runner uniformity; unused
    ) -> List[JobRecord]:
        url = (slug or "").strip()
        if not url.startswith("http"):
            return []
        rl = rate_limiter or MinGapRateLimiter(2.0)
        rl.wait()
        status, body, _ = _run_fetch(url, transport, retry, limiter)
        if status != 200:
            return []
        text = body.decode("utf-8", errors="replace")

        # RSS/Atom feed: the URL serves a feed, not an HTML page.
        if _looks_like_feed(text):
            recs = extract_feed_job_records(text, source_url=url)
            return recs[:limit] if limit is not None else recs

        records: List[JobRecord] = []
        for posting, raw_block in extract_job_postings(text):
            rec = job_posting_to_record(posting, raw_block, source_url=url)
            if rec is not None:
                records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        if records:
            return records

        # Embedded ATS iframe: a career page hosting an ATS widget in an
        # iframe routes back through get_scraper_for_url (ONE level; the
        # fallback never re-routes to itself, so no loop). A failed delegate
        # leaves the page's own empty result.
        route = route_via_embedded_iframes(text)
        if route is not None:
            cls, src, provider, reason = route
            self.last_board["embedded"] = {"src": src, "provider": provider,
                                           "reason": reason}
            return self._delegate(cls, src, limit=limit, transport=transport,
                                  retry=retry, limiter=limiter,
                                  rate_limiter=rate_limiter)
        return records

    @staticmethod
    def _delegate(cls: type, slug: str, *, limit: Optional[int], transport,
                  retry, limiter, rate_limiter) -> List[JobRecord]:
        """Call a provider adapter with only the kwargs its signature accepts.

        Adapter fetch_jobs signatures vary (some predate `rate_limiter`), so
        the supported kwargs are inspected; a delegate that fails leaves the
        page's own empty result (never a crash, never a loop).
        """
        import inspect

        instance = cls()
        try:
            params = inspect.signature(instance.fetch_jobs).parameters
        except (TypeError, ValueError):
            params = {}
        kwargs: Dict[str, Any] = {"transport": transport}
        for name, value in (("retry", retry), ("limiter", limiter),
                            ("rate_limiter", rate_limiter), ("limit", limit)):
            if name in params:
                kwargs[name] = value
        try:
            recs = instance.fetch_jobs(slug, **kwargs)
            return recs if isinstance(recs, list) else []
        except Exception:
            return []


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="jsonld_fallback", transport=transport,
            retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())


# ---------------------------------------------------------------------------
# Auto-router
# ---------------------------------------------------------------------------


def get_scraper_for_url(url: str) -> Tuple[Optional[type], str, str]:
    """Route a careers URL to an adapter.

    Returns (adapter_class_or_None, strategy, reason):
      * strategy "registry"        — a provider detector matched (workday,
                                     company_pages seeds, teamtailor, ...);
      * strategy "jsonld_fallback" — no provider pattern matched; use the
                                     Schema.org JobPosting extractor;
      * strategy "none"            — empty/unusable URL.

    The router never invents a provider: unmatched URLs go to the JSON-LD
    fallback, and an empty URL routes to nothing.
    """
    from . import registry  # local import: registry loads providers (incl. this one)

    if not url or not str(url).strip():
        return None, "none", "empty url"
    provider = registry.detect(str(url))
    if provider:
        cls = registry.get_adapter(provider)
        if cls is not None:
            return cls, "registry", f"provider={provider}"
    return JsonLdFallbackAdapter, "jsonld_fallback", "no registry pattern match; Schema.org JobPosting fallback"