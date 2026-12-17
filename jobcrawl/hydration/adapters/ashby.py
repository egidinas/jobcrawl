#!/usr/bin/env python3
"""
Ashby board adapter — highest-ROI Wave-2 provider (469 boards in the
5,936-board set).

Ashby exposes a public JSON board (alpha ported in spirit from
kalil0321/ats-scrapers `ashby.py`, MIT, Copyright (c) 2026 Kalil Bouzigues
— re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true

ONE request returns every posting with rich fields: `descriptionPlain` /
`descriptionHtml`, `department`/`team`, `secondaryLocations`,
`workplaceType` (Remote/Hybrid/On-Site), `employmentType`, `publishedDate`,
`applyUrl`/`jobUrl` and a rich compensation block
(`compensation.list.{min,max,currency,interval}` or `compensationTiers`).

THREE SURFACES, SWITCHED SEPARATELY (the alpha's key lesson):
  * the API above;
  * the hosted pages `https://jobs.ashbyhq.com/{slug}`;
  * the embed view (`?embed=js`), which answers whenever the board exists
    and carries the same listing in its `window.__appData` object.
So: read the API; when the API answers 404, fall back to the embed view.
A board that is GONE answers 404 on both -> AshbyError (board_not_found).
An EMPTY postings list is a board without openings (ok, `empty_board`).
An unreadable listing is an ERROR — a changed page must never look like
an empty board (the alpha's doctrine, kept).

`isListed: false` (detail read) marks the row `is_stale` (reachable by its
link, off the board). The listing itself serves listed postings only.

Routing: `detect()` matches `jobs.ashbyhq.com` board URLs; employer-branded
Ashby boards (embed on the employer's own site) are provider-specified
(`--provider ashby --slug <slug>`).

[VERIFY] markers flag the embed-view `__appData` nesting and the
compensation-block shape for one live read each.

Live: `python3 adapters/live_runner.py --provider ashby --slug <slug> --limit N --live`.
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

API_TEMPLATE = "https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true"
BOARD_TEMPLATE = "https://jobs.ashbyhq.com/{slug}"
EMBED_QUERY = "?embed=js"
APP_DATA_MARKER = "window.__appData"
DEFAULT_GAP_S = 3.0

_EMPLOYMENT_MAP = {
    "full_time": "FULL_TIME", "fulltime": "FULL_TIME", "full": "FULL_TIME",
    "regular": "FULL_TIME", "permanent": "FULL_TIME",
    "part_time": "PART_TIME", "parttime": "PART_TIME",
    "contract": "CONTRACT", "contractor": "CONTRACT", "fixed_term": "CONTRACT",
    "intern": "INTERN", "internship": "INTERN",
    "temporary": "TEMPORARY", "temp": "TEMPORARY", "seasonal": "TEMPORARY",
}

_PERIOD_MAP = {
    "YEAR": "YEAR", "YEARLY": "YEAR", "ANNUAL": "YEAR", "ANNUALLY": "YEAR",
    "MONTH": "MONTH", "MONTHLY": "MONTH", "WEEK": "WEEK", "WEEKLY": "WEEK",
    "DAY": "DAY", "DAILY": "DAY", "HOUR": "HOUR", "HOURLY": "HOUR",
}

# Explicit consumed keys for unmapped-field rescue / provenance accounting.
# Mapped to canonical fields: id/title/location/description/urls/dates/workplace/
# employment/department/team/isListed/compensation. Genuine vendor metadata
# (shouldDisplayCompensationOnJobPostings, address, isRemote, publishedAt when
# not mapped, etc.) intentionally left unmapped.
CONSUMED_KEYS = {
    "id", "jobId", "title", "jobTitle", "name",
    "location", "secondaryLocations",
    "descriptionPlain", "descriptionHtml",
    "jobUrl", "applyUrl",
    "publishedDate", "publishedAt",
    "workplaceType", "employmentType",
    "department", "team",
    "isListed",
    "compensation",
}


class AshbyError(RuntimeError):
    """An Ashby board could not be read."""


def _workplace_from(value: Any) -> Tuple[Optional[bool], Optional[str]]:
    """(is_remote, workplace_type) — EXPLICIT-ONLY from `workplaceType`."""
    if not isinstance(value, str) or not value.strip():
        return None, None
    norm = value.strip().lower().replace("-", "").replace("_", "").replace(" ", "")
    if "remote" in norm:
        return True, "remote"
    if "onsite" in norm or "on-site" in value.lower():
        return False, "onsite"
    if "hybrid" in norm:
        return None, "hybrid"
    return None, None


def _employment_from(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    norm = value.strip().lower().replace("-", "_").replace(" ", "_")
    return _EMPLOYMENT_MAP.get(norm)


def _compensation(item: Dict[str, Any]) -> Dict[str, Any]:
    """(salary_min/max/currency/period) from the rich comp block [VERIFY shape]."""
    out: Dict[str, Any] = {}
    comp = item.get("compensation")
    if not isinstance(comp, dict):
        return out
    block = comp.get("list") if isinstance(comp.get("list"), dict) else comp
    for src, dst in (("min", "salary_min"), ("minAnnual", "salary_min"),
                     ("max", "salary_max"), ("maxAnnual", "salary_max")):
        v = block.get(src)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out[dst] = float(v)
    cur = block.get("currency")
    if isinstance(cur, str) and cur.strip():
        out["salary_currency"] = cur.strip().upper()
    interval = block.get("interval")
    if isinstance(interval, str):
        period = _PERIOD_MAP.get(interval.strip().upper())
        if period:
            out["salary_period"] = period
    return out


def _find_postings(obj: Any) -> Optional[List[Any]]:
    """Lenient hunt for the postings list inside a `__appData` object [VERIFY]."""
    if isinstance(obj, dict):
        for key in ("jobPostings", "job_postings", "jobs", "postings"):
            v = obj.get(key)
            if isinstance(v, list) and v and all(isinstance(x, dict) for x in v):
                return v
        for v in obj.values():
            found = _find_postings(v)
            if found:
                return found
    elif isinstance(obj, list):
        for v in obj:
            found = _find_postings(v)
            if found:
                return found
    return None


def _app_data_postings(text: str) -> Optional[List[Any]]:
    m = re.search(re.escape(APP_DATA_MARKER) + r"\s*=\s*", text)
    if not m:
        return None
    decoder = json.JSONDecoder()
    try:
        obj, _end = decoder.raw_decode(text[m.end():].lstrip())
    except ValueError:
        return None
    return _find_postings(obj)


@register
class AshbyAdapter(BoardAdapter):
    provider_name = "ashby"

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
        return host == "jobs.ashbyhq.com"

    @staticmethod
    def _resolve_slug(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise AshbyError("empty ashby slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise AshbyError(f"not a usable ashby URL: {slug!r}")
            s = parsed.path.strip("/")
        if not s or "/" in s:
            raise AshbyError(f"ashby slug must be a single board name: {slug!r}")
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
        include_details: bool = True,  # no-op: the listing already carries full text
    ) -> List[JobRecord]:
        board_slug = self._resolve_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"slug": board_slug, "pages": 0, "source": "api",
                           "items": 0, "empty_board": False, "errors": []}

        # --- 1. the API -------------------------------------------------------
        rl.wait()
        status, raw_bytes, _ = _run_fetch(API_TEMPLATE.format(slug=board_slug),
                                          transport, retry, limiter)
        self.last_board["pages"] += 1
        postings: Optional[List[Any]] = None
        if status == 200:
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                raise AshbyError(f"ashby API answered 200 with non-JSON for {board_slug}")
            if isinstance(data, dict):
                for key in ("jobPostings", "jobs", "postings"):
                    v = data.get(key)
                    if isinstance(v, list):
                        postings = v
                        break
            elif isinstance(data, list):
                postings = data
            if not isinstance(postings, list):
                # An unreadable answer must NOT look like an empty board.
                raise AshbyError(
                    f"ashby API answered 200 with an unreadable listing for {board_slug}")
        elif status == 404:
            # --- 2. embed-view fallback (answers whenever the board exists) ----
            rl.wait()
            status2, raw2, _ = _run_fetch(BOARD_TEMPLATE.format(slug=board_slug) + EMBED_QUERY,
                                          transport, retry, limiter)
            self.last_board["pages"] += 1
            if status2 == 404:
                raise AshbyError(
                    f"ashby board_not_found: API and embed view both 404 for {board_slug!r}")
            postings = _app_data_postings(raw2.decode("utf-8", errors="replace"))
            if postings is None:
                raise AshbyError(
                    f"ashby embed view answered (HTTP {status2}) but carries no "
                    f"readable listing for {board_slug!r}")
            self.last_board["source"] = "embed"
        else:
            raise AshbyError(f"ashby API HTTP {status} for {board_slug}")

        # Validate every entry (the alpha's doctrine: a listing whose rows are
        # not dicts with id+title is unreadable, never "empty").
        for posting in postings:
            if not isinstance(posting, dict):
                raise AshbyError(
                    f"ashby ({board_slug}) has an unreadable listing (non-dict row)")
            pid = posting.get("id") or posting.get("jobId")
            ttl = posting.get("title") or posting.get("jobTitle") or posting.get("name")
            if not (pid and ttl):
                raise AshbyError(
                    f"ashby ({board_slug}) has an unreadable listing (a row without id/title)")

        if not postings:
            self.last_board["empty_board"] = True
            return []

        records: List[JobRecord] = []
        for posting in postings:
            rec = self._record(posting, board_slug)
            if rec is None:
                continue
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        return records

    def _record(self, item: Dict[str, Any], board_slug: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = str(item.get("id") or item.get("jobId") or "").strip()
        title = item.get("title") or item.get("jobTitle") or item.get("name")
        if not isinstance(title, str) or not title.strip():
            return None
        title = title.strip()

        # Multi-location: primary `location` string + `secondaryLocations`.
        places: List[str] = []
        primary = item.get("location")
        if isinstance(primary, str) and primary.strip():
            places.append(primary.strip())
        for sec in item.get("secondaryLocations") or []:
            if isinstance(sec, dict):
                lbl = sec.get("location")
                if isinstance(lbl, str) and lbl.strip() and lbl.strip() not in places:
                    places.append(lbl.strip())

        is_remote, workplace = _workplace_from(item.get("workplaceType"))
        description = item.get("descriptionPlain") or item.get("descriptionHtml") or ""
        if not isinstance(description, str):
            description = ""

        url = item.get("jobUrl") or item.get("applyUrl")
        if not isinstance(url, str) or not url.strip():
            url = BOARD_TEMPLATE.format(board_slug)
        apply_url = item.get("applyUrl")
        if isinstance(apply_url, str) and apply_url.strip() and apply_url != url:
            apply_url = apply_url.strip()
        else:
            apply_url = None

        published = item.get("publishedDate") or item.get("publishedAt")
        posted_at = published.strip() if isinstance(published, str) and published.strip() else None

        comp = _compensation(item)
        gid = make_global_id(self.provider_name, board_slug, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url.strip() if isinstance(url, str) else url,
            title=title,
            company=board_slug,
            ats_type=self.provider_name,
            location=places[0] if places else "",
            locations=" | ".join(places) if len(places) > 1 else None,
            description=description,
            is_remote=is_remote,                # EXPLICIT-ONLY
            workplace_type=workplace,
            employment_type=_employment_from(item.get("employmentType")),
            department=item.get("department") if isinstance(item.get("department"), str) else None,
            team=item.get("team") if isinstance(item.get("team"), str) else None,
            posted_at=posted_at,
            apply_url=apply_url,
            is_stale=item.get("isListed") is False,  # off the board, link still live
            salary_min=comp.get("salary_min"),
            salary_max=comp.get("salary_max"),
            salary_currency=comp.get("salary_currency"),
            salary_period=comp.get("salary_period"),
            raw=json.dumps(item, ensure_ascii=False),  # the API row as served
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="ashby", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())