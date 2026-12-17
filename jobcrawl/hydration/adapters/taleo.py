#!/usr/bin/env python3
"""
Oracle Taleo Business Edition (TBE) board adapter.

Public HTML search results:
    https://{host}/{instance}/ats/careers/v2/searchResults?org={ORG}&cws={CWS}

Pagination is driven by the "next" rowFrom link present in HTML.

Reference contract: kalil0321/ats-scrapers `taleo.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: some tenants use different markup/labels.
"""

from __future__ import annotations

import html as html_mod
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

DEFAULT_GAP_S = 2.0
MAX_PAGES = 2000

CONSUMED_KEYS = {
    "rid", "title", "url", "location", "department", "description", "posted_at",
    "org", "cws", "source",
}

_NEXT_ROW_RE = re.compile(r'<a[^>]+href="[^"]*searchResults\?next\b[^"]*?\browFrom=(\d+)', re.I)
_JOB_LINK_RE = re.compile(
    r'<a[^>]+href="(?P<href>[^"]*viewRequisition[^"]*\brid=(?P<rid>\d+)[^"]*)"[^>]*class="(?:[^"]*\s)?viewJobLink(?:\s[^"]*)?"[^>]*>(?P<title>.*?)</a>',
    re.DOTALL | re.I,
)
_TAG_RE = re.compile(r"<[^>]+>")
_JSON_LD_RE = re.compile(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', re.I | re.S)


class TaleoError(RuntimeError):
    pass


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", html_mod.unescape(_TAG_RE.sub(" ", v))).strip()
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


def _listing_url(url: str) -> str:
    p = urlparse(url)
    if not p.netloc:
        raise TaleoError(f"not a usable taleo URL: {url!r}")
    # strip rowFrom so we start from beginning
    q = p.query
    q = re.sub(r"(^|&)rowFrom=[^&]*", "", q)
    q = re.sub(r"(^|&)next(?:=[^&]*)?", "", q)
    q = q.lstrip("&")
    base = f"{p.scheme}://{p.netloc}{p.path}"
    return f"{base}?{q}" if q else base


def _page_url(base: str, row: int) -> str:
    if row <= 0:
        return base
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}rowFrom={row}"


def _next_row(html_text: str) -> Optional[int]:
    m = _NEXT_ROW_RE.search(html_text or "")
    if not m:
        return None
    try:
        return int(m.group(1))
    except Exception:
        return None


def _extract_jsonld_description(html_text: str) -> Optional[str]:
    for m in _JSON_LD_RE.finditer(html_text or ""):
        raw = m.group(1).strip()
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        objs = data if isinstance(data, list) else [data]
        for obj in objs:
            if isinstance(obj, dict) and (obj.get("@type") == "JobPosting" or (isinstance(obj.get("@type"), list) and "JobPosting" in obj.get("@type"))):
                desc = obj.get("description")
                if isinstance(desc, str) and desc.strip():
                    return re.sub(r"\s+", " ", _TAG_RE.sub(" ", html_mod.unescape(desc))).strip()[:25000]
    return None


def _extract_location_from_detail(html_text: str) -> str:
    # simple label-based extraction
    m = re.search(r"Location\s*</[^>]+>\s*<[^>]+>(.*?)<", html_text or "", re.I | re.S)
    if m:
        return _norm(m.group(1)) or ""
    return ""


@register
class TaleoAdapter(BoardAdapter):
    provider_name = "taleo"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        try:
            p = urlparse(url)
        except ValueError:
            return False
        host = (p.hostname or "").lower()
        path = (p.path or "").lower()
        return host.endswith(".tbe.taleo.net") or ("taleo" in host and "/ats/careers/" in path)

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
        base = _listing_url((slug or "").strip())
        if not base.lower().startswith("http"):
            raise TaleoError("taleo slug must be a full searchResults URL")
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "pages": 0, "items": 0, "errors": [], "truncated": False}
        records: List[JobRecord] = []
        seen: set = set()
        row = 0
        pages = 0
        while pages < MAX_PAGES:
            url = _page_url(base, row)
            rl.wait()
            status, raw, _headers = self._fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            pages += 1
            if status in (404, 410):
                if row == 0:
                    raise TaleoError(f"taleo board not found: {url} -> {status}")
                raise TaleoError(f"taleo later page HTTP {status} for {url}")
            if status != 200:
                if row == 0:
                    raise TaleoError(f"taleo listing HTTP {status} for {url}")
                raise TaleoError(f"taleo later page HTTP {status} for {url}")
            html_text = raw.decode("utf-8", errors="replace")
            found = 0
            for m in _JOB_LINK_RE.finditer(html_text):
                href = html_mod.unescape(m.group("href"))
                rid = m.group("rid")
                title = _norm(m.group("title"))
                if not rid or not title:
                    continue
                full_url = urljoin(url, href)
                item = {"rid": rid, "title": title, "url": full_url}
                rec = self.build_record(item, base, board_config=board_config)
                if rec is None or rec.ats_id in seen:
                    continue
                seen.add(rec.ats_id)
                records.append(rec)
                found += 1
                if limit is not None and len(records) >= limit:
                    self.last_board["items"] = len(records)
                    self.last_board["truncated"] = True
                    return records
            if row > 0 and found == 0:
                raise TaleoError(f"taleo returned no postings at row {row} after announcing more")
            next_row = _next_row(html_text)
            if next_row is None:
                break
            if next_row <= row or found == 0:
                raise TaleoError(f"taleo pagination stalled at row {row}")
            row = next_row
        else:
            raise TaleoError(f"taleo pagination guard exceeded for {base}")
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], base: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(item, base, board_config=board_config)

    def extract_direct_fields(self, item: Dict[str, Any], base: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        rid = str(item.get("rid") or "").strip()
        title = _norm(item.get("title"))
        if not rid or not title:
            return None
        url = item.get("url") if isinstance(item.get("url"), str) else base
        company = (board_config.name if board_config and board_config.name else None) or urlparse(base).hostname or "taleo"
        # board key = org/cws from URL if present
        p = urlparse(base)
        qs = dict(re.findall(r"([^=&]+)=([^&]*)", p.query or ""))
        board_key = f"{qs.get('org','org')}:{qs.get('cws','cws')}:{p.hostname or ''}"
        gid = make_global_id(self.provider_name, board_key, rid)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=rid,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            description="",
            raw=json.dumps(item, ensure_ascii=False),
        )
