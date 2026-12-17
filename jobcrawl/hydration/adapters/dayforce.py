#!/usr/bin/env python3
"""
Dayforce (jobs.dayforcehcm.com) board adapter.

Public career site board on jobs.dayforcehcm.com. Listing data is exposed in
page __NEXT_DATA__ / API JSON depending on tenant. This adapter supports the
JSON job-posting list shape and a minimal HTML __NEXT_DATA__ extraction.

Reference contract: kalil0321/ats-scrapers `dayforce.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: tenant path structure and pagination tokens vary.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urljoin, urlparse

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

HOST = "jobs.dayforcehcm.com"
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "jobId", "id", "title", "postingTitle", "jobPostingId", "externalPostingUrl",
    "applyUrl", "city", "state", "country", "location", "locations", "jobFamily",
    "department", "datePosted", "postedDate", "lastUpdatedDate", "employmentType",
    "workLocationType", "remote", "description", "shortDescription", "jobDescription",
    "companyName", "cultureCode", "postingStatus", "reqId", "requisitionId",
}


class DayforceError(RuntimeError):
    pass


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


def _html_to_text(v: Any) -> str:
    if not isinstance(v, str) or not v.strip():
        return ""
    t = re.sub(r"<[^>]+>", " ", v)
    t = t.replace("&nbsp;", " ").replace("&amp;", "&")
    return re.sub(r"\s+", " ", t).strip()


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
    return s


_EMPLOYMENT = {
    "full_time": "FULL_TIME", "full-time": "FULL_TIME", "full time": "FULL_TIME",
    "part_time": "PART_TIME", "part-time": "PART_TIME", "part time": "PART_TIME",
    "contract": "CONTRACT", "temporary": "TEMPORARY", "intern": "INTERN", "internship": "INTERN",
}


def _map_emp(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT.get(v.strip().lower())


def _slug_from_input(slug: str) -> str:
    s = (slug or "").strip()
    if not s:
        raise DayforceError("empty dayforce slug")
    if s.lower().startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower()
        if host != HOST:
            raise DayforceError(f"not a jobs.dayforcehcm.com URL: {slug!r}")
        parts = [x for x in (p.path or "").split("/") if x]
        if not parts:
            raise DayforceError(f"missing dayforce company slug in URL: {slug!r}")
        # /{company}/{site}/... or /{company}
        return parts[0]
    return s.strip("/")


def _location(item: Dict[str, Any]) -> Tuple[str, Optional[str]]:
    parts = []
    for k in ("city", "state", "country"):
        v = _norm(item.get(k))
        if v:
            parts.append(v)
    if not parts:
        loc = item.get("location")
        if isinstance(loc, str):
            parts = [loc.strip()] if loc.strip() else []
        elif isinstance(loc, dict):
            for k in ("city", "state", "country", "name"):
                v = _norm(loc.get(k))
                if v:
                    parts.append(v)
    country = item.get("country")
    ciso = country.strip().upper() if isinstance(country, str) and len(country.strip()) == 2 else None
    return ", ".join(dict.fromkeys(parts)), ciso


def _extract_next_data_jobs(html_text: str) -> List[Dict[str, Any]]:
    m = re.search(r'<script[^>]+id="__NEXT_DATA__"[^>]*>(.*?)</script>', html_text, re.S | re.I)
    if not m:
        return []
    try:
        data = json.loads(m.group(1))
    except Exception:
        return []
    # walk for job list candidates
    found: List[Dict[str, Any]] = []
    stack = [data]
    while stack:
        cur = stack.pop()
        if isinstance(cur, list):
            if cur and all(isinstance(x, dict) for x in cur):
                # heuristic: looks like job postings
                if any(("jobId" in x or "postingTitle" in x or "title" in x) and ("applyUrl" in x or "jobPostingId" in x or "location" in x or "city" in x) for x in cur):
                    found = cur
                    break
            stack.extend(cur)
        elif isinstance(cur, dict):
            for k, v in cur.items():
                if k.lower() in ("jobpostings", "jobs", "postings", "results") and isinstance(v, list):
                    if v and isinstance(v[0], dict):
                        found = v
                        stack = []
                        break
                stack.append(v)
    return found


@register
class DayforceAdapter(BoardAdapter):
    provider_name = "dayforce"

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
        return host == HOST

    def _fetch(self, url, transport, retry, limiter, *, method="GET", json_body=None):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(url, provider=self.provider_name, transport=transport, retry=retry, limiter=limiter, method=method, json_body=json_body)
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
        company = _slug_from_input(slug)
        # try JSON endpoint first, then HTML page
        base = f"https://{HOST}/{quote(company, safe='')}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"company": company, "items": 0, "errors": [], "truncated": False, "pages": 0}
        items: List[Dict[str, Any]] = []

        # JSON mode: some tenants expose /api/...; accept if caller passes full URL with JSON
        s = (slug or "").strip()
        if s.lower().startswith("http") and "/api/" in s.lower():
            rl.wait()
            status, raw, _ = self._fetch(s, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status != 200:
                raise DayforceError(f"dayforce API HTTP {status} for {s}")
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception as e:
                raise DayforceError(f"dayforce non-JSON API response: {e}")
            if isinstance(data, list):
                items = [x for x in data if isinstance(x, dict)]
            elif isinstance(data, dict):
                for k in ("jobPostings", "jobs", "postings", "results", "data"):
                    v = data.get(k)
                    if isinstance(v, list):
                        items = [x for x in v if isinstance(x, dict)]
                        break
        else:
            rl.wait()
            status, raw, _ = self._fetch(base, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status in (404, 410):
                raise DayforceError(f"dayforce board not found: {base} -> {status}")
            if status != 200:
                raise DayforceError(f"dayforce page HTTP {status} for {base}")
            text = raw.decode("utf-8", errors="replace")
            items = _extract_next_data_jobs(text)
            if not items:
                # maybe the page itself is JSON
                try:
                    data = json.loads(text)
                    if isinstance(data, list):
                        items = [x for x in data if isinstance(x, dict)]
                    elif isinstance(data, dict):
                        for k in ("jobPostings", "jobs", "postings", "results"):
                            v = data.get(k)
                            if isinstance(v, list):
                                items = [x for x in v if isinstance(x, dict)]
                                break
                except Exception:
                    pass

        records: List[JobRecord] = []
        seen = set()
        for item in items:
            rec = self.build_record(item, company, board_config=board_config, base_url=base)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["truncated"] = True
                break
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], company: str, *, board_config: Optional[BoardConfig] = None, base_url: str = "") -> Optional[JobRecord]:
        return self.extract_direct_fields(item, company, board_config=board_config, base_url=base_url)

    def extract_direct_fields(self, item: Dict[str, Any], company: str, *, board_config: Optional[BoardConfig] = None, base_url: str = "") -> Optional[JobRecord]:
        job_id = item.get("jobId") or item.get("jobPostingId") or item.get("id") or item.get("reqId") or item.get("requisitionId")
        title = _norm(item.get("title") or item.get("postingTitle"))
        if not job_id or not title:
            return None
        job_id = str(job_id)
        description = _html_to_text(item.get("jobDescription") or item.get("description") or item.get("shortDescription") or "")
        loc_text, country_iso = _location(item)
        posted_at = _normalize_posted_at(item.get("datePosted") or item.get("postedDate") or item.get("lastUpdatedDate"))
        employment_type = _map_emp(item.get("employmentType"))
        # explicit-only remote
        is_remote = item.get("remote") if isinstance(item.get("remote"), bool) else None
        wlt = _norm(item.get("workLocationType"))
        if is_remote is None and isinstance(wlt, str):
            wl = wlt.lower()
            if wl == "remote":
                is_remote = True
        url = item.get("externalPostingUrl") or item.get("applyUrl")
        if not isinstance(url, str) or not url.strip():
            url = f"{base_url}/{job_id}" if base_url else f"https://{HOST}/{company}/{job_id}"
        comp = (board_config.name if board_config and board_config.name else None) or _norm(item.get("companyName")) or company
        gid = make_global_id(self.provider_name, company, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url.strip(),
            title=title,
            company=comp,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country_iso,
            description=description,
            employment_type=employment_type,
            is_remote=is_remote,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),
        )
