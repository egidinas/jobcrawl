#!/usr/bin/env python3
"""
BreezyHR board adapter (26 boards in the 5,936-board set).

BreezyHR exposes a single public JSON endpoint per tenant (alpha ported
in spirit from kalil0321/ats-scrapers `breezy.py`, MIT, Copyright (c)
2026 Kalil Bouzigues — re-expressed as original code; see
ATS_ALPHA_GAP_AUDIT.md):

    GET https://{slug}.breezy.hr/json

Returns `[{"id":..., "name":..., "location":..., ...}]` — EVERY position
in one response, NO pagination. Each position carries title, location
(structured city/state/country with a remote flag), department, salary
range, full-time/part-time type and the canonical job URL.

Doctrines (the alpha's, kept):
  * the LIST endpoint does NOT include the job description. Each detail
    page carries the body in a `<div class="description">` block — read
    best-effort per posting (the listing row survives a failed detail);
  * a tenant WITHOUT an active careers site answers with a 302 redirect
    to `https://breezy.hr/` (the marketing site) -> BreezyError
    (company_not_found). A tenant WITH an active site but zero openings
    answers 200 `[]` — handled cleanly (empty_board);
  * 403 on the listing is edge rate-limiting (CF/Akamai-style), NOT an
    auth failure: the retry path handles it; a surviving 403 is recorded
    with the no-stealth note (policy) — never bypassed;
  * the older v3 API (`api.breezy.hr/v3/...`) is OAuth-gated and is NOT
    used — only the public unauthenticated endpoint.

`location.remote` (bool) is the ONLY explicit remote signal ->
EXPLICIT-ONLY `is_remote`. Multiple `locations` entries are preserved in
the plural `locations` column (" | "-joined).

Routing: `detect()` matches `*.breezy.hr` hosts; employer-branded Breezy
sites are provider-specified (`--provider breezy --slug <slug>`).

[VERIFY] markers flag the type-id vocabulary and the detail-page website
button for one live read each.

Live: `python3 adapters/live_runner.py --provider breezy --slug <slug> --limit N --live`.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple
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

API_TEMPLATE = "https://{slug}.breezy.hr/json"
MARKETING_SITE = "breezy.hr"  # the 302 bounce target for tenants without a site
DEFAULT_GAP_S = 3.0

# [VERIFY] type-id vocabulary against live tenants (Breezy prints both
# string ids and numeric ones; the string forms are the safe subset).
_TYPE_MAP = {
    "full-time": "FULL_TIME", "fulltime": "FULL_TIME", "full_time": "FULL_TIME",
    "part-time": "PART_TIME", "parttime": "PART_TIME", "part_time": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT",
    "intern": "INTERN", "internship": "INTERN",
    "temporary": "TEMPORARY", "temp": "TEMPORARY",
}

_DESCRIPTION_DIV_RE = re.compile(
    r'<div\b[^>]*class="[^"]*\bdescription\b[^"]*"[^>]*>([\s\S]*?)</div>',
    re.IGNORECASE)
_WEBSITE_LINK_RE = re.compile(
    r'<a\b[^>]*href="(https?://[^"]+)"[^>]*>(?=[^<]*(?:website|webseite|url))',
    re.IGNORECASE)


class BreezyError(RuntimeError):
    """A BreezyHR board could not be read."""


def _place_label(place: Dict[str, Any]) -> str:
    bits = [str(place[k]).strip() for k in ("city", "state", "country")
            if isinstance(place.get(k), str) and str(place[k]).strip()]
    return ", ".join(bits)


def _breezy_places(item: Dict[str, Any]) -> Tuple[List[str], Optional[bool]]:
    """(places, is_remote) — places from `locations` else `location`; the
    remote flag is EXPLICIT-ONLY (per-place or top-level)."""
    places: List[str] = []
    remote: Optional[bool] = None
    records = item.get("locations")
    records = [p for p in records if isinstance(p, dict)] if isinstance(records, list) else []
    primary = item.get("location")
    if not records and isinstance(primary, dict):
        records = [primary]
    for place in records:
        label = _place_label(place)
        if label and label not in places:
            places.append(label)
        if remote is None and isinstance(place.get("remote"), bool):
            remote = place["remote"]
    if remote is None and isinstance(primary, dict) and isinstance(primary.get("remote"), bool):
        remote = primary["remote"]
    if remote is None and isinstance(item.get("remote"), bool):
        remote = item["remote"]
    return places, remote


@register
class BreezyAdapter(BoardAdapter):
    provider_name = "breezy"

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
        return host == "breezy.hr" or host.endswith(".breezy.hr")

    @staticmethod
    def _resolve_slug(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise BreezyError("empty breezy slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            host = (parsed.hostname or "").lower()
            if not (host == "breezy.hr" or host.endswith(".breezy.hr")):
                raise BreezyError(f"not a BreezyHR URL: {slug!r}")
            label = host[:-len(".breezy.hr")] if host.endswith(".breezy.hr") else ""
            if not label or "." in label:
                raise BreezyError(f"not a BreezyHR tenant subdomain: {slug!r}")
            s = label
        if "/" in s or "." in s:
            raise BreezyError(f"breezy slug must be a bare tenant name: {slug!r}")
        return s

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        tenant = self._resolve_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"tenant": tenant, "pages": 0, "items": 0,
                           "empty_board": False, "details_read": 0, "errors": []}

        rl.wait()
        status, raw_bytes, headers = _run_fetch(API_TEMPLATE.format(slug=tenant),
                                                transport, retry, limiter)
        self.last_board["pages"] += 1

        if status in (301, 302, 303, 307, 308):
            location = ""
            for k, v in (headers or {}).items():
                if k.lower() == "location":
                    location = v
                    break
            if MARKETING_SITE in location:
                raise BreezyError(
                    f"breezy company_not_found: {tenant!r} has no active careers "
                    f"site (302 -> {location!r})")
        if status == 403:
            raise BreezyError(
                f"breezy {tenant!r}: listing answered 403 after retries — "
                f"edge rate-limit or block; no browser-TLS fallback per policy")
        if status != 200:
            raise BreezyError(f"breezy API HTTP {status} for {tenant}")
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            raise BreezyError(
                f"breezy {tenant!r}: listing answered 200 with non-JSON "
                f"(likely a redirect page) [VERIFY transport redirect policy]")
        if not isinstance(payload, list):
            raise BreezyError(f"breezy returned non-list JSON for {tenant}")

        records: List[JobRecord] = []
        seen: set = set()
        for item in payload:
            if not isinstance(item, dict):
                continue
            rec = self._record(item, tenant)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._hydrate_details(records, rl, transport, retry, limiter)
        return records

    def _record(self, item: Dict[str, Any], tenant: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        ats_id = str(item.get("id") or "").strip()
        title = (item.get("name") or "").strip() if isinstance(item.get("name"), str) else ""
        url = item.get("url") if isinstance(item.get("url"), str) else ""
        if not ats_id or not title or not url.strip():
            return None

        places, is_remote = _breezy_places(item)

        type_info = item.get("type")
        type_id = type_info.get("id") if isinstance(type_info, dict) else None
        employment_type = _TYPE_MAP.get(str(type_id).strip().lower()) if type_id else None

        company_info = item.get("company")
        company_name = (company_info.get("name")
                        if isinstance(company_info, dict) and isinstance(company_info.get("name"), str)
                        else None)

        salary = item.get("salary")
        salary_summary = salary.strip() if isinstance(salary, str) and salary.strip() else None

        published = item.get("published_date")
        posted_at = published.strip() if isinstance(published, str) and published.strip() else None

        gid = make_global_id(self.provider_name, tenant, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url.strip(),
            title=title,
            company=company_name or tenant,
            ats_type=self.provider_name,
            location=places[0] if places else "",
            locations=" | ".join(places) if len(places) > 1 else None,
            description="",   # the LIST carries no description (detail fills it)
            is_remote=is_remote,                # EXPLICIT-ONLY
            employment_type=employment_type,
            department=item.get("department").strip()
            if isinstance(item.get("department"), str) and item.get("department").strip() else None,
            salary_summary=salary_summary,
            posted_at=posted_at,
            raw=json.dumps(item, ensure_ascii=False),  # the JSON row as served
            fetched_at=ts,
        )

    def _hydrate_details(self, records: List[JobRecord], rl: MinGapRateLimiter,
                         transport, retry, limiter) -> None:
        """Best-effort detail reads: `<div class="description">` + website link."""
        for rec in records:
            if not rec.url:
                continue
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status != 200:
                continue  # best-effort: the listing row stands
            text = raw_bytes.decode("utf-8", errors="replace")
            m = _DESCRIPTION_DIV_RE.search(text)
            if m and m.group(1).strip() and not rec.description:
                rec.description = m.group(1).strip()
            if not rec.company_website:
                wm = _WEBSITE_LINK_RE.search(text)
                if wm:
                    rec.company_website = wm.group(1)


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="breezy", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())