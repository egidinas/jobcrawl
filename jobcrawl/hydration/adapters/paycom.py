#!/usr/bin/env python3
"""
Paycom (paycomonline.net) board adapter.

Public portal flow (no credentials):
    GET  https://www.paycomonline.net/v4/ats/web.php/portal/{token}/jobs?clientkey=...
    POST https://www.paycomonline.net/v4/ats/web.php/jobs/search
         (session/portal-context dependent) OR direct JSON search endpoint.

In practice the portal HTML contains a config with a JWT session and
client-side app fetches JSON endpoints. This adapter supports:
- portal URL slug (extracts token) + JSON search/detail API calls
- direct API base via board_config.extra / slug form "token"

Reference contract: kalil0321/ats-scrapers `paycom.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: portal session bootstrap and exact search endpoint path.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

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

HOST = "www.paycomonline.net"
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "id", "jobId", "title", "jobTitle", "name", "description", "jobDescription",
    "location", "city", "state", "country", "postalCode", "locations",
    "postedDate", "datePosted", "postingDate", "createdDate", "updatedDate",
    "employmentType", "type", "department", "category", "requisitionNumber",
    "reqId", "applyUrl", "url", "detailUrl", "jobUrl", "status", "active",
    "isRemote", "remote", "workplaceType", "salary", "payRate", "compensation",
    "clientKey", "siteKey",
}


class PaycomError(RuntimeError):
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
    # mm/dd/yyyy
    m2 = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if m2:
        mm, dd, yy = m2.groups()
        return f"{yy}-{int(mm):02d}-{int(dd):02d}"
    return s


_EMPLOYMENT = {
    "full_time": "FULL_TIME", "full-time": "FULL_TIME", "full time": "FULL_TIME",
    "part_time": "PART_TIME", "part-time": "PART_TIME", "part time": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "temporary": "TEMPORARY",
    "intern": "INTERN", "internship": "INTERN", "seasonal": "TEMPORARY",
}


def _map_emp(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT.get(v.strip().lower())


def _slug_from_input(slug: str) -> Tuple[str, Optional[str]]:
    s = (slug or "").strip()
    if not s:
        raise PaycomError("empty paycom slug")
    if s.lower().startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower()
        if host not in ("www.paycomonline.net", "paycomonline.net"):
            raise PaycomError(f"not a paycomonline.net URL: {slug!r}")
        # /v4/ats/web.php/portal/{token}/...
        m = re.search(r"/portal/([A-Za-z0-9]+)", p.path or "")
        if not m:
            raise PaycomError(f"missing paycom portal token in URL: {slug!r}")
        token = m.group(1)
        return token, f"{p.scheme}://{p.netloc}"
    # token only
    if re.fullmatch(r"[A-Za-z0-9]+", s):
        return s, f"https://{HOST}"
    raise PaycomError(f"unsupported paycom slug: {slug!r}")


def _location(item: Dict[str, Any]) -> Tuple[str, Optional[str]]:
    loc = item.get("location")
    if isinstance(loc, dict):
        parts = [_norm(loc.get(k)) for k in ("city", "state", "country", "name")]
        country = _norm(loc.get("country"))
        ciso = country.upper() if country and len(country) == 2 else None
        return ", ".join([p for p in dict.fromkeys([p for p in parts if p])]), ciso
    if isinstance(loc, str) and loc.strip():
        return loc.strip(), None
    parts = [_norm(item.get(k)) for k in ("city", "state", "country")]
    country = _norm(item.get("country"))
    ciso = country.upper() if country and len(country) == 2 else None
    return ", ".join([p for p in dict.fromkeys([p for p in parts if p])]), ciso


@register
class PaycomAdapter(BoardAdapter):
    provider_name = "paycom"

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
        return host in ("www.paycomonline.net", "paycomonline.net")

    def _fetch(self, url, transport, retry, limiter, *, method="GET", json_body=None, headers=None):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(url, provider=self.provider_name, transport=transport, retry=retry, limiter=limiter, method=method, json_body=json_body, headers=headers)
        return asyncio.run(_go())

    def _parse_items(self, data: Any) -> List[Dict[str, Any]]:
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)]
        if isinstance(data, dict):
            for k in ("jobs", "jobPostings", "postings", "data", "results", "jobList"):
                v = data.get(k)
                if isinstance(v, list):
                    return [x for x in v if isinstance(x, dict)]
        return []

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
        token, origin = _slug_from_input(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"token": token, "items": 0, "errors": [], "truncated": False, "pages": 0}
        # Strategy 1: try JSON jobs endpoint used by portal.
        urls = [
            f"{origin}/v4/ats/web.php/jobs/search?clientkey={token}",
            f"{origin}/v4/ats/web.php/portal/{token}/jobs",
            f"{origin}/v4/ats/api/job-postings?clientKey={token}",
        ]
        items: List[Dict[str, Any]] = []
        last_status = None
        for url in urls:
            rl.wait()
            status, raw, _ = self._fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            last_status = status
            if status in (404, 410):
                continue
            if status != 200:
                continue
            text = raw.decode("utf-8", errors="replace")
            try:
                data = json.loads(text)
            except Exception:
                # maybe HTML portal page; try extract config JSON
                m = re.search(r"var\s+configsFromHost\s*=\s*(\{.*?\});", text, re.S)
                if m:
                    try:
                        cfg = json.loads(m.group(1))
                        api = cfg.get("apiBaseUrl") or cfg.get("atsApiUrl")
                        session = cfg.get("sessionToken") or cfg.get("token")
                        if isinstance(api, str) and isinstance(session, str):
                            rl.wait()
                            s2, r2, _ = self._fetch(
                                f"{api.rstrip('/')}/api/ats/job-posting-previews/search",
                                transport, retry, limiter, method="POST",
                                json_body={"page": 1, "pageSize": 100},
                                headers={"Authorization": f"Bearer {session}", "Accept": "application/json"},
                            )
                            self.last_board["pages"] += 1
                            if s2 == 200:
                                data = json.loads(r2.decode("utf-8"))
                            else:
                                continue
                        else:
                            continue
                    except Exception:
                        continue
                else:
                    continue
            items = self._parse_items(data)
            if items or status == 200:
                break
        if not items and last_status in (404, 410):
            raise PaycomError(f"paycom board not found for token {token}")
        records: List[JobRecord] = []
        seen = set()
        for item in items:
            rec = self.build_record(item, token, board_config=board_config, origin=origin)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["truncated"] = True
                break
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], token: str, *, board_config: Optional[BoardConfig] = None, origin: str = f"https://{HOST}") -> Optional[JobRecord]:
        return self.extract_direct_fields(item, token, board_config=board_config, origin=origin)

    def extract_direct_fields(self, item: Dict[str, Any], token: str, *, board_config: Optional[BoardConfig] = None, origin: str = f"https://{HOST}") -> Optional[JobRecord]:
        job_id = item.get("id") or item.get("jobId")
        title = _norm(item.get("title") or item.get("jobTitle") or item.get("name"))
        if not job_id or not title:
            return None
        job_id = str(job_id)
        description = _html_to_text(item.get("jobDescription") or item.get("description") or "")
        loc_text, country_iso = _location(item)
        posted_at = _normalize_posted_at(item.get("postedDate") or item.get("datePosted") or item.get("postingDate") or item.get("createdDate"))
        employment_type = _map_emp(item.get("employmentType") or item.get("type"))
        is_remote = item.get("isRemote") if isinstance(item.get("isRemote"), bool) else (item.get("remote") if isinstance(item.get("remote"), bool) else None)
        status = _norm(item.get("status"))
        is_stale = bool(status and status.lower() in ("closed", "inactive", "expired", "deleted"))
        company = (board_config.name if board_config and board_config.name else None) or token
        url = item.get("applyUrl") or item.get("url") or item.get("detailUrl") or item.get("jobUrl")
        if not isinstance(url, str) or not url.strip():
            url = f"{origin}/v4/ats/web.php/portal/{token}/jobs/{job_id}"
        department = _norm(item.get("department") or item.get("category"))
        gid = make_global_id(self.provider_name, token, job_id)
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
            is_remote=is_remote,
            posted_at=posted_at,
            is_stale=is_stale,
            raw=json.dumps(item, ensure_ascii=False),
        )
