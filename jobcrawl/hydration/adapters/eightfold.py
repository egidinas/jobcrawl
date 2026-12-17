#!/usr/bin/env python3
"""
Eightfold AI ("PCSX") board adapter — Infineon / Lam Research / Microsoft class.

Eightfold powers the careers sites of many large enterprises (Microsoft,
Nvidia, Cisco, AT&T, Booking, Dolby, Activision, Bayer, ...). All share one
search endpoint (alpha ported in spirit from kalil0321/ats-scrapers
`eightfold.py`, MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as
original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET {tenant_url}/api/pcsx/search?domain={company_domain}&query=&start=N&sort_by=timestamp

tenant_url shapes: `https://{slug}.eightfold.ai` (hosted) or
`https://apply.careers.{company}.com` (custom domain).

Alpha facts implemented here:
  * **10 positions per page is the SERVER-SIDE cap** (`num_results`, `size`
    etc. are ignored) — we page `start += 10` and never request more;
  * `data.count` = the TRUE total -> pagination runs until the unique-id
    coverage reaches it (or a short/empty page ends the walk); a MAX_PAGES
    runaway guard flags `list_truncated` instead of stopping silently;
  * **multi-location preservation**: `standardizedLocations`/`locations`
    (dict or string entries) + `primaryLocation` -> the plural `locations`
    field (" | "-joined distinct labels) AND the primary `location`;
  * requisition: `atsJobId`/`ats_job_id`/`displayJobId`/`display_job_id`;
  * posted: `postedTs`/`creationTs`/`t_create`/`t_update` (epoch s/ms or ISO);
  * description: `job_description` (HTML -> stripped plain text);
  * workplace: `workLocationOption`/`locationFlexibility` (+ snake_case) ->
    EXPLICIT-ONLY is_remote (remote -> True, onsite -> False,
    hybrid/flexible -> None);
  * some tenants sit behind Cloudflare and 403 plain HTTP (Bayer, AT&T,
    Activision, Verizon observed upstream). The reference falls back to
    browser-TLS fingerprinting — **we do NOT** (no stealth per policy): a 403
    flags `waf_blocked` + an error note and returns no rows.

[VERIFY] markers flag the response-envelope nesting, the `domain` parameter
derivation, and the ats_id key chain for one live read each.

Live: `python3 adapters/live_runner.py --provider eightfold --slug <tenant>|<domain> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

PAGE_SIZE = 10               # SERVER-SIDE cap (num_results/size are ignored)
MAX_PAGES = 1_000            # runaway guard (10K positions); truncation flagged
DEFAULT_GAP_S = 2.0

_WORKPLACE_KEYS = ("workLocationOption", "work_location_option",
                   "locationFlexibility", "location_flexibility")
_TAG_RE = re.compile(r"<[^>]+>")


def _strip_html(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def _parse_ts(value: Any) -> Optional[str]:
    """Epoch seconds/milliseconds or ISO string -> plain UTC ISO; else None."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        n = float(value)
        if n > 1e12:      # milliseconds
            n /= 1000.0
        try:
            return datetime.fromtimestamp(n, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            return None
    s = str(value).strip()
    if not s:
        return None
    if s.isdigit():
        return _parse_ts(int(s))
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if dt.tzinfo else dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _location_label(entry: Any) -> Optional[str]:
    if isinstance(entry, str):
        return entry.strip() or None
    if isinstance(entry, dict):
        parts = [str(entry[k]).strip() for k in ("city", "state", "country")
                 if isinstance(entry.get(k), str) and entry[k].strip()]
        if parts:
            return ", ".join(parts)
        name = entry.get("name") or entry.get("label")
        if isinstance(name, str) and name.strip():
            return name.strip()
    return None


def posting_places(item: Dict[str, Any]) -> List[str]:
    """Distinct location labels (multi-location preservation), primary first."""
    labels: List[str] = []
    primary = _location_label(item.get("primaryLocation") or item.get("primary_location"))
    for key in ("standardizedLocations", "locations"):
        entries = item.get(key)
        if isinstance(entries, list) and entries:
            for entry in entries:
                lbl = _location_label(entry)
                if lbl and lbl not in labels:
                    labels.append(lbl)
            break
    if primary and primary not in labels:
        labels.insert(0, primary)
    elif primary:
        labels.remove(primary)
        labels.insert(0, primary)
    return labels


def _workplace_from(item: Dict[str, Any]) -> tuple:
    """(is_remote, workplace_type) — EXPLICIT-ONLY from the flexibility keys."""
    for key in _WORKPLACE_KEYS:
        v = item.get(key)
        if isinstance(v, str) and v.strip():
            norm = v.strip().lower().replace("-", "").replace("_", "")
            if "remote" in norm or "telecommute" in norm:
                return True, "remote"
            if "onsite" in norm or "office" in norm:
                return False, "onsite"
            if "hybrid" in norm or "flexible" in norm:
                return None, "hybrid"
    return None, None


def _employment_from(item: Dict[str, Any]) -> Optional[str]:
    v = item.get("employmentType") or item.get("employment_type")
    if isinstance(v, dict):
        v = v.get("name") or v.get("id")
    if not isinstance(v, str) or not v.strip():
        return None
    norm = v.strip().lower().replace("-", "_").replace(" ", "_")
    table = {
        "full_time": "FULL_TIME", "fulltime": "FULL_TIME", "permanent": "FULL_TIME",
        "part_time": "PART_TIME", "parttime": "PART_TIME",
        "contract": "CONTRACT", "contractor": "CONTRACT", "fixed_term": "CONTRACT",
        "intern": "INTERN", "internship": "INTERN", "trainee": "INTERN",
        "temporary": "TEMPORARY", "seasonal": "TEMPORARY", "casual": "TEMPORARY",
    }
    if norm in table:
        return table[norm]
    for needle, mapped in table.items():
        if needle in norm:
            return mapped
    return None


@register
class EightfoldAdapter(BoardAdapter):
    provider_name = "eightfold"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return "eightfold.ai" in u or "apply.careers." in u

    @staticmethod
    def _resolve(slug: str) -> tuple:
        """(tenant_url, domain). Slug forms: bare tenant | full URL | tenant|domain."""
        s = (slug or "").strip()
        domain_override = None
        if "|" in s:
            s, _, domain_override = s.partition("|")
            s = s.strip()
            domain_override = domain_override.strip() or None
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            tenant = f"{parsed.scheme}://{parsed.netloc}"
            host = (parsed.hostname or "").lower()
        elif s:
            tenant = f"https://{s}.eightfold.ai"
            host = f"{s}.eightfold.ai"
        else:
            raise ValueError("empty eightfold slug")
        # domain param default: first host label [VERIFY against one live tenant].
        domain = domain_override or host.split(".", 1)[0]
        return tenant, domain

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        max_pages: int = MAX_PAGES,
    ) -> List[JobRecord]:
        """Fetch an Eightfold board (10/page server cap; count-driven walk)."""
        tenant, domain = self._resolve(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"tenant": tenant, "domain": domain, "pages": 0,
                           "count": None, "items": 0, "waf_blocked": False,
                           "list_truncated": False, "errors": []}

        seen_ids: set = set()
        records: List[JobRecord] = []
        count: Optional[int] = None

        for page in range(max_pages):
            if limit is not None and len(records) >= limit:
                self.last_board["list_truncated"] = True
                break
            start = page * PAGE_SIZE
            url = (f"{tenant}/api/pcsx/search?domain={domain}"
                   f"&query=&start={start}&sort_by=timestamp")
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            if status == 403:
                # Cloudflare-gated tenant: NO stealth fallback (policy). Flag it.
                self.last_board["waf_blocked"] = True
                self.last_board["errors"].append(
                    f"HTTP 403 (Cloudflare WAF) on {url} — plain HTTP refused; "
                    f"no browser-TLS fallback per policy")
                break
            if status != 200:
                self.last_board["errors"].append(f"search HTTP {status} at start={start}")
                break
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                self.last_board["errors"].append("search non-JSON")
                break
            items, reported = _read_page(data)
            if reported is not None and count is None:
                count = reported
                self.last_board["count"] = reported
            if not items:
                break
            new = 0
            for item in items:
                if not isinstance(item, dict):
                    continue
                rec = self._record(item, tenant)
                if rec is None:
                    continue
                key = rec.ats_id or rec.url
                if key in seen_ids:
                    continue
                seen_ids.add(key)
                records.append(rec)
                new += 1
            if len(items) < PAGE_SIZE:
                break  # short page -> natural end
            if new == 0:
                self.last_board["errors"].append("page added no new positions (wrap?) — stopping")
                break
            if count is not None and len(seen_ids) >= count:
                break  # coverage reached the true total
        else:
            self.last_board["list_truncated"] = True  # max_pages hit

        self.last_board["items"] = len(records)
        return records[:limit] if limit else records

    def _record(self, item: Dict[str, Any], tenant: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        title = item.get("name") or item.get("posting_name") or item.get("title")
        title = title.strip() if isinstance(title, str) and title.strip() else None
        if not title:
            return None
        ats_id = str(item.get("id") or item.get("applicationId")
                     or item.get("jobId") or "")  # [VERIFY] id key chain
        requisition = (item.get("atsJobId") or item.get("ats_job_id")
                       or item.get("displayJobId") or item.get("display_job_id"))
        places = posting_places(item)
        is_remote, workplace_type = _workplace_from(item)
        dept = item.get("department")
        if isinstance(dept, dict):
            dept = dept.get("name") or dept.get("label")

        source_id = ats_id or item.get("url") or title
        gid = make_global_id(self.provider_name, tenant, source_id)
        ts = now_iso()
        posted = _parse_ts(item.get("postedTs") or item.get("creationTs")
                           or item.get("t_create") or item.get("t_update"))
        company = item.get("companyName") or item.get("company_name") or tenant.split("//")[-1]
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=source_id,
            requisition_id=str(requisition) if requisition else None,
            url=item.get("url") or item.get("applyUrl") or f"{tenant}/careers/job/{source_id}",
            title=title,
            company=company if isinstance(company, str) else tenant,
            ats_type=self.provider_name,
            location=places[0] if places else "",
            locations=" | ".join(places) if places else None,   # MULTI-LOCATION preserved
            department=dept if isinstance(dept, str) else None,
            employment_type=_employment_from(item),
            description=_strip_html(item.get("job_description")) or None,
            is_remote=is_remote,                # EXPLICIT-ONLY
            workplace_type=workplace_type,
            posted_at=posted,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )


def _read_page(data: Any) -> tuple:
    """(positions list, true total or None) from the pcsx/search envelope.

    Tolerant of the nesting ([VERIFY] exact shape): positions under
    data/positions/results/items (possibly nested one level under "data"),
    count under data.count / count.
    """
    if not isinstance(data, dict):
        return [], None
    count = data.get("count")
    inner = data.get("data")
    if isinstance(inner, dict):
        if count is None:
            count = inner.get("count")
        candidate = inner
    else:
        candidate = data
    positions: Optional[List[Any]] = None
    for key in ("positions", "results", "items", "jobPostings", "data"):
        val = candidate.get(key) if isinstance(candidate, dict) else None
        if isinstance(val, list):
            positions = val
            break
    if positions is None and isinstance(inner, list):
        positions = inner
    try:
        count = int(count) if count is not None else None
    except (TypeError, ValueError):
        count = None
    return (positions or []), count


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="eightfold", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())