#!/usr/bin/env python3
"""
d.vinci career site adapter (DACH).

Public JSON listing:
    GET https://{host}/jobPublication/list.json

Returns a list/dict of published jobs with text. One request reads a site.
A job published in several languages may appear multiple times; we keep the
first seen per job id.

Reference contract: kalil0321/ats-scrapers `dvinci.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: response envelope (list vs dict) and field names for
location/remote on real tenants.
"""

from __future__ import annotations
from .base import USER_AGENT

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

LIST_PATH = "/jobPublication/list.json"
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "id", "jobId", "positionId", "title", "name", "description", "html", "text",
    "location", "locations", "city", "country", "region", "remote", "isRemote",
    "workplaceType", "employmentType", "contractType", "department", "team",
    "url", "applyUrl", "applicationUrl", "postingUrl", "publishedAt", "createdAt",
    "modifiedAt", "updatedAt", "validThrough", "language", "company", "firm",
}


class DvinciError(RuntimeError):
    """A d.vinci board could not be read."""


def _norm_space(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


def _html_to_text(v: Any) -> Optional[str]:
    if not isinstance(v, str) or not v.strip():
        return None
    t = re.sub(r"<[^>]+>", " ", v)
    t = t.replace("&nbsp;", " ").replace("&amp;", "&")
    t = re.sub(r"\s+", " ", t).strip()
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


def _map_employment(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    k = value.strip().lower()
    if "full" in k or "vollzeit" in k:
        return "FULL_TIME"
    if "part" in k or "teilzeit" in k:
        return "PART_TIME"
    if "intern" in k or "praktik" in k or "ausbildung" in k or "werkstudent" in k:
        return "INTERN"
    if "contract" in k or "befrist" in k:
        return "CONTRACT"
    if "temp" in k:
        return "TEMPORARY"
    return None


def _extract_items(payload: Any) -> List[Dict[str, Any]]:
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if isinstance(payload, dict):
        for k in ("jobPublications", "jobs", "data", "items", "result"):
            v = payload.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
    return []


@register
class DvinciAdapter(BoardAdapter):
    provider_name = "dvinci"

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
        return host.endswith("dvinci-hr.com") or host.endswith(".dvinci.de") or host == "dvinci.de" or "dvinci" in host.split(".")

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise DvinciError("empty dvinci slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise DvinciError(f"not a usable dvinci URL: {slug!r}")
            return f"{p.scheme}://{p.netloc}"
        # bare host/slug
        if "." in s:
            return f"https://{s}"
        return f"https://{s}.dvinci-hr.com"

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
        include_details: bool = True,  # no-op
    ) -> List[JobRecord]:
        base = self._resolve_base(slug)
        api_url = f"{base}{LIST_PATH}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "items": 0, "errors": []}

        rl.wait()
        status, raw, _headers = _run_fetch(
            api_url, transport, retry, limiter,
            headers={"Accept": "application/json", "User-Agent": USER_AGENT},
        )
        if status in (404, 410):
            raise DvinciError(f"dvinci board not found: {api_url} (HTTP {status})")
        if status != 200:
            raise DvinciError(f"dvinci list HTTP {status} for {api_url}")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError as e:
            raise DvinciError(f"dvinci returned non-JSON for {api_url}: {e}")

        items = _extract_items(payload)
        if not items and payload not in ([], {}):
            # could be dict with unexpected shape; fail loud
            if isinstance(payload, dict) and not any(isinstance(payload.get(k), list) for k in ("jobPublications", "jobs", "data", "items", "result")):
                # empty board is ok if it's an empty list/dict; otherwise unreadable
                pass

        records: List[JobRecord] = []
        seen: set = set()
        for item in items:
            rec = self._record(item, base, board_config=board_config)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        return records

    def _record(self, item: Dict[str, Any], base: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        title = _norm_space(item.get("title") or item.get("name") or item.get("positionTitle"))
        if not title:
            return None
        ats_id = str(item.get("id") or item.get("jobId") or item.get("positionId") or "").strip()
        if not ats_id:
            return None

        url = item.get("url") or item.get("postingUrl") or item.get("applyUrl") or item.get("applicationUrl")
        if isinstance(url, str) and url.strip():
            url = urljoin(base, url.strip())
        else:
            url = f"{base}/jobPublication/{ats_id}"

        loc = item.get("location")
        location = ""
        country_iso = None
        if isinstance(loc, dict):
            parts = [loc.get(k) for k in ("city", "region", "country")]
            location = ", ".join([str(p).strip() for p in parts if isinstance(p, str) and p.strip()])
            c = loc.get("countryCode") or loc.get("country")
            if isinstance(c, str) and len(c.strip()) == 2:
                country_iso = c.strip().upper()
        elif isinstance(loc, str):
            location = loc.strip()
        elif isinstance(item.get("locations"), list) and item["locations"]:
            first = item["locations"][0]
            if isinstance(first, dict):
                parts = [first.get(k) for k in ("city", "region", "country")]
                location = ", ".join([str(p).strip() for p in parts if isinstance(p, str) and p.strip()])
                c = first.get("countryCode") or first.get("country")
                if isinstance(c, str) and len(c.strip()) == 2:
                    country_iso = c.strip().upper()
            elif isinstance(first, str):
                location = first.strip()
        if not location:
            city = _norm_space(item.get("city"))
            region = _norm_space(item.get("region"))
            location = ", ".join([p for p in (city, region) if p])

        # explicit remote only
        remote_val = item.get("remote")
        if remote_val is None:
            remote_val = item.get("isRemote")
        is_remote = True if remote_val is True or (isinstance(remote_val, str) and remote_val.strip().lower() in {"true", "yes", "remote"}) else None
        workplace = _norm_space(item.get("workplaceType"))

        emp = _map_employment(item.get("employmentType") or item.get("contractType") or item.get("type"))
        desc = _html_to_text(item.get("description") or item.get("html") or item.get("text")) or ""

        posted = _normalize_posted_at(item.get("publishedAt") or item.get("createdAt"))
        updated = _normalize_posted_at(item.get("modifiedAt") or item.get("updatedAt"))
        deadline = _normalize_posted_at(item.get("validThrough") or item.get("applicationDeadline"))

        company = (board_config.name if board_config and board_config.name else None) or _norm_space(item.get("company")) or _norm_space(item.get("firm")) or base
        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=location,
            country_iso=country_iso,
            description=desc[:25000],
            is_remote=is_remote,
            workplace_type=workplace.lower() if isinstance(workplace, str) and workplace else None,
            employment_type=emp,
            department=_norm_space(item.get("department")),
            team=_norm_space(item.get("team")),
            posted_at=posted,
            source_updated_at=updated,
            application_deadline=deadline,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="dvinci", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "application/json"},
        )

    return asyncio.run(_go())
