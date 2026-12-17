#!/usr/bin/env python3
"""
Comeet (comeet.com/comeet.co) board adapter.

Public careers page embeds JSON:
    GET https://www.comeet.com/jobs/{company}/{uid}
contains COMPANY_DATA and COMPANY_POSITIONS_DATA.

Reference contract: kalil0321/ats-scrapers `comeet.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: some pages use comeet.co domain and different URL shapes.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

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

HOSTS = {"www.comeet.com", "comeet.com", "www.comeet.co", "comeet.co"}
PAGE_URL = "https://www.comeet.com/jobs/{company}/{uid}"
DEFAULT_GAP_S = 2.0

CONSUMED_KEYS = {
    "uid", "name", "title", "url_active_page", "url_comeet_hosted_page", "location",
    "city", "state", "country", "is_remote", "employment_type", "department",
    "company_name", "time_updated", "details", "custom_fields", "is_internal",
    "workplace_type", "position_url", "description",
}


class ComeetError(RuntimeError):
    pass


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", v).strip()
    return t or None


def _normalize_posted_at(value: Any) -> Optional[str]:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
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


_EMPLOYMENT = {
    "full-time": "FULL_TIME", "full_time": "FULL_TIME", "part-time": "PART_TIME",
    "part_time": "PART_TIME", "contractor": "CONTRACT", "contract": "CONTRACT",
    "freelance": "CONTRACT", "temporary": "TEMPORARY", "internship": "INTERN",
}


def _map_emp(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT.get(v.strip().lower().replace(" ", "-"))


def _slug_from_input(slug: str) -> Tuple[str, str]:
    s = (slug or "").strip()
    if not s:
        raise ComeetError("empty comeet slug")
    if "://" in s or s.split("/", 1)[0].lower() in HOSTS:
        url = s if "://" in s else f"https://{s}"
        p = urlparse(url)
        host = (p.hostname or "").lower()
        if host not in HOSTS:
            raise ComeetError(f"not a comeet URL: {slug!r}")
        parts = [x for x in (p.path or "").split("/") if x]
        if len(parts) < 3 or parts[0] != "jobs":
            raise ComeetError(f"comeet URL missing /jobs/{{company}}/{{uid}}: {slug!r}")
        return parts[1], parts[2]
    parts = [x for x in s.split("/") if x]
    if len(parts) != 2:
        raise ComeetError(f"comeet slug must be 'company/uid' or full URL: {slug!r}")
    return parts[0], parts[1]


def _extract_js_object(html_text: str, name: str) -> Any:
    # find NAME = { ... } or NAME = [ ... ]
    m = re.search(rf"\b{re.escape(name)}\s*=\s*", html_text)
    if not m:
        return None
    i = m.end()
    if i >= len(html_text) or html_text[i] not in "[{":
        return None
    opener = html_text[i]
    closer = "]" if opener == "[" else "}"
    depth = 0
    in_str = False
    esc = False
    quote = ""
    for j in range(i, len(html_text)):
        ch = html_text[j]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
                in_str = False
            continue
        if ch in ('"', "'"):
            in_str = True
            quote = ch
        elif ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                blob = html_text[i:j + 1]
                try:
                    return json.loads(blob)
                except Exception:
                    return None
    return None


def _description(position: Dict[str, Any]) -> str:
    fields = position.get("custom_fields")
    details = fields.get("details") if isinstance(fields, dict) else None
    if not isinstance(details, list):
        # fallback
        v = position.get("description")
        return v if isinstance(v, str) else ""
    parts = []
    for d in sorted((x for x in details if isinstance(x, dict)), key=lambda x: x.get("order") if isinstance(x.get("order"), int) else 0):
        val = d.get("value")
        if not isinstance(val, str) or not val.strip():
            continue
        name = _norm(d.get("name"))
        text = re.sub(r"<[^>]+>", " ", val)
        text = re.sub(r"\s+", " ", text).strip()
        if not text:
            continue
        parts.append(f"{name}\n{text}" if name else text)
    return "\n\n".join(parts)[:25000]


@register
class ComeetAdapter(BoardAdapter):
    provider_name = "comeet"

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
        return host in HOSTS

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
        company, uid = _slug_from_input(slug)
        url = PAGE_URL.format(company=company, uid=uid)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"company": company, "uid": uid, "items": 0, "errors": [], "truncated": False}
        rl.wait()
        status, raw, _headers = self._fetch(url, transport, retry, limiter)
        if status in (404, 410):
            raise ComeetError(f"comeet board not found: {url} -> {status}")
        if status in (301, 302, 303, 307, 308):
            raise ComeetError(f"comeet board redirect for {url} -> {status}")
        if status != 200:
            raise ComeetError(f"comeet page HTTP {status} for {url}")
        html_text = raw.decode("utf-8", errors="replace")
        positions = _extract_js_object(html_text, "COMPANY_POSITIONS_DATA")
        company_data = _extract_js_object(html_text, "COMPANY_DATA")
        if not isinstance(positions, list) or not isinstance(company_data, dict):
            raise ComeetError(f"comeet page missing embedded data for {url}")
        company_name = (board_config.name if board_config and board_config.name else None) or _norm(company_data.get("name")) or company
        records: List[JobRecord] = []
        seen = set()
        for pos in positions:
            if not isinstance(pos, dict) or pos.get("is_internal") is True:
                continue
            rec = self.build_record(pos, company, uid, company_name=company_name)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                self.last_board["truncated"] = True
                break
        self.last_board["items"] = len(records)
        return records

    def build_record(self, position: Dict[str, Any], company: str, uid: str, *, company_name: Optional[str] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(position, company, uid, company_name=company_name)

    def extract_direct_fields(self, position: Dict[str, Any], company: str, uid: str, *, company_name: Optional[str] = None) -> Optional[JobRecord]:
        pos_uid = _norm(position.get("uid"))
        title = _norm(position.get("name") or position.get("title"))
        if not pos_uid or not title:
            return None
        url = position.get("url_active_page") or position.get("url_comeet_hosted_page") or position.get("position_url")
        if not isinstance(url, str) or not url.strip():
            url = f"https://www.comeet.com/jobs/{company}/{uid}/{pos_uid}"
        location = position.get("location") if isinstance(position.get("location"), dict) else {}
        loc_parts = [_norm(location.get(k)) for k in ("name", "city", "state", "country")]
        loc_text = ", ".join([p for p in dict.fromkeys([p for p in loc_parts if p])])
        country = _norm(location.get("country"))
        country_iso = country.upper() if country and len(country) == 2 else None
        is_remote = True if location.get("is_remote") is True else None
        workplace = _norm(position.get("workplace_type"))
        if is_remote is None and isinstance(workplace, str) and workplace.lower() == "remote":
            is_remote = True
        employment_type = _map_emp(position.get("employment_type"))
        department = _norm(position.get("department"))
        posted_at = _normalize_posted_at(position.get("time_updated"))
        description = _description(position)
        gid = make_global_id(self.provider_name, f"{company}/{uid}", pos_uid)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=pos_uid,
            url=url.strip(),
            title=title,
            company=company_name or company,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country_iso,
            description=description,
            department=department,
            is_remote=is_remote,
            employment_type=employment_type,
            posted_at=posted_at,
            raw=json.dumps(position, ensure_ascii=False),
        )
