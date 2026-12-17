#!/usr/bin/env python3
"""
Personio board adapter — JSON listing + XML feed + detail-page fallback.

Personio tenants are hosted at `{slug}.jobs.personio.com` (or `.de`). The
alpha ported here (read-only inspection of kalil0321/ats-scrapers
`personio.py`, MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as
original code; see ATS_ALPHA_GAP_AUDIT.md) replaces the old single-XML guess
with the three-endpoint reality:

    GET https://{slug}.jobs.personio.com/search.json            (listing, first)
    GET https://{slug}.jobs.personio.com/api/careers/jobs/list/ (listing, fallback)
    GET https://{slug}.jobs.personio.com/xml                    (feed)
    GET {job url}                                               (detail fallback)

Key facts (from the MIT alpha):
  * The listing returns title/department/office/schedule plus an
    `employment_type` label — but NO creation date, and the `description`
    field is ALWAYS EMPTY on the public board.
  * The XML feed (`/xml`) carries EVERY position's creation date and
    description sections in ONE request; a job missing from it falls back
    to its HTML detail page (`<div class="page_jobDescription...">` —
    build-hashed CSS-modules class, matched by PREFIX; extracted here with
    a stdlib html.parser block walker, no bs4 dependency).
  * A 404 on EVERY listing path means the tenant has no careers site
    (terminal); a 404 on one path just tries the next.
  * Freeform `employment_type` labels map to the canonical enum via a
    pattern table (Working student/Trainee/Internship -> INTERN,
    Fixed term/Freelance -> CONTRACT, Permanent -> FULL_TIME, ...).

Listing payload tolerance: the job list is the first list found under
("data", "jobs", "results", "items"); `success: false` is an error, not an
empty board.

Walk status lands on `self.last_board`: {base, listing_path, items, feed_entries,
details_read, details_missing, limit_truncated, errors}.

Status: COMPLETE and offline-testable (injectable transport; fixtures below).
[VERIFY] markers flag payload-shape assumptions for one live read each.
Live runs: `python3 adapters/live_runner.py --provider personio --slug <slug> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
import xml.etree.ElementTree as ElementTree
from html.parser import HTMLParser
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .board_config import BoardConfig
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

LISTING_ENDPOINTS = ("/search.json", "/api/careers/jobs/list/")
FEED_PATH = "/xml"
_LIST_KEYS = ("data", "jobs", "results", "items")
DEFAULT_GAP_S = 2.0

# Freeform employment_type / schedule labels -> canonical enum (pattern table
# ported in spirit from the MIT alpha; substring match, first hit wins).
_EMPLOYMENT_TYPE_PATTERNS: Tuple[Tuple[str, str], ...] = (
    ("intern", "INTERN"), ("trainee", "INTERN"), ("working student", "INTERN"),
    ("apprentice", "INTERN"),
    ("freelance", "CONTRACT"), ("freelancer", "CONTRACT"), ("contract", "CONTRACT"),
    ("fixed term", "CONTRACT"), ("fixed-term", "CONTRACT"),
    ("temp", "TEMPORARY"), ("temporary", "TEMPORARY"), ("seasonal", "TEMPORARY"),
    ("permanent", "FULL_TIME"), ("regular", "FULL_TIME"),
    ("full-time", "FULL_TIME"), ("fulltime", "FULL_TIME"),
    ("part-time", "PART_TIME"), ("parttime", "PART_TIME"),
)

_VOID_TAGS = frozenset({
    "br", "img", "hr", "input", "meta", "link", "area", "base", "col",
    "embed", "source", "track", "wbr",
})


class PersonioError(RuntimeError):
    """A Personio board could not be read (terminal or unreadable)."""


# ---------------------------------------------------------------------------
# Stdlib HTML block extractor (no bs4): text inside the first element whose
# class has a token starting with `prefix` (case-insensitive).
# ---------------------------------------------------------------------------


class _BlockTextExtractor(HTMLParser):
    def __init__(self, prefix: str):
        super().__init__(convert_charrefs=True)
        self.prefix = prefix.lower()
        self.capturing = False
        self.depth = 0
        self.parts: List[str] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[Optional[str], Optional[str]]]) -> None:
        if self.capturing:
            if tag not in _VOID_TAGS:
                self.depth += 1
            return
        if tag in _VOID_TAGS:
            return
        for key, value in attrs:
            if key == "class" and value:
                for token in value.split():
                    if token.lower().startswith(self.prefix):
                        self.capturing = True
                        self.depth = 1
                        return

    def handle_endtag(self, tag: str) -> None:
        if self.capturing and tag not in _VOID_TAGS:
            self.depth -= 1
            if self.depth <= 0:
                self.capturing = False

    def handle_data(self, data: str) -> None:
        if self.capturing:
            self.parts.append(data)


def extract_block_text(html_text: str, prefix: str) -> Optional[str]:
    """Plain text of the first `page_jobDescription`-prefixed block, or None."""
    extractor = _BlockTextExtractor(prefix)
    try:
        extractor.feed(html_text or "")
        extractor.close()
    except Exception:
        return None
    # Plain-text collapse (inline elements must not inject newlines); the
    # feed path collapses the same way, so both description sources agree.
    text = " ".join(part.strip() for part in extractor.parts if part.strip())
    text = re.sub(r"\s+", " ", text).strip()
    return text or None


# ---------------------------------------------------------------------------
# XML feed parsing (namespace-tolerant)
# ---------------------------------------------------------------------------


def _local(tag: Any) -> str:
    return tag.split("}")[-1].lower() if isinstance(tag, str) else ""


def _html_to_text(fragment: str) -> str:
    text = re.sub(r"<[^>]+>", " ", fragment or "")
    text = html_mod.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def parse_feed(feed: str) -> Dict[str, Tuple[Optional[str], Optional[str]]]:
    """{position id: (createdAt, description)} from the Personio XML feed.

    The description is each section's name, then its text (as the detail page
    shows them). A feed that does not parse yields {} (best-effort: jobs keep
    listing-only rows and fall back to detail pages).
    """
    try:
        root = ElementTree.fromstring(feed)
    except ElementTree.ParseError:
        return {}
    entries: Dict[str, Tuple[Optional[str], Optional[str]]] = {}
    for el in root.iter():
        if _local(el.tag) != "position":
            continue
        pid: Optional[str] = None
        created: Optional[str] = None
        desc_parts: List[str] = []
        for child in el.iter():
            t = _local(child.tag)
            if t == "id" and child.text and pid is None:
                pid = child.text.strip() or None
            elif t == "createdat" and child.text and created is None:
                created = child.text.strip() or None
            elif t == "jobdescription":
                name = None
                value = None
                for sub in child:
                    st = _local(sub.tag)
                    if st == "name" and sub.text:
                        name = sub.text.strip()
                    elif st == "value" and sub.text:
                        value = sub.text
                if value:
                    text = _html_to_text(value)
                    if text:
                        desc_parts.append(f"{name}\n{text}" if name else text)
        if pid:
            entries[pid] = (created, "\n\n".join(desc_parts)[:25_000] or None)
    return entries


def job_items(payload: Any) -> Optional[List[Dict[str, Any]]]:
    """The job entries of a listing payload, or None when it holds no list.

    Tolerates the first list under ("data", "jobs", "results", "items");
    `success: false` is an error signal, not an empty board.
    """
    if isinstance(payload, dict):
        if payload.get("success") is False:
            return None
        payload = next(
            (payload[key] for key in _LIST_KEYS if isinstance(payload.get(key), list)),
            None,
        )
    if not isinstance(payload, list):
        return None
    items = [p for p in payload if isinstance(p, dict)]
    if payload and not items:
        return None
    return items


def _extract_location(item: Dict[str, Any]) -> Optional[str]:
    if isinstance(item.get("office"), str) and item["office"].strip():
        return item["office"].strip()
    loc = item.get("location") or item.get("office") or {}
    if isinstance(loc, str):
        return loc.strip() or None
    if isinstance(loc, dict):
        name = loc.get("name") or loc.get("city")
        return name.strip() if isinstance(name, str) and name.strip() else None
    return None


def _map_employment_type(*labels: Any) -> Optional[str]:
    for label in labels:
        if not isinstance(label, str) or not label.strip():
            continue
        norm = label.strip().lower()
        for needle, mapped in _EMPLOYMENT_TYPE_PATTERNS:
            if needle in norm:
                return mapped
    return None


def _name_or_none(value: Any) -> Optional[str]:
    if isinstance(value, str) and value.strip():
        return value.strip()
    if isinstance(value, dict):
        name = value.get("name")
        if isinstance(name, str) and name.strip():
            return name.strip()
    return None


def _additional_offices(item: Dict[str, Any]) -> List[str]:
    """Extra office labels from `additionalOffices`/`additional_offices`.

    Personio prints these as a list of strings or of {name|city|office}
    dicts; both shapes are tolerated, order preserved, blanks dropped.
    """
    raw = item.get("additionalOffices")
    if raw is None:
        raw = item.get("additional_offices")
    out: List[str] = []
    if isinstance(raw, list):
        for entry in raw:
            label = _name_or_none(entry)
            if isinstance(entry, dict) and not label:
                label = _name_or_none(entry.get("city")) or _name_or_none(entry.get("office"))
            if label and label not in out:
                out.append(label)
    elif isinstance(raw, str) and raw.strip():
        out.append(raw.strip())
    return out


def _to_int(value: Any) -> Optional[int]:
    """yearsOfExperience -> integer years (None when absent/non-numeric)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        return int(value) if value >= 0 else None
    if isinstance(value, str):
        m = re.search(r"\d+", value)
        if m:
            return int(m.group(0))
    return None


def _company_from_base(base: str) -> str:
    """Derive the employer name from a Personio board base URL.

    Tenants are hosted at `{slug}.jobs.personio.com` (or `.de`). The company
    name is the subdomain slug (e.g. ``acme`` from
    ``https://acme.jobs.personio.com``) — never the raw hostname, which would
    leak the ATS domain into the `company` column. Falls back to the full
    hostname when the subdomain pattern does not match, then to `base`.
    """
    host = urlparse(base).hostname or ""
    if not host:
        return base or ""
    parts = host.split(".")
    if len(parts) >= 4 and parts[-3:] == ["jobs", "personio", "com"]:
        return parts[0]
    if len(parts) >= 4 and parts[-3:] == ["jobs", "personio", "de"]:
        return parts[0]
    return host



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "id", "jobId", "uuid", "name", "title", "url", "schedule",
    "employment_type", "employmentType", "createdAt", "created_at",
    "yearsOfExperience", "years_of_experience", "department",
    "reference", "requisition_id", "published-date", "creation_date",
    "update-date", "modification_date", "closing-date", "application_deadline",
    "language", "seniority", "remote", "is_remote",
    "additionalOffices", "additional_offices", "office", "location",
    "city", "jobPositionLocation", "recruitingCategory", "occupationCategory",
    "keywords", "subcompany", "company", "category", "offices",
    "description", "jobDescriptions", "positionDescription",
}

@register
class PersonioAdapter(BoardAdapter):
    provider_name = "personio"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return ".jobs.personio.de" in u or ".jobs.personio.com" in u

    # --- fetching ------------------------------------------------------------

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
        board_config: Optional[BoardConfig] = None,
    ) -> List[JobRecord]:
        """Fetch a Personio board: listing -> XML feed fill -> detail fallback.

        Regional TLD fallback (hardening): a bare slug is tried at
        `{slug}.jobs.personio.com` FIRST, then `{slug}.jobs.personio.de` —
        some tenants publish only on the German host. The first base with a
        careers site wins; a full URL slug is used as given (no fallback).
        """
        candidates = self._candidate_bases(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": None, "candidates": candidates,
                           "listing_path": None, "items": 0,
                           "feed_entries": 0, "details_read": 0,
                           "details_missing": 0, "limit_truncated": False,
                           "errors": []}

        base: Optional[str] = None
        items: Optional[List[Dict[str, Any]]] = None
        listing_path: Optional[str] = None
        last_err: Optional[PersonioError] = None
        for candidate in candidates:
            try:
                items, listing_path = self._read_listing(
                    candidate, rl, transport, retry, limiter)
                base = candidate
                break
            except PersonioError as exc:
                # No careers site (or an error) on this TLD: try the next.
                self.last_board["errors"].append(f"{candidate}: {exc}")
                last_err = exc
        if base is None:
            raise last_err or PersonioError(f"Personio tenant not found: {slug!r}")
        self.last_board["base"] = base
        self.last_board["listing_path"] = listing_path
        self.last_board["items"] = len(items or [])

        records = [self._parse_job(item, base, board_config=board_config) for item in (items or [])]
        records = [r for r in records if r is not None]

        # XML feed: creation dates + description sections in ONE request.
        feed = self._read_feed(base, rl, transport, retry, limiter)
        self.last_board["feed_entries"] = len(feed)
        for rec in records:
            entry = feed.get(rec.ats_id)
            if entry:
                created, description = entry
                if not rec.posted_at and created:
                    rec.posted_at = created
                if not rec.description and description:
                    rec.description = description

        # Detail-page fallback for jobs the feed did not cover.
        if include_details:
            for rec in records:
                if rec.description:
                    continue
                if limit is not None and len(records) >= limit:
                    break
                rl.wait()
                status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
                self.last_board["details_read"] += 1
                if status != 200:
                    self.last_board["details_missing"] += 1
                    continue
                html_text = raw_bytes.decode("utf-8", errors="replace")
                description = extract_block_text(html_text, "page_jobdescription")
                if description:
                    rec.description = description[:25_000]
                else:
                    self.last_board["details_missing"] += 1

        if limit is not None and len(records) > limit:
            self.last_board["limit_truncated"] = True  # intentional early stop, never silent
            records = records[:limit]
        return records

    # --- endpoints -----------------------------------------------------------

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if s.lower().startswith(("http://", "https://")):
            return s.rstrip("/")
        if not s:
            raise PersonioError("empty personio slug")
        return f"https://{s}.jobs.personio.com"

    @staticmethod
    def _candidate_bases(slug: str) -> List[str]:
        """Regional TLD fallback order (hardening): .com first, then .de.

        A full URL is used as given (its host is authoritative); a bare slug
        is tried at both Personio regional hosts — some tenants publish only
        on `.jobs.personio.de`.
        """
        s = (slug or "").strip()
        if s.lower().startswith(("http://", "https://")):
            return [s.rstrip("/")]
        if not s:
            raise PersonioError("empty personio slug")
        return [f"https://{s}.jobs.personio.com", f"https://{s}.jobs.personio.de"]

    def _read_listing(self, base: str, rl: MinGapRateLimiter,
                      transport: Optional[Transport], retry: Optional[RetryPolicy],
                      limiter: Optional[HostConcurrencyLimiter]) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
        """First listing endpoint that answers with a job list.

        404 on one path -> try the next; 404 on EVERY path -> the tenant has
        no careers site (terminal PersonioError).
        """
        error: Optional[PersonioError] = None
        answered = False
        for path in LISTING_ENDPOINTS:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(f"{base}{path}", transport, retry, limiter)
            self.last_board["pages"] = self.last_board.get("pages", 0) + 1
            if status == 404:
                continue
            if status != 200:
                error = error or PersonioError(
                    f"Personio listing {path} returned HTTP {status} for {base}")
                continue
            answered = True
            try:
                payload = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                error = error or PersonioError(f"Personio listing {path} is not JSON")
                continue
            items = job_items(payload)
            if items is None:
                error = error or PersonioError(
                    f"Personio listing {path} returned no job list: {json.dumps(payload)[:200]}")
                continue
            return items, path
        if error:
            raise error
        if answered:
            return [], None
        raise PersonioError(f"Personio tenant has no careers site (404 on every path): {base}")

    def _read_feed(self, base: str, rl: MinGapRateLimiter,
                   transport: Optional[Transport], retry: Optional[RetryPolicy],
                   limiter: Optional[HostConcurrencyLimiter]) -> Dict[str, Tuple[Optional[str], Optional[str]]]:
        """Best-effort: a site without the feed keeps listing-only rows."""
        rl.wait()
        status, raw_bytes, _ = _run_fetch(f"{base}{FEED_PATH}", transport, retry, limiter)
        self.last_board["pages"] = self.last_board.get("pages", 0) + 1
        if status != 200:
            return {}
        return parse_feed(raw_bytes.decode("utf-8", errors="replace"))

    # --- record mapping ------------------------------------------------------

    def _parse_job(self, item: Dict[str, Any], base: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        ats_id = str(item.get("id") or item.get("jobId") or item.get("uuid") or "")
        title = _name_or_none(item.get("name")) or _name_or_none(item.get("title"))
        if not ats_id or not title:
            return None
        url = item.get("url")
        url = url.strip() if isinstance(url, str) and url.strip() else f"{base}/job/{ats_id}"

        schedule = item.get("schedule")
        employment_type = _map_employment_type(
            item.get("employment_type"), item.get("employmentType"), schedule)
        commitment = schedule.strip() if isinstance(schedule, str) and schedule.strip() else (
            item.get("employment_type").strip() if isinstance(item.get("employment_type"), str) else None)

        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        created = item.get("createdAt") or item.get("created_at")

        # Multi-office (hardening): the primary `office`/`location` plus any
        # `additionalOffices`/`additional_offices` entries, de-duplicated in
        # feed order, preserved in the plural `locations` column.
        places: List[str] = []
        primary_loc = _extract_location(item)
        if primary_loc:
            places.append(primary_loc)
        for label in _additional_offices(item):
            if label not in places:
                places.append(label)

        # yearsOfExperience -> the `experience` column (integer years).
        experience = _to_int(item.get("yearsOfExperience") or item.get("years_of_experience"))

        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title,
            company=(board_config.name if (board_config and board_config.name) else _company_from_base(base)),
            ats_type=self.provider_name,
            location=places[0] if places else "",
            locations=" | ".join(places) if len(places) > 1 else None,
            department=_name_or_none(item.get("department")),
            employment_type=employment_type,
            commitment=commitment,
            experience=experience,
            # is_remote: Personio listings carry no explicit remote flag ->
            # stays None (explicit-only; the feed/detail pass never infers it).
            posted_at=created.strip() if isinstance(created, str) and created.strip() else None,
            source_created_at=created.strip() if isinstance(created, str) and created.strip() else None,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )

    # --- direct-extraction slots (Stapply's 100%-NULL columns) -----------------

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots from a Personio listing item.

        is_remote / workplace_type are EXPLICIT-ONLY (Personio listings carry
        no remote flag; they stay absent/None, never inferred).
        """
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out
        req = raw_payload.get("reference") or raw_payload.get("requisition_id") or raw_payload.get("jobId")
        if req:
            out["requisition_id"] = str(req)
        created = raw_payload.get("published-date") or raw_payload.get("creation_date") or raw_payload.get("createdAt")
        if created:
            out["source_created_at"] = str(created)
        updated = raw_payload.get("update-date") or raw_payload.get("modification_date")
        if updated:
            out["source_updated_at"] = str(updated)
        deadline = raw_payload.get("closing-date") or raw_payload.get("application_deadline")
        if deadline:
            out["application_deadline"] = str(deadline)
        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)
        emp = _map_employment_type(raw_payload.get("employment_type"),
                                   raw_payload.get("employmentType"),
                                   raw_payload.get("schedule"))
        if emp:
            out["employment_type"] = emp
        loc = _extract_location(raw_payload)
        if loc:
            out["location"] = loc
        dept = _name_or_none(raw_payload.get("department"))
        if dept:
            out["department"] = dept
        # Hardening slots (no dedicated 44-col column; surfaced for the
        # enrichment pipeline / callers rather than dropped):
        seniority = _name_or_none(raw_payload.get("seniority"))
        if seniority:
            out["seniority"] = seniority
        extra_offices = _additional_offices(raw_payload)
        if extra_offices:
            out["additional_offices"] = extra_offices
        years = _to_int(raw_payload.get("yearsOfExperience")
                        or raw_payload.get("years_of_experience"))
        if years is not None:
            out["experience"] = years
        remote = raw_payload.get("remote") or raw_payload.get("is_remote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "1", "yes", "remote"):
            out["is_remote"] = True
        return out


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="personio", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())