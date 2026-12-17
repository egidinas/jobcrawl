#!/usr/bin/env python3
"""
Jibe (iCIMS Career Sites, formerly Jibe) board adapter.

Public JSON search API on customer career site host:
    GET https://{host}/api/jobs?page=N&limit=100&internal=false

Reference contract: kalil0321/ats-scrapers `jibe.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

This adapter supports direct host/URL slug. White-label domains are not
reliably auto-detected; provider selection can be explicit.
[VERIFY] live: pagination cap/repeated-page behavior per tenant.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urlparse

from .base import BoardAdapter, JobRecord, make_global_id, make_uuid, now_iso
from .board_config import BoardConfig
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

PAGE_SIZE = 100
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "id", "req_id", "title", "apply_url", "url", "data", "description", "job_description",
    "company_name", "location", "city", "state", "country", "country_code",
    "posted_date", "posting_date", "date_posted", "update_date", "updated_date",
    "categories", "category", "department", "employment_type", "workplace_type",
    "full_location", "short_location", "location_name", "state_name", "country_name",
    "slug", "language", "job_id", "requisition_id",
}


class JibeError(RuntimeError):
    pass


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


def _html_to_text(v: Any) -> str:
    if not isinstance(v, str) or not v.strip():
        return ""
    t = re.sub(r"<br\s*/?>", "\n", v, flags=re.I)
    t = re.sub(r"<[^>]+>", " ", t)
    t = t.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    t = re.sub(r"[ \t\r\f\v]+", " ", t)
    t = re.sub(r"\n\s*\n+", "\n\n", t)
    return t.strip()[:25000]


def _normalize_posted_at(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return s
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$", s)
    if m:
        tz = m.group(3)
        if tz is None or tz == "Z" or tz in ("+00:00", "+0000"):
            return f"{m.group(1)}T{m.group(2)}Z"
        tz_norm = tz
        if re.fullmatch(r"[+-]\d{4}", tz):
            tz_norm = tz[:3] + ":" + tz[3:]
        return f"{m.group(1)}T{m.group(2)}{tz_norm}"
    # common mm/dd/yyyy
    m2 = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if m2:
        mm, dd, yy = m2.groups()
        return f"{yy}-{int(mm):02d}-{int(dd):02d}"
    return s


_EMPLOYMENT = {
    "full_time": "FULL_TIME", "full-time": "FULL_TIME", "full time": "FULL_TIME",
    "part_time": "PART_TIME", "part-time": "PART_TIME", "part time": "PART_TIME",
    "contractor": "CONTRACT", "contract": "CONTRACT", "temporary": "TEMPORARY",
    "temp": "TEMPORARY", "seasonal": "TEMPORARY", "intern": "INTERN", "internship": "INTERN",
}


def _map_emp(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT.get(v.strip().lower())


def _host_from_slug(slug: str) -> str:
    s = (slug or "").strip()
    if not s:
        raise JibeError("empty jibe slug")
    if s.lower().startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower()
        if not host:
            raise JibeError(f"not a usable jibe URL: {slug!r}")
        return host
    s = s.split("/", 1)[0].lower().strip()
    if not re.fullmatch(r"[a-z0-9.-]+", s):
        raise JibeError(f"invalid jibe host: {slug!r}")
    return s


def _location(data: Dict[str, Any]) -> Tuple[str, Optional[str]]:
    # full_location / location_name / city,state,country
    for k in ("full_location", "location_name", "short_location"):
        v = _norm(data.get(k))
        if v:
            pass
    parts = []
    for k in ("city", "state", "country_name", "country"):
        v = _norm(data.get(k))
        if v:
            parts.append(v)
    if not parts:
        loc = data.get("location")
        if isinstance(loc, str) and loc.strip():
            parts = [loc.strip()]
        elif isinstance(loc, dict):
            for k in ("city", "state", "country", "name"):
                v = _norm(loc.get(k))
                if v:
                    parts.append(v)
    text = ", ".join(dict.fromkeys(parts))
    if not text:
        text = _norm(data.get("full_location")) or _norm(data.get("location_name")) or ""
    country = _norm(data.get("country_code") or data.get("country"))
    ciso = country.upper() if country and len(country) == 2 else None
    return text, ciso


@register
class JibeAdapter(BoardAdapter):
    provider_name = "jibe"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        # Jibe is white-label; only detect explicit api/jobs pattern
        if not url:
            return False
        try:
            p = urlparse(url)
        except ValueError:
            return False
        path = (p.path or "").lower()
        return path.startswith("/api/jobs")

    def _fetch(self, url, transport, retry, limiter):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(url, provider=self.provider_name, transport=transport, retry=retry, limiter=limiter)
        return asyncio.run(_go())

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        board_config: Optional[BoardConfig] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        host = _host_from_slug(slug)
        base = f"https://{host}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"host": host, "pages": 0, "items": 0, "errors": [], "truncated": False}
        records: List[JobRecord] = []
        seen: set = set()
        page = 1
        total = None
        while True:
            url = f"{base}/api/jobs?page={page}&limit={PAGE_SIZE}&internal=false"
            rl.wait()
            status, raw, _headers = self._fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status in (404, 410):
                if page == 1:
                    raise JibeError(f"jibe board not found: {url} -> {status}")
                raise JibeError(f"jibe later page HTTP {status} for {url}")
            if status != 200:
                if page == 1:
                    raise JibeError(f"jibe listing HTTP {status} for {url}")
                raise JibeError(f"jibe later page HTTP {status} for {url}")
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception as e:
                raise JibeError(f"jibe non-JSON listing for {url}: {e}")
            jobs = data.get("jobs") if isinstance(data, dict) else None
            if not isinstance(jobs, list):
                raise JibeError(f"jibe missing jobs list for {url}")
            if isinstance(data.get("totalCount"), int):
                total = data.get("totalCount")
            if not jobs:
                break
            added = 0
            for entry in jobs:
                if not isinstance(entry, dict):
                    continue
                item = entry.get("data") if isinstance(entry.get("data"), dict) else entry
                rec = self.build_record(item, host, board_config=board_config)
                if rec is None or rec.ats_id in seen:
                    continue
                seen.add(rec.ats_id)
                records.append(rec)
                added += 1
                if limit is not None and len(records) >= limit:
                    self.last_board["items"] = len(records)
                    self.last_board["truncated"] = True
                    return records
            if total is not None and len(records) >= total:
                break
            if added == 0:
                break
            page += 1
            if page > 500:
                raise JibeError(f"jibe pagination guard exceeded for {host}")
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], host: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(item, host, board_config=board_config)

    def extract_direct_fields(self, item: Dict[str, Any], host: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        job_id = item.get("req_id") or item.get("requisition_id") or item.get("job_id") or item.get("id") or item.get("slug")
        title = _norm(item.get("title"))
        if not job_id or not title:
            return None
        job_id = str(job_id)
        description = _html_to_text(item.get("description") or item.get("job_description") or "")
        loc_text, country_iso = _location(item)
        company = (board_config.name if board_config and board_config.name else None) or _norm(item.get("company_name")) or host
        posted_at = _normalize_posted_at(item.get("posted_date") or item.get("posting_date") or item.get("date_posted") or item.get("update_date"))
        employment_type = _map_emp(item.get("employment_type"))
        url = item.get("apply_url") or item.get("url")
        if not isinstance(url, str) or not url.strip():
            slug = item.get("slug") or job_id
            url = f"https://{host}/jobs/{quote(str(slug), safe='')}"
        department = _norm(item.get("department") or item.get("category"))
        gid = make_global_id(self.provider_name, host, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url.strip(),
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country_iso,
            description=description,
            department=department,
            employment_type=employment_type,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),
        )
