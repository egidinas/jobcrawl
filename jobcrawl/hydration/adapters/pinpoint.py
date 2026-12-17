#!/usr/bin/env python3
"""
Pinpoint (pinpointhq.com) board adapter.

Public, unauthenticated JSON endpoint per tenant:
    GET https://{slug}.pinpointhq.com/postings.json

Returns {"data": [...]} (or a list) with active postings. 404 means the
tenant has no active Pinpoint careers site (terminal).

Reference contract: kalil0321/ats-scrapers `pinpoint.py` (MIT, Copyright (c)
2026 Kalil Bouzigues) — re-expressed as original code for this codebase.

[VERIFY] live: response envelope shape on a real tenant (data/list) and
whether location uses `name` vs `city`/`province` consistently.
"""

from __future__ import annotations
from .base import USER_AGENT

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

API_PATH = "/postings.json"
DEFAULT_GAP_S = 2.0

# Pinpoint workplace_type / employment_type values are explicit strings.
# Remote is explicit-only: only "remote" => True; missing/other => None.
_EMPLOYMENT_MAP = {
    "full_time": "FULL_TIME",
    "fulltime": "FULL_TIME",
    "part_time": "PART_TIME",
    "parttime": "PART_TIME",
    "contract": "CONTRACT",
    "contractor": "CONTRACT",
    "temporary": "TEMPORARY",
    "temp": "TEMPORARY",
    "intern": "INTERN",
    "internship": "INTERN",
}

# Upstream keys we intentionally consume/map for this adapter (for unmapped-field rescue).
CONSUMED_KEYS = {
    "id", "title", "url", "location", "compensation_minimum", "compensation_maximum",
    "compensation_currency", "compensation_frequency", "compensation_visible",
    "workplace_type", "employment_type", "department", "job", "description",
    "key_responsibilities", "key_responsibilities_header",
    "skills_knowledge_expertise", "skills_knowledge_expertise_header",
    "benefits", "benefits_header", "reporting_to", "requisition_id",
    "deadline_at", "deadline_at_type", "path", "application_url",
    "created_at", "updated_at",
}


class PinpointError(RuntimeError):
    """A Pinpoint board could not be read."""


def _clean_text(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    # keep byte-faithful-ish content but normalize whitespace for text fields
    t = re.sub(r"\s+", " ", value).strip()
    return t or None


def _html_to_text(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    s = re.sub(r"<[^>]+>", " ", value)
    s = s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    s = re.sub(r"\s+", " ", s).strip()
    return s or None


def _normalize_posted_at(value: Any) -> Optional[str]:
    """Normalize to ISO-8601 UTC for datetimes; preserve date-only YYYY-MM-DD."""
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    # date-only
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return s
    # common ISO forms
    m = re.match(
        r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$",
        s,
    )
    if m:
        # If timezone is present and non-UTC, we keep a conservative UTC-normalized form only when Z/+00:00.
        # Otherwise preserve original normalized seconds+Z when clearly UTC; else keep original string.
        tz = m.group(3)
        if tz is None or tz == "Z" or tz in ("+00:00", "+0000"):
            return f"{m.group(1)}T{m.group(2)}Z"
        # has explicit non-UTC offset: keep as ISO-like with offset normalized
        tz_norm = tz
        if re.fullmatch(r"[+-]\d{4}", tz):
            tz_norm = tz[:3] + ":" + tz[3:]
        return f"{m.group(1)}T{m.group(2)}{tz_norm}"
    return s


def _location_fields(loc: Any) -> Tuple[str, Optional[str]]:
    if not isinstance(loc, dict):
        if isinstance(loc, str) and loc.strip():
            return loc.strip(), None
        return "", None
    parts = []
    for key in ("name", "city", "province", "postal_code", "country"):
        v = loc.get(key)
        if isinstance(v, str) and v.strip() and v.strip() not in parts:
            # avoid duplicating name if it already contains city
            parts.append(v.strip())
    # prefer compact readable location; keep name first if present
    if isinstance(loc.get("name"), str) and loc["name"].strip():
        text = loc["name"].strip()
    else:
        bits = [str(loc.get(k)).strip() for k in ("city", "province", "country") if isinstance(loc.get(k), str) and str(loc.get(k)).strip()]
        text = ", ".join(bits)
    country = None
    for key in ("country", "country_code"):
        v = loc.get(key)
        if isinstance(v, str) and len(v.strip()) == 2 and v.strip().isalpha():
            country = v.strip().upper()
            break
    return text, country


def _join_description(item: Dict[str, Any]) -> Optional[str]:
    sections: List[str] = []
    for body_key, header_key in (
        ("description", None),
        ("key_responsibilities", "key_responsibilities_header"),
        ("skills_knowledge_expertise", "skills_knowledge_expertise_header"),
        ("benefits", "benefits_header"),
    ):
        body = _html_to_text(item.get(body_key))
        if not body:
            continue
        header = _clean_text(item.get(header_key)) if header_key else None
        if header:
            sections.append(f"{header}\n{body}")
        else:
            sections.append(body)
    if not sections:
        return None
    return "\n\n".join(sections)[:25000]


@register
class PinpointAdapter(BoardAdapter):
    provider_name = "pinpoint"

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
        return host == "pinpointhq.com" or host.endswith(".pinpointhq.com")

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise PinpointError("empty pinpoint slug")
        if s.lower().startswith(("http://", "https://")):
            p = urlparse(s)
            if not p.netloc:
                raise PinpointError(f"not a usable pinpoint URL: {slug!r}")
            return f"{p.scheme}://{p.netloc}"
        if "/" in s or "." in s:
            raise PinpointError(f"pinpoint slug must be a bare tenant name or full URL: {slug!r}")
        return f"https://{s}.pinpointhq.com"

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
        api_url = f"{base}{API_PATH}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "items": 0, "errors": [], "closed": False}

        rl.wait()
        status, raw_bytes, _headers = _run_fetch(
            api_url, transport, retry, limiter,
            headers={"Accept": "application/json", "User-Agent": USER_AGENT},
        )
        if status in (404, 410):
            raise PinpointError(f"pinpoint board not found: {base} (HTTP {status})")
        if status != 200:
            raise PinpointError(f"pinpoint API HTTP {status} for {api_url}")
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError as e:
            raise PinpointError(f"pinpoint returned non-JSON for {api_url}: {e}")

        items = payload.get("data") if isinstance(payload, dict) else payload
        if not isinstance(items, list):
            raise PinpointError(f"pinpoint returned unreadable payload for {api_url}")

        records: List[JobRecord] = []
        seen: set = set()
        for item in items:
            if not isinstance(item, dict):
                continue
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
        title = item.get("title")
        if not isinstance(title, str) or not title.strip():
            return None
        ats_id = str(item.get("id") or "").strip()
        if not ats_id:
            return None

        url = item.get("url") or item.get("application_url")
        if not (isinstance(url, str) and url.strip()):
            path = item.get("path")
            if isinstance(path, str) and path.strip():
                url = f"{base}{path if path.startswith('/') else '/' + path}"
            else:
                url = f"{base}/en/postings/{ats_id}"
        url = url.strip()

        loc_text, country = _location_fields(item.get("location"))
        workplace = (item.get("workplace_type") or "").strip().lower() if isinstance(item.get("workplace_type"), str) else None
        is_remote = True if workplace == "remote" else None  # explicit-only

        emp_raw = item.get("employment_type")
        employment_type = _EMPLOYMENT_MAP.get(str(emp_raw).strip().lower()) if isinstance(emp_raw, str) else None

        comp = item.get("compensation") if isinstance(item.get("compensation"), dict) else {}
        min_v = item.get("compensation_minimum", comp.get("min") if isinstance(comp, dict) else None)
        max_v = item.get("compensation_maximum", comp.get("max") if isinstance(comp, dict) else None)
        currency = item.get("compensation_currency") or (comp.get("currency") if isinstance(comp, dict) else None)
        freq = item.get("compensation_frequency") or (comp.get("frequency") if isinstance(comp, dict) else None)

        dept = item.get("department")
        if not dept and isinstance(item.get("job"), dict):
            dept = (item["job"].get("department") or {}).get("name") if isinstance(item["job"].get("department"), dict) else None
        if isinstance(dept, dict):
            dept = dept.get("name")
        dept = dept.strip() if isinstance(dept, str) and dept.strip() else None

        deadline = _normalize_posted_at(item.get("deadline_at"))
        posted = _normalize_posted_at(item.get("created_at") or item.get("published_at"))
        updated = _normalize_posted_at(item.get("updated_at"))

        company = (board_config.name if board_config and board_config.name else None) or _clean_text(item.get("company_name")) or base
        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title.strip(),
            company=company,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country,
            description=_join_description(item) or "",
            is_remote=is_remote,
            workplace_type=workplace if workplace in {"remote", "hybrid", "onsite", "on_site"} else None,
            employment_type=employment_type,
            commitment=str(emp_raw).strip() if isinstance(emp_raw, str) and emp_raw.strip() else None,
            department=dept,
            posted_at=posted,
            source_updated_at=updated,
            application_deadline=deadline,
            salary_min=float(min_v) if isinstance(min_v, (int, float)) and not isinstance(min_v, bool) else None,
            salary_max=float(max_v) if isinstance(max_v, (int, float)) and not isinstance(max_v, bool) else None,
            salary_currency=str(currency).strip().upper() if isinstance(currency, str) and currency.strip() else None,
            salary_period=str(freq).strip().lower() if isinstance(freq, str) and freq.strip() else None,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter], headers: Optional[Dict[str, str]] = None):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="pinpoint", transport=transport, retry=retry, limiter=limiter,
            headers=headers or {"Accept": "application/json"},
        )

    return asyncio.run(_go())
