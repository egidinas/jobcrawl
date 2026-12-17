#!/usr/bin/env python3
"""
Lever board adapter (114 boards in the 5,936-board set).

Lever exposes a public JSON board (alpha ported in spirit from
kalil0321/ats-scrapers `lever.py`, MIT, Copyright (c) 2026 Kalil Bouzigues
— re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET https://api.lever.co/v0/postings/{slug}?mode=json

ONE fetch returns every posting with rich fields — NO per-job fetch needed:
`descriptionPlain` (full plain-text body), `categories` (commitment,
location, department, team, allLocations, level), `salaryRange`
({min,max,currency,interval}), `workplaceType` (remote/hybrid/onsite),
`createdAt` (epoch ms), `hostedUrl`/`applyUrl`, `country`.

TWO REGIONS that do not share data: a board on `jobs.lever.co` is served by
`api.lever.co`; a board on `jobs.eu.lever.co` by `api.eu.lever.co` — and the
other API answers 404. A slug says nothing about its region, so the region
is given with the slug: `acme|eu`, or the board URL as the slug
(`https://jobs.eu.lever.co/acme`). A bare slug is the US region. A 404 error
message names the other region to try.

`categories.commitment` is a freeform employer string: mapped to the
canonical employment-type enum (table below), the ORIGINAL string kept in
`commitment` for downstream display. `workplaceType` is EXPLICIT-ONLY for
`is_remote` (remote -> True, onsite -> False, hybrid -> None + workplace).

Lever listings serve OPEN postings only; there is no closure flag to read,
so `is_stale` stays None here (closure detection lives upstream in
incremental_state's miss-counting).

[VERIFY] markers flag the salary-interval vocabulary for one live read.

Live: `python3 adapters/live_runner.py --provider lever --slug <slug>[|eu] --limit N --live`.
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

API_TEMPLATE = "https://{host}/v0/postings/{slug}?mode=json"
BOARD_TEMPLATE = "https://{host}/{slug}"
BOARD_HOSTS = {"jobs.lever.co": "us", "jobs.eu.lever.co": "eu"}
API_HOSTS = {"us": "api.lever.co", "eu": "api.eu.lever.co"}
DEFAULT_GAP_S = 3.0

# Explicit consumed keys for unmapped-field rescue / provenance accounting.
# salaryRange/salaryDescription/salaryDescriptionPlain intentionally NOT consumed
# (kept as genuine compensation metadata unless/until fully mapped).
CONSUMED_KEYS = {
    "id", "categories", "createdAt", "hostedUrl", "applyUrl", "workplaceType",
    "description", "descriptionPlain", "descriptionBody", "descriptionBodyPlain",
    "lists", "opening", "openingPlain", "text", "additional", "additionalPlain",
    "country",
}

# `categories.commitment` is freeform: map common variants, keep the original.
_COMMITMENT_MAP = {
    "full-time": "FULL_TIME", "fulltime": "FULL_TIME", "full time": "FULL_TIME",
    "regular": "FULL_TIME",
    "part-time": "PART_TIME", "parttime": "PART_TIME", "part time": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "consultant": "CONTRACT",
    "freelance": "CONTRACT", "fixed-term": "CONTRACT",
    "internship": "INTERN", "intern": "INTERN", "co-op": "INTERN",
    "temporary": "TEMPORARY", "temp": "TEMPORARY", "seasonal": "TEMPORARY",
}

# [VERIFY] against one live salaryRange.interval.
_INTERVAL_MAP = {
    "YEAR": "YEAR", "1-YEAR": "YEAR", "PER-YEAR-SALARY": "YEAR",
    "MONTH": "MONTH", "1-MONTH": "MONTH", "PER-MONTH-SALARY": "MONTH",
    "WEEK": "WEEK", "1-WEEK": "WEEK", "PER-WEEK-WAGE": "WEEK",
    "DAY": "DAY", "1-DAY": "DAY", "PER-DAY-WAGE": "DAY",
    "HOUR": "HOUR", "1-HOUR": "HOUR", "PER-HOUR-WAGE": "HOUR",
}


class LeverError(RuntimeError):
    """A Lever board could not be read."""


def _ms_to_iso(value: Any) -> Optional[str]:
    """Epoch milliseconds -> plain ISO-8601 (no tz coercion)."""
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
        from datetime import datetime, timezone
        try:
            return (datetime.fromtimestamp(value / 1000.0, tz=timezone.utc)
                    .strftime("%Y-%m-%dT%H:%M:%SZ"))
        except (OverflowError, OSError, ValueError):
            return None
    return None


def _workplace_from(value: Any) -> Tuple[Optional[bool], Optional[str]]:
    """(is_remote, workplace_type) — EXPLICIT-ONLY from `workplaceType`."""
    if not isinstance(value, str) or not value.strip():
        return None, None
    norm = value.strip().lower()
    if norm == "remote":
        return True, "remote"
    if norm in ("onsite", "on-site", "on_site"):
        return False, "onsite"
    if norm == "hybrid":
        return None, "hybrid"
    return None, None


def _commitment_map(raw: Any) -> Optional[str]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    return _COMMITMENT_MAP.get(raw.strip().lower())


@register
class LeverAdapter(BoardAdapter):
    provider_name = "lever"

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
        return host in BOARD_HOSTS

    @staticmethod
    def _resolve(slug: str) -> Tuple[str, str]:
        """(tenant, region) from a slug, `slug|eu`, or a board URL."""
        s = (slug or "").strip()
        if not s:
            raise LeverError("empty lever slug")
        region = "us"
        if "|" in s:
            s, _, rest = s.partition("|")
            s = s.strip()
            r = rest.strip().lower()
            if r:
                if r not in ("us", "eu"):
                    raise LeverError(f"lever region must be us|eu: {slug!r}")
                region = r
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            host = (parsed.hostname or "").lower()
            if host in BOARD_HOSTS:
                region = BOARD_HOSTS[host]
            elif host in ("api.lever.co", "api.eu.lever.co"):
                region = "eu" if host == "api.eu.lever.co" else "us"
            else:
                raise LeverError(f"not a lever board URL: {slug!r}")
            s = parsed.path.strip("/")
        if not s or "/" in s:
            raise LeverError(f"lever slug must be a single board name: {slug!r}")
        return s, region

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,  # no-op: one fetch carries every field
    ) -> List[JobRecord]:
        tenant, region = self._resolve(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"tenant": tenant, "region": region, "pages": 0,
                           "items": 0, "empty_board": False, "errors": []}

        url = API_TEMPLATE.format(host=API_HOSTS[region], slug=tenant)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
        self.last_board["pages"] += 1
        if status == 404:
            other = "eu" if region == "us" else "us"
            raise LeverError(
                f"lever board_not_found: {url} -> 404. The regions do not "
                f"share data; try region '{other}' (slug '{tenant}|{other}' "
                f"or https://jobs{'.' + other if other == 'eu' else ''}"
                f".lever.co/{tenant})")
        if status != 200:
            raise LeverError(f"lever API HTTP {status} for {tenant} ({region})")
        try:
            data = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            raise LeverError(f"lever API answered 200 with non-JSON for {tenant}")
        if not isinstance(data, list):
            raise LeverError(f"lever API answered 200 with a non-list payload for {tenant}")

        records: List[JobRecord] = []
        seen: set = set()
        for item in data:
            if not isinstance(item, dict):
                continue
            rec = self._record(item, tenant, region)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records
        return records

    def _record(self, item: Dict[str, Any], tenant: str, region: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = str(item.get("id") or "").strip()
        title = item.get("text")
        hosted = item.get("hostedUrl")
        if not job_id or not isinstance(title, str) or not title.strip():
            return None
        if not isinstance(hosted, str) or not hosted.strip():
            return None

        categories = item.get("categories") if isinstance(item.get("categories"), dict) else {}
        # Places: `categories.location` primary + `categories.allLocations`.
        places: List[str] = []
        primary = categories.get("location")
        if isinstance(primary, str) and primary.strip():
            places.append(primary.strip())
        for lbl in categories.get("allLocations") or []:
            if isinstance(lbl, str) and lbl.strip() and lbl.strip() not in places:
                places.append(lbl.strip())

        is_remote, workplace = _workplace_from(item.get("workplaceType"))

        salary: Dict[str, Any] = {}
        rng = item.get("salaryRange")
        if isinstance(rng, dict):
            for src, dst in (("min", "salary_min"), ("max", "salary_max")):
                v = rng.get(src)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    salary[dst] = float(v)
            cur = rng.get("currency")
            if isinstance(cur, str) and cur.strip():
                salary["salary_currency"] = cur.strip().upper()
            interval = rng.get("interval")
            if isinstance(interval, str):
                period = _INTERVAL_MAP.get(interval.strip().upper())
                if period:
                    salary["salary_period"] = period

        commitment = categories.get("commitment")
        country = item.get("country")
        country_iso = (country.strip().upper()
                       if isinstance(country, str) and len(country.strip()) == 2
                       and country.strip().isalpha() else None)

        description = item.get("descriptionPlain") or item.get("description") or ""
        if not isinstance(description, str):
            description = ""

        apply_url = item.get("applyUrl")
        gid = make_global_id(self.provider_name, f"{tenant}|{region}", job_id)
        ts = now_iso()
        created = _ms_to_iso(item.get("createdAt"))
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            # Lever's public API carries no separate requisition id: the
            # posting id IS the source id (requisition stays NULL, never a
            # placeholder — the `ats_id` vs `requisition_id` invariant).
            url=hosted.strip(),
            title=title.strip(),
            company=tenant,
            ats_type=self.provider_name,
            location=places[0] if places else "",
            locations=" | ".join(places) if len(places) > 1 else None,
            country_iso=country_iso,
            description=description,
            is_remote=is_remote,                # EXPLICIT-ONLY
            workplace_type=workplace,
            employment_type=_commitment_map(commitment),
            commitment=commitment.strip() if isinstance(commitment, str) and commitment.strip() else None,
            department=categories.get("department") if isinstance(categories.get("department"), str) else None,
            team=categories.get("team") if isinstance(categories.get("team"), str) else None,
            posted_at=created,
            source_created_at=created,
            apply_url=apply_url.strip() if isinstance(apply_url, str) and apply_url.strip() else None,
            salary_min=salary.get("salary_min"),
            salary_max=salary.get("salary_max"),
            salary_currency=salary.get("salary_currency"),
            salary_period=salary.get("salary_period"),
            raw=json.dumps(item, ensure_ascii=False),  # the API row as served
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="lever", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())