#!/usr/bin/env python3
"""
Paylocity board adapter (8 boards in the 5,936-board set).

Paylocity public recruiting boards live under
`https://recruiting.paylocity.com` (alpha ported in spirit from
kalil0321/ats-scrapers `paylocity.py`, MIT, Copyright (c) 2026 Kalil
Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

  * the board page embeds its job data as `window.pageData = {...}` JSON —
    extracted here with a raw JSON decode (no JS execution);
  * retired AND unknown boards, and job pages of postings no longer
    active, redirect to the "Job Not Found" page
    (`/recruiting/jobs/jobnotfound`) — a board landing there is
    board_not_found; a detail landing there marks the row `is_stale`
    (row kept, closure recorded);
  * job pages answer slowly (seconds), so detail reads are best-effort:
    the listing row survives a failed detail.

HONESTY NOTE: the pageData envelope keys and the search-page pagination
shape are NOT pinned by the alpha's public docstring — every row key is
read TOLERANTLY (Id/JobId/ID, Title/Name/JobTitle, City/State/Country,
EmploymentType/JobType, DatePosted/...) and marked [VERIFY] for one live
read each. An unreadable pageData is an ERROR, never an empty board.
The country field is ISO 3166 alpha-3 on Paylocity rows (mapped to alpha-2
where known; unknown codes leave country_iso unset — never guessed).

Routing: `detect()` matches `recruiting.paylocity.com` hosts; the board
URL itself is provider-specified (board paths carry an internal id).

Live: `python3 adapters/live_runner.py --provider paylocity --url https://recruiting.paylocity.com/Recruiting/Jobs/All/<id>/<slug> --limit N --live`.
"""

from __future__ import annotations

import json
import re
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

BASE_URL = "https://recruiting.paylocity.com"
DETAIL_URL = BASE_URL + "/Recruiting/Jobs/Details/{job_id}"
BOARD_NOT_FOUND_PATH = "/recruiting/jobs/jobnotfound"
BOARD_NOT_FOUND_MARKER = "job not found"
DEFAULT_GAP_S = 3.0

_PAGE_DATA_RE = re.compile(r"\bwindow\.pageData\s*=\s*")

# [VERIFY] envelope keys holding the job list.
_JOBS_KEYS = ("Jobs", "jobs", "jobSearchResults", "JobSearchResults", "Results", "results")

# [VERIFY] row keys (first hit wins; Paylocity prints PascalCase).
_ID_KEYS = ("Id", "JobId", "ID", "id")
_TITLE_KEYS = ("Title", "Name", "JobTitle", "title")
_TYPE_KEYS = ("EmploymentType", "JobType", "Type", "employmentType")
_POSTED_KEYS = ("DatePosted", "PostedDate", "postedDate", "DateCreated")
_LOCATION_KEYS = ("Location", "location", "JobLocation")
_CITY_KEYS = ("City", "city")
_STATE_KEYS = ("State", "state", "StateProvince")
_COUNTRY_KEYS = ("Country", "country")

_EMPLOYMENT_TYPE_MAP = {
    "FULL_TIME": "FULL_TIME", "FULLTIME": "FULL_TIME",
    "PART_TIME": "PART_TIME", "PARTTIME": "PART_TIME",
    "CONTRACT": "CONTRACT", "CONTRACTOR": "CONTRACT",
    "TEMPORARY": "TEMPORARY", "SEASONAL": "TEMPORARY",
    "INTERN": "INTERN", "INTERNSHIP": "INTERN",
}

# JobLocation.Country is ISO 3166 alpha-3; full names accepted too.
# Unknown codes leave country_iso unset (never guessed).
_COUNTRY_CODES = {
    "AUS": "AU", "AUT": "AT", "BEL": "BE", "BRA": "BR", "CAN": "CA",
    "CANADA": "CA", "CHE": "CH", "CHN": "CN", "DEU": "DE", "DNK": "DK",
    "ESP": "ES", "FIN": "FI", "FRA": "FR", "GBR": "GB", "IND": "IN",
    "IRL": "IE", "ITA": "IT", "JPN": "JP", "MEX": "MX", "MEXICO": "MX",
    "NLD": "NL", "NOR": "NO", "NZL": "NZ", "POL": "PL", "PRT": "PT",
    "SWE": "SE", "UNITED STATES": "US", "USA": "US",
}


class PaylocityError(RuntimeError):
    """A Paylocity board could not be read."""


def _extract_page_data(text: str) -> Optional[Dict[str, Any]]:
    m = _PAGE_DATA_RE.search(text or "")
    if not m:
        return None
    decoder = json.JSONDecoder()
    try:
        obj, _end = decoder.raw_decode(text[m.end():].lstrip())
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def _find_jobs(page_data: Dict[str, Any]) -> Optional[List[Any]]:
    for key in _JOBS_KEYS:
        v = page_data.get(key)
        if isinstance(v, list):
            return v
    # One level down (envelope nesting varies by tenant) [VERIFY].
    for v in page_data.values():
        if isinstance(v, dict):
            for key in _JOBS_KEYS:
                inner = v.get(key)
                if isinstance(inner, list):
                    return inner
    return None


def _first(item: Dict[str, Any], keys: Tuple[str, ...]) -> Optional[str]:
    for key in keys:
        v = item.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return str(v)
    return None


def _is_job_not_found(status: int, url: str, text: str,
                      headers: Optional[Dict[str, str]] = None) -> bool:
    """Job-Not-Found detection: redirect target, landing path, or page marker."""
    path = (urlparse(url).path or "").lower()
    if BOARD_NOT_FOUND_PATH.lower() in path:
        return True
    for k, v in (headers or {}).items():  # the 302's Location wins when present
        if k.lower() == "location" and BOARD_NOT_FOUND_PATH.lower() in (v or "").lower():
            return True
    head = (text or "")[:4000].lower()
    return status == 200 and BOARD_NOT_FOUND_MARKER in head and "pageData" not in head


@register
class PaylocityAdapter(BoardAdapter):
    provider_name = "paylocity"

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
        return host == "paylocity.com" or host.endswith(".paylocity.com")

    @staticmethod
    def _resolve_board_url(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise PaylocityError("empty paylocity slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise PaylocityError(f"not a usable paylocity URL: {slug!r}")
            return s
        raise PaylocityError(
            f"paylocity boards are addressed by their full board URL "
            f"(the path carries an internal id): {slug!r}")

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
        board_url = self._resolve_board_url(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"board_url": board_url, "pages": 0, "items": 0,
                           "empty_board": False, "details_read": 0, "closed": 0,
                           "errors": []}

        rl.wait()
        status, raw_bytes, headers = _run_fetch(board_url, transport, retry, limiter)
        self.last_board["pages"] += 1
        text = raw_bytes.decode("utf-8", errors="replace")
        if _is_job_not_found(status, board_url, text, headers):
            raise PaylocityError(
                f"paylocity board_not_found: {board_url} (retired or unknown board)")
        if status != 200:
            raise PaylocityError(f"paylocity board HTTP {status}: {board_url}")

        page_data = _extract_page_data(text)
        if page_data is None:
            raise PaylocityError(
                f"paylocity {board_url}: no readable window.pageData "
                f"(changed page — never read as an empty board)")
        rows = _find_jobs(page_data)
        if rows is None:
            raise PaylocityError(
                f"paylocity {board_url}: pageData carries no readable job list "
                f"[VERIFY envelope keys]")

        records: List[JobRecord] = []
        seen: set = set()
        for row in rows:
            if not isinstance(row, dict):
                continue
            rec = self._record(row, board_url)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._hydrate_details(records, rl, transport, retry, limiter)
        return records

    def _record(self, row: Dict[str, Any], board_url: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = _first(row, _ID_KEYS)
        title = _first(row, _TITLE_KEYS)
        if not job_id or not title:
            return None

        # Location: a combined string, or City/State/Country parts.
        location = _first(row, _LOCATION_KEYS) or ""
        if not location:
            bits = [b for b in (_first(row, _CITY_KEYS), _first(row, _STATE_KEYS)) if b]
            location = ", ".join(bits)
        country_raw = _first(row, _COUNTRY_KEYS)
        country: Optional[str] = None
        if country_raw:
            up = country_raw.strip().upper()
            if len(up) == 2 and up.isalpha():
                country = up
            elif up in _COUNTRY_CODES:
                country = _COUNTRY_CODES[up]
            elif country_raw.strip() in _COUNTRY_CODES:
                country = _COUNTRY_CODES[country_raw.strip()]

        emp_raw = _first(row, _TYPE_KEYS)
        employment_type = _EMPLOYMENT_TYPE_MAP.get(emp_raw.strip().upper().replace(" ", "_").replace("-", "_")) \
            if emp_raw else None

        posted = _first(row, _POSTED_KEYS)

        gid = make_global_id(self.provider_name, board_url, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=DETAIL_URL.format(job_id=job_id),
            title=title,
            company="",  # filled from the detail page (the listing has none)
            ats_type=self.provider_name,
            location=location,
            country_iso=country,
            description="",  # filled from the detail page (best-effort)
            is_remote=None,  # EXPLICIT-ONLY
            employment_type=employment_type,
            posted_at=posted,
            raw=json.dumps(row, ensure_ascii=False),  # the pageData row as served
            fetched_at=ts,
        )

    def _hydrate_details(self, records: List[JobRecord], rl: MinGapRateLimiter,
                         transport, retry, limiter) -> None:
        for rec in records:
            job_id = rec.ats_id
            rl.wait()
            detail_url = DETAIL_URL.format(job_id=job_id)
            status, raw_bytes, headers = _run_fetch(detail_url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            text = raw_bytes.decode("utf-8", errors="replace")
            if _is_job_not_found(status, detail_url, text, headers):
                rec.is_stale = True  # posting no longer active: row kept
                self.last_board["closed"] += 1
                continue
            if status != 200:
                continue  # best-effort: the listing row stands
            # The detail page repeats the row data in its own pageData block;
            # fill the company from its employer block when present [VERIFY keys].
            page_data = _extract_page_data(text)
            if not page_data:
                continue
            for key in ("Company", "company", "CompanyName", "EmployerName"):
                v = page_data.get(key)
                if isinstance(v, str) and v.strip() and not rec.company:
                    rec.company = v.strip()
                    break
            desc = page_data.get("Description") or page_data.get("description")
            if isinstance(desc, str) and desc.strip() and not rec.description:
                from .company_pages import _strip_html
                rec.description = _strip_html(desc).strip()


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="paylocity", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())