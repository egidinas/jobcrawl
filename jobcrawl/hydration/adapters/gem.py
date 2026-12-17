#!/usr/bin/env python3
"""
Gem (jobs.gem.com) board adapter.

Public GraphQL batch endpoint:
    POST https://jobs.gem.com/api/public/graphql/batch

Reference contract: kalil0321/ats-scrapers `gem.py` (MIT, Copyright (c) 2026
Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: board slug casing and detail-batch limits.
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

BASE_URL = "https://jobs.gem.com"
GRAPHQL_URL = f"{BASE_URL}/api/public/graphql/batch"
DEFAULT_GAP_S = 2.0

JOB_BOARD_LIST_QUERY = """
query JobBoardList($boardId: String!) {
  oatsExternalJobPostings(boardId: $boardId) {
    jobPostings {
      id
      extId
      title
      locations { id name city isoCountry isRemote extId __typename }
      job {
        id
        department { id name extId __typename }
        locationType
        employmentType
        __typename
      }
      __typename
    }
    __typename
  }
}
"""

CONSUMED_KEYS = {
    "id", "extId", "title", "locations", "job", "department", "locationType",
    "employmentType", "name", "city", "isoCountry", "isRemote", "descriptionHtml",
    "startDateTs", "firstPublishedTsSec", "companyUrl", "compensationHtml",
    "requisitionId", "teamDisplayName",
}


class GemError(RuntimeError):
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
    t = t.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return re.sub(r"\s+", " ", t).strip()


def _normalize_posted_at(value: Any) -> Optional[str]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        # epoch seconds
        try:
            import datetime as _dt
            return _dt.datetime.utcfromtimestamp(int(value)).strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            return None
    if isinstance(value, str):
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
        if s.isdigit():
            return _normalize_posted_at(int(s))
    return None


_EMPLOYMENT_MAP = {
    "FULL_TIME": "FULL_TIME", "FULLTIME": "FULL_TIME", "PART_TIME": "PART_TIME",
    "PARTTIME": "PART_TIME", "CONTRACT": "CONTRACT", "CONTRACTOR": "CONTRACT",
    "TEMPORARY": "TEMPORARY", "TEMP": "TEMPORARY", "INTERN": "INTERN", "INTERNSHIP": "INTERN",
}


def _map_employment(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT_MAP.get(v.strip().upper().replace("-", "_").replace(" ", "_"))


def _slug_from_input(slug: str) -> str:
    s = (slug or "").strip()
    if not s:
        raise GemError("empty gem slug")
    if s.lower().startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower().removeprefix("www.")
        if host != "jobs.gem.com":
            raise GemError(f"not a jobs.gem.com URL: {slug!r}")
        parts = [x for x in (p.path or "").split("/") if x]
        if not parts:
            raise GemError(f"missing gem slug in URL: {slug!r}")
        return parts[0]
    if "/" in s:
        raise GemError(f"gem slug must be a single slug or jobs.gem.com URL: {slug!r}")
    return s


def _location(posting: Dict[str, Any]) -> Tuple[str, Optional[str], Optional[bool]]:
    locs = posting.get("locations")
    names = []
    country = None
    remote = None
    if isinstance(locs, list):
        for loc in locs:
            if not isinstance(loc, dict):
                continue
            name = _norm(loc.get("name")) or _norm(loc.get("city"))
            if name:
                names.append(name)
            if remote is None and isinstance(loc.get("isRemote"), bool):
                remote = loc.get("isRemote")
            c = loc.get("isoCountry")
            if not country and isinstance(c, str) and len(c.strip()) == 2:
                country = c.strip().upper()
    return ", ".join(dict.fromkeys(names)), country, remote


@register
class GemAdapter(BoardAdapter):
    provider_name = "gem"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        try:
            host = (urlparse(url).hostname or "").lower().removeprefix("www.")
        except ValueError:
            return False
        return host == "jobs.gem.com"

    def _post(self, url, payload, transport, retry, limiter):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(
                url, provider=self.provider_name, transport=transport,
                retry=retry, limiter=limiter, method="POST", json_body=payload,
            )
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
        board = _slug_from_input(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"board": board, "items": 0, "errors": [], "truncated": False}
        rl.wait()
        payload = [{"operationName": "JobBoardList", "variables": {"boardId": board}, "query": JOB_BOARD_LIST_QUERY}]
        status, raw, _headers = self._post(GRAPHQL_URL, payload, transport, retry, limiter)
        if status in (404, 410):
            raise GemError(f"gem board not found: {board} -> {status}")
        if status != 200:
            raise GemError(f"gem graphql HTTP {status} for {board}")
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception as e:
            raise GemError(f"gem non-JSON response: {e}")
        batch = data if isinstance(data, list) else [data]
        if not batch or not isinstance(batch[0], dict):
            raise GemError(f"gem unexpected batch shape for {board}")
        result = batch[0]
        if result.get("errors"):
            raise GemError(f"gem graphql errors for {board}: {str(result.get('errors'))[:200]}")
        postings = (((result.get("data") or {}).get("oatsExternalJobPostings") or {}).get("jobPostings"))
        if postings is None:
            # some boards may return empty/null
            postings = []
        if not isinstance(postings, list):
            raise GemError(f"gem missing jobPostings list for {board}")
        records: List[JobRecord] = []
        seen = set()
        for item in postings:
            if not isinstance(item, dict):
                continue
            rec = self.build_record(item, board, board_config=board_config)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["truncated"] = True
                break
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], board: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(item, board, board_config=board_config)

    def extract_direct_fields(self, item: Dict[str, Any], board: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        job_id = item.get("extId") or item.get("id")
        title = _norm(item.get("title"))
        if not job_id or not title:
            return None
        job_id = str(job_id)
        job = item.get("job") if isinstance(item.get("job"), dict) else {}
        dept = job.get("department") if isinstance(job.get("department"), dict) else {}
        department = _norm(dept.get("name"))
        employment_type = _map_employment(job.get("employmentType"))
        loc_text, country_iso, remote_flag = _location(item)
        # explicit-only remote
        is_remote = remote_flag if isinstance(remote_flag, bool) else None
        lt = _norm(job.get("locationType"))
        if is_remote is None and isinstance(lt, str):
            ltl = lt.lower()
            if "remote" in ltl and "hybrid" not in ltl and "on" not in ltl:
                is_remote = True
        company = (board_config.name if board_config and board_config.name else None) or board
        posted_at = _normalize_posted_at(item.get("firstPublishedTsSec") or item.get("startDateTs"))
        url = f"{BASE_URL}/{quote(board, safe='')}/{quote(str(item.get('extId') or job_id), safe='')}"
        description = _html_to_text(item.get("descriptionHtml"))
        gid = make_global_id(self.provider_name, board, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country_iso,
            description=description,
            department=department,
            is_remote=is_remote,
            employment_type=employment_type,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),
        )
