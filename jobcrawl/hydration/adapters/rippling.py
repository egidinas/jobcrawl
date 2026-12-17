#!/usr/bin/env python3
"""
Rippling board adapter (17 boards in the 5,936-board set).

Rippling is a two-step public API (alpha ported in spirit from
kalil0321/ats-scrapers `rippling.py`, MIT, Copyright (c) 2026 Kalil
Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    Listing: GET https://api.rippling.com/platform/api/ats/v1/board/{slug}/jobs
        -> every ACTIVE posting with id/title/department/workLocation, but
           NO description and NO dates.
    Detail:  GET https://api.rippling.com/platform/api/ats/v1/board/{slug}/jobs/{id}
        -> adds `description` (split into `company` + `role` HTML),
           `employmentType` (dict: `label` enum + `id` display string),
           `createdOn` ISO timestamp, `workLocations` array, and
           `payRangeDetails`.

The listing payload is `{items|jobs: [...]}` or a bare list. Detail
enrichment is BEST-EFFORT: any non-2xx keeps the listing row as-is (the row
survives a rate-limited or unavailable detail page).

`employmentType.label` is a stable enum (SALARIED_FT / HOURLY_PT /
CONTRACTOR / ... -> canonical); the `id` is the user-facing display string
("Salaried, full-time") kept in `commitment`.

Rippling exposes NO remote flag on either surface, so `is_remote` stays
None (EXPLICIT-ONLY — never inferred).

Routing: `detect()` matches `ats.rippling.com` board hosts; provider-
specified for the rest (`--provider rippling --slug <slug>`).

[VERIFY] markers flag the payRangeDetails shape for one live read.

Live: `python3 adapters/live_runner.py --provider rippling --slug <slug> --limit N --live`.
"""

from __future__ import annotations
from .base import USER_AGENT

import html as html_mod
import json
import re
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

API_TEMPLATE = "https://api.rippling.com/platform/api/ats/v1/board/{slug}/jobs"
DETAIL_TEMPLATE = "https://api.rippling.com/platform/api/ats/v1/board/{slug}/jobs/{id}"
BOARD_TEMPLATE = "https://ats.rippling.com/{slug}/jobs/{id}"
DEFAULT_GAP_S = 3.0

_TAG_RE = re.compile(r"<[^>]+>")

# Rippling's `employmentType.label` is a stable enum.
_EMPLOYMENT_TYPE_MAP = {
    "SALARIED_FT": "FULL_TIME", "SALARIED_PT": "PART_TIME",
    "HOURLY_FT": "FULL_TIME", "HOURLY_PT": "PART_TIME",
    "CONTRACTOR": "CONTRACT", "CONTRACT": "CONTRACT",
    "TEMPORARY": "TEMPORARY", "INTERN": "INTERN", "INTERNSHIP": "INTERN",
    "FULL_TIME": "FULL_TIME", "PART_TIME": "PART_TIME",
}


class RipplingError(RuntimeError):
    """A Rippling board could not be read."""


def _strip_html(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def _parse_iso(value: Any) -> Optional[str]:
    return value.strip() if isinstance(value, str) and value.strip() else None


@register
class RipplingAdapter(BoardAdapter):
    provider_name = "rippling"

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
        return host == "ats.rippling.com" or host.endswith(".rippling.com")

    @staticmethod
    def _resolve_slug(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise RipplingError("empty rippling slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise RipplingError(f"not a usable rippling URL: {slug!r}")
            s = parsed.path.strip("/")
        if not s or "/" in s:
            raise RipplingError(f"rippling slug must be a single board name: {slug!r}")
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
        board = self._resolve_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"slug": board, "pages": 0, "items": 0, "empty_board": False,
                           "details_read": 0, "errors": []}

        rl.wait()
        status, raw_bytes, _ = _run_fetch(API_TEMPLATE.format(slug=board),
                                          transport, retry, limiter)
        self.last_board["pages"] += 1
        if status == 404:
            raise RipplingError(f"rippling board_not_found: no board {board!r}")
        if status != 200:
            raise RipplingError(f"rippling listing HTTP {status} for {board}")
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            raise RipplingError(f"rippling listing non-JSON for {board}")

        if isinstance(payload, dict):
            items = payload.get("items") or payload.get("jobs") or []
        elif isinstance(payload, list):
            items = payload
        else:
            items = []

        records: List[JobRecord] = []
        seen: set = set()
        for item in items:
            if not isinstance(item, dict):
                continue
            rec = self._parse_job(item, board)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._enrich_details(records, board, rl, transport, retry, limiter)
        return records

    def _parse_job(self, item: Dict[str, Any], board: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        ats_id = str(item.get("uuid") or item.get("id") or "").strip()
        title = item.get("name") or item.get("title")
        if not ats_id or not isinstance(title, str) or not title.strip():
            return None

        # department arrives as {id, label}; the label is what users see.
        dept = item.get("department")
        department = (dept.get("label") or dept.get("id")
                      if isinstance(dept, dict) else dept)
        if not isinstance(department, str) or not department.strip():
            department = None

        url = item.get("url") or item.get("hostedUrl")
        if not isinstance(url, str) or not url.strip():
            url = BOARD_TEMPLATE.format(slug=board, id=ats_id)

        # employmentType on the LISTING is a display string (commitment).
        commitment = item.get("employmentType")
        commitment = commitment.strip() if isinstance(commitment, str) and commitment.strip() else None

        # workLocation on the listing: a string or {label|displayName}.
        loc = item.get("workLocation")
        location = ""
        if isinstance(loc, str):
            location = loc.strip()
        elif isinstance(loc, dict):
            location = str(loc.get("label") or loc.get("displayName") or "").strip()

        gid = make_global_id(self.provider_name, board, ats_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url.strip(),
            title=title.strip(),
            company=board,
            ats_type=self.provider_name,
            location=location,
            department=department,
            commitment=commitment,
            is_remote=None,   # EXPLICIT-ONLY: Rippling exposes no remote flag
            posted_at=_parse_iso(item.get("createdAt") or item.get("created_at")),
            raw=json.dumps(item, ensure_ascii=False),  # the listing row as served
            fetched_at=ts,
        )

    def _enrich_details(self, records: List[JobRecord], board: str,
                        rl: MinGapRateLimiter, transport, retry, limiter) -> None:
        for rec in records:
            rl.wait()
            status, raw_bytes, _ = _run_fetch(
                DETAIL_TEMPLATE.format(slug=board, id=rec.ats_id), transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status != 200:
                continue  # best-effort: the listing row stands
            try:
                detail = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                continue
            self._apply_detail(rec, detail)

    def _apply_detail(self, rec: JobRecord, detail: Dict[str, Any]) -> None:
        """Hydrate from the /jobs/{id} detail payload (fill-only)."""
        # description: {company, role} HTML — the role is the job body, the
        # company is the about-us blurb; both are preserved (role first).
        desc = detail.get("description")
        if isinstance(desc, dict) and not rec.description:
            parts = []
            for key in ("role", "company"):
                v = desc.get(key)
                if isinstance(v, str) and _strip_html(v):
                    parts.append(_strip_html(v))
            if parts:
                rec.description = "\n\n".join(parts)
        elif isinstance(desc, str) and desc.strip() and not rec.description:
            rec.description = _strip_html(desc)

        # employmentType: {label enum, id display string}.
        emp = detail.get("employmentType")
        if isinstance(emp, dict):
            label = emp.get("label")
            if isinstance(label, str):
                mapped = _EMPLOYMENT_TYPE_MAP.get(label.strip().upper())
                if mapped and not rec.employment_type:
                    rec.employment_type = mapped
            disp = emp.get("id")
            if isinstance(disp, str) and disp.strip() and not rec.commitment:
                rec.commitment = disp.strip()

        created = detail.get("createdOn")
        if isinstance(created, str) and not rec.posted_at:
            rec.posted_at = _parse_iso(created)

        if not rec.location:
            locs = detail.get("workLocations")
            if isinstance(locs, list) and locs:
                first = locs[0]
                if isinstance(first, str):
                    rec.location = first.strip()
                elif isinstance(first, dict):
                    label = first.get("label") or first.get("displayName")
                    if isinstance(label, str):
                        rec.location = label.strip()

        # payRangeDetails [VERIFY shape against a live tenant].
        pay = detail.get("payRangeDetails")
        if isinstance(pay, dict):
            for src, dst in (("min", "salary_min"), ("max", "salary_max")):
                v = pay.get(src)
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    setattr(rec, dst, float(v))
            cur = pay.get("currency")
            if isinstance(cur, str) and cur.strip() and not rec.salary_currency:
                rec.salary_currency = cur.strip().upper()


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify).

    The honest identifying UA is always sent (merged under the Accept header).
    """
    import asyncio

    headers = {"User-Agent": USER_AGENT,
               "Accept": "application/json"}

    async def _go():
        return await fetch_with_retry(
            url, provider="rippling", transport=transport, retry=retry, limiter=limiter,
            headers=headers,
        )

    return asyncio.run(_go())