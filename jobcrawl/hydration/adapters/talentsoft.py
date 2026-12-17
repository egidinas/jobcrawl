#!/usr/bin/env python3
"""
Cegid Talentsoft (talent-soft.com) board adapter.

Public career site:
    GET https://{site}.talent-soft.com/offre-de-emploi/liste-toutes-offres.aspx?mode=list&page={n}

Reference contract: kalil0321/ats-scrapers `talentsoft.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original stdlib code.

[VERIFY] live: language/path variants and per-customer markup.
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

DOMAIN = "talent-soft.com"
LIST_PATH = "/offre-de-emploi/liste-toutes-offres.aspx"
DEFAULT_GAP_S = 2.0
MAX_PAGES = 200

CONSUMED_KEYS = {
    "id", "reference", "title", "url", "location", "contract", "date", "listed",
    "description", "company",
}


class TalentsoftError(RuntimeError):
    pass


def _norm(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    t = re.sub(r"\s+", " ", html_mod.unescape(re.sub(r"<[^>]+>", " ", v))).strip()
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
    # dd/mm/yyyy
    m2 = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
    if m2:
        dd, mm, yy = m2.groups()
        return f"{yy}-{int(mm):02d}-{int(dd):02d}"
    return s


_EMPLOYMENT = {
    "cdi": "FULL_TIME", "permanent": "FULL_TIME", "full-time": "FULL_TIME",
    "cdd": "CONTRACT", "fixed-term": "CONTRACT", "contract": "CONTRACT",
    "internship": "INTERN", "stage": "INTERN", "alternance": "INTERN",
    "temporary": "TEMPORARY", "interim": "TEMPORARY", "part-time": "PART_TIME",
}


def _map_emp(v: Any) -> Optional[str]:
    if not isinstance(v, str):
        return None
    return _EMPLOYMENT.get(v.strip().lower())


def _slug_from_input(slug: str) -> str:
    s = (slug or "").strip().lower()
    if not s:
        raise TalentsoftError("empty talentsoft slug")
    if s.startswith("http"):
        p = urlparse(s)
        host = (p.hostname or "").lower()
        if not host.endswith(DOMAIN):
            raise TalentsoftError(f"not a talent-soft.com URL: {slug!r}")
        label = host[: -len("." + DOMAIN)]
        if not label:
            raise TalentsoftError(f"missing talentsoft site label: {slug!r}")
        return label
    if "." in s or "/" in s:
        raise TalentsoftError(f"talentsoft slug must be a site label or full URL: {slug!r}")
    return s


def _parse_offers(html_text: str, base: str) -> List[Dict[str, Any]]:
    offers: List[Dict[str, Any]] = []
    # each offer block
    for m in re.finditer(r'<li[^>]+class="[^"]*(?:ts-offer-list-item|offerlist-item)[^"]*"[^>]*>(.*?)</li>\s*(?=<li[^>]+class="[^"]*(?:ts-offer-list-item|offerlist-item)|</ul>|<div class="ts-offer-list|$)', html_text, re.I | re.S):
        block = m.group(1)
        a = re.search(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', block, re.I | re.S)
        if not a:
            continue
        href = html_mod.unescape(a.group(1).strip())
        title = _norm(a.group(2))
        if not title:
            continue
        # offer id from URL
        id_m = re.search(r'_(\d+)\.aspx(?:$|[?#])', href)
        offer_id = id_m.group(1) if id_m else None
        if not offer_id:
            continue
        ref = None
        ref_m = re.search(r'data-reference="([^"]+)"', block, re.I)
        if ref_m:
            ref = html_mod.unescape(ref_m.group(1).strip())
        # description list items
        listed = []
        for li in re.finditer(r'<li[^>]*>(.*?)</li>', block, re.I | re.S):
            txt = _norm(li.group(1))
            if txt:
                listed.append(txt)
        # heuristics: date looks like dd/mm/yyyy, contract like CDI/CDD etc, location last
        date = None
        contract = None
        location = None
        for it in listed:
            if not date and re.fullmatch(r"\d{1,2}/\d{1,2}/\d{4}", it):
                date = it
                continue
            if not contract and _map_emp(it):
                contract = it
                continue
            if not it.lower().startswith("r\u00e9f") and not it.lower().startswith("ref"):
                location = it
        offers.append({
            "id": offer_id,
            "reference": ref or offer_id,
            "title": title,
            "url": urljoin(base, href),
            "location": location or "",
            "contract": contract,
            "date": date,
            "listed": listed,
        })
    return offers


def _page_shows(html_text: str) -> Optional[int]:
    # active pager item
    m = re.search(r'<li[^>]+class="[^"]*active[^"]*"[^>]*>\s*<a[^>]*>\s*(\d+)\s*</a>', html_text, re.I)
    if m:
        try:
            return int(m.group(1))
        except Exception:
            return None
    return None


def _has_no_result(html_text: str) -> bool:
    return "corps_noresult" in html_text.lower() or "aucune offre" in html_text.lower() or "no result" in html_text.lower()


@register
class TalentsoftAdapter(BoardAdapter):
    provider_name = "talentsoft"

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
        return host.endswith("." + DOMAIN) or host == DOMAIN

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
        site = _slug_from_input(slug)
        base = f"https://{site}.{DOMAIN}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"site": site, "pages": 0, "items": 0, "errors": [], "truncated": False}
        records: List[JobRecord] = []
        seen = set()
        page = 1
        while page <= MAX_PAGES:
            url = f"{base}{LIST_PATH}?mode=list&page={page}"
            rl.wait()
            status, raw, _ = self._fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status in (404, 410):
                if page == 1:
                    raise TalentsoftError(f"talentsoft board not found: {url} -> {status}")
                raise TalentsoftError(f"talentsoft later page HTTP {status} for {url}")
            if status != 200:
                if page == 1:
                    raise TalentsoftError(f"talentsoft listing HTTP {status} for {url}")
                raise TalentsoftError(f"talentsoft later page HTTP {status} for {url}")
            html_text = raw.decode("utf-8", errors="replace")
            shown = _page_shows(html_text)
            if page > 1 and shown is not None and shown != page:
                break
            if page == 1 and _has_no_result(html_text):
                return []
            offers = _parse_offers(html_text, base)
            if not offers:
                if page == 1:
                    return []
                break
            added = 0
            for item in offers:
                rec = self.build_record(item, site, board_config=board_config)
                if rec is None or rec.ats_id in seen:
                    continue
                seen.add(rec.ats_id)
                records.append(rec)
                added += 1
                if limit is not None and len(records) >= limit:
                    self.last_board["items"] = len(records)
                    self.last_board["truncated"] = True
                    return records
            if added == 0:
                break
            page += 1
        self.last_board["items"] = len(records)
        return records

    def build_record(self, item: Dict[str, Any], site: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        return self.extract_direct_fields(item, site, board_config=board_config)

    def extract_direct_fields(self, item: Dict[str, Any], site: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        job_id = str(item.get("id") or "").strip()
        title = _norm(item.get("title"))
        if not job_id or not title:
            return None
        url = item.get("url") if isinstance(item.get("url"), str) else f"https://{site}.{DOMAIN}/"
        company = (board_config.name if board_config and board_config.name else None) or site
        location = _norm(item.get("location")) or ""
        employment_type = _map_emp(item.get("contract"))
        posted_at = _normalize_posted_at(item.get("date"))
        gid = make_global_id(self.provider_name, site, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url,
            title=title,
            company=company,
            ats_type=self.provider_name,
            location=location,
            description="",
            employment_type=employment_type,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),
        )
