#!/usr/bin/env python3
"""
Manatal (careers-page.com) board adapter.

Public JSON API:
    GET https://www.careers-page.com/api/v1.0/c/{slug}/
    GET https://www.careers-page.com/api/v1.0/c/{slug}/jobs/?page_size=20&page={n}

Reference contract: kalil0321/ats-scrapers `manatal.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: 403 rate refusal behavior and max page_size acceptance.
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

SITE = "https://www.careers-page.com"
API = f"{SITE}/api/v1.0/c"
PAGE_SIZE = 20
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "id", "hash", "title", "position_name", "description", "address", "city",
    "state", "country", "zipcode", "location", "is_remote", "contract_details",
    "department", "organization_name", "created_at", "updated_at", "published_at",
    "application_url", "url", "slug",
}


class ManatalError(RuntimeError):
    """A Manatal board could not be read."""


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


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


def _slug_from_input(slug: str) -> str:
    s = (slug or "").strip()
    if not s:
        raise ManatalError("empty manatal slug")
    if s.lower().startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower().removeprefix("www.")
        if host != "careers-page.com":
            raise ManatalError(f"not a careers-page.com URL: {slug!r}")
        parts = [x for x in (p.path or "").split("/") if x]
        if not parts:
            raise ManatalError(f"missing manatal slug in URL: {slug!r}")
        return parts[0]
    if "/" in s:
        raise ManatalError(f"manatal slug must be a single slug or careers-page URL: {slug!r}")
    return s


def _location(item: Dict[str, Any]) -> Tuple[str, Optional[str]]:
    parts = []
    for k in ("city", "state", "country"):
        v = _norm(item.get(k))
        if v:
            parts.append(v)
    if not parts:
        loc = item.get("location")
        if isinstance(loc, str) and loc.strip():
            parts = [loc.strip()]
        elif isinstance(loc, dict):
            for k in ("city", "state", "country"):
                v = _norm(loc.get(k))
                if v:
                    parts.append(v)
    country = item.get("country")
    ciso = country.strip().upper() if isinstance(country, str) and len(country.strip()) == 2 else None
    return ", ".join(dict.fromkeys(parts)), ciso


@register
class ManatalAdapter(BoardAdapter):
    provider_name = "manatal"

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
        return host == "careers-page.com"

    def _run_fetch(self, url: str, *, transport, retry, limiter, headers=None, method="GET", body=None):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(
                url, provider=self.provider_name, transport=transport, retry=retry,
                limiter=limiter, headers=headers, method=method,
                json_body=body if isinstance(body, dict) else None,
            )

        # allow passing raw bytes body via transport? use json_body when dict
        if body is not None and not isinstance(body, dict):
            async def _go_raw():
                lim = limiter or HostConcurrencyLimiter(per_host=1)
                async with lim.slot(url):
                    return await (transport or _default_transport())(url, headers or {}, method, body)
            return asyncio.run(_go_raw())
        return asyncio.run(_go())

    def _fetch(self, url, transport, retry, limiter):
        import asyncio
        from .probe_verify import fetch_with_retry

        async def _go():
            return await fetch_with_retry(
                url, provider=self.provider_name, transport=transport,
                retry=retry, limiter=limiter,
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
        tenant = _slug_from_input(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"tenant": tenant, "pages": 0, "items": 0, "errors": [], "truncated": False}
        records: List[JobRecord] = []
        seen: set = set()
        url: Optional[str] = f"{API}/{quote(tenant, safe='')}/jobs/?page_size={PAGE_SIZE}"
        while url:
            rl.wait()
            status, raw, _headers = self._fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status in (404, 410):
                raise ManatalError(f"manatal board not found: {url} -> {status}")
            if status != 200:
                raise ManatalError(f"manatal listing HTTP {status} for {url}")
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception as e:
                raise ManatalError(f"manatal non-JSON listing for {url}: {e}")
            results = data.get("results") if isinstance(data, dict) else None
            if not isinstance(results, list):
                raise ManatalError(f"manatal listing missing results list for {url}")
            if not results and not records:
                self.last_board["empty_board"] = True
                return []
            for item in results:
                if not isinstance(item, dict):
                    continue
                rec = self.build_record(item, tenant, board_config=board_config)
                if rec is None:
                    continue
                if rec.ats_id in seen:
                    continue
                seen.add(rec.ats_id)
                records.append(rec)
                if limit is not None and len(records) >= limit:
                    self.last_board["items"] = len(records)
                    self.last_board["truncated"] = True
                    return records
            next_url = data.get("next") if isinstance(data, dict) else None
            url = next_url if isinstance(next_url, str) and next_url.strip() else None
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], tenant: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(item, tenant, board_config=board_config)

    def extract_direct_fields(self, item: Dict[str, Any], tenant: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        job_id = item.get("id") or item.get("hash")
        title = _norm(item.get("position_name") or item.get("title"))
        if not job_id or not title:
            return None
        job_id = str(job_id)
        description = item.get("description") if isinstance(item.get("description"), str) else ""
        loc_text, country_iso = _location(item)
        is_remote = item.get("is_remote") if isinstance(item.get("is_remote"), bool) else None
        contract = _norm(item.get("contract_details"))
        company = (board_config.name if board_config and board_config.name else None) or _norm(item.get("organization_name")) or tenant
        posted_at = _normalize_posted_at(item.get("published_at") or item.get("created_at") or item.get("updated_at"))
        url = item.get("application_url") or item.get("url")
        if not isinstance(url, str) or not url.strip():
            job_hash = item.get("hash") or job_id
            url = f"{SITE}/{quote(tenant, safe='')}/job/{quote(str(job_hash), safe='')}/"
        gid = make_global_id(self.provider_name, tenant, job_id)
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
            description=description or "",
            is_remote=is_remote,
            employment_type=contract,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),
        )
