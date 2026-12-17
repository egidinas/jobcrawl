#!/usr/bin/env python3
"""
Workable board adapter (72 boards in the 5,936-board set).

Workable's public widget API (alpha ported in spirit from
kalil0321/ats-scrapers `workable.py`, MIT, Copyright (c) 2026 Kalil
Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

    GET https://apply.workable.com/api/v1/widget/accounts/{slug}?details=true

The `details=true` parameter expands the widget rows so descriptions come
with the listing (company name in `payload.name`, jobs in `payload.jobs`).
When the widget OMITS the body of a job, the published Markdown of the
posting is read as a fallback:

    GET https://apply.workable.com/{slug}/jobs/view/{shortcode}.md

and cut at the `## Apply` section (the alpha's `_MARKDOWN_APPLY` doctrine:
everything between `## Description` and `## Apply` is the body). Detail
fetches are BEST-EFFORT — the listing row survives a rate-limited or
unavailable detail page; a 410 marks the row `is_stale` (the posting is
gone), any other detail error is ignored (transient).

Employment: Workable's `type` (or `employment_type`) is a freeform string
mirroring the employment shape ("full-time", "contract", ...) — mapped to
the canonical enum by ordered substring patterns (first hit wins, the
alpha's table). `telecommuting`/`remote` (bool) are the ONLY explicit
remote signals -> EXPLICIT-ONLY `is_remote`.

The widget serves ACTIVE jobs only; there is no closure flag at listing
level (closure detection lives upstream in incremental_state).

Routing: `detect()` matches `*.workable.com` hosts (apply./careers./
employer-branded workable subdomains); provider-specified for the rest.

[VERIFY] markers flag the widget row keys (location shape, published
date key) for one live read each.

Live: `python3 adapters/live_runner.py --provider workable --slug <slug> --limit N --live`.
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

API_TEMPLATE = "https://apply.workable.com/api/v1/widget/accounts/{slug}"
MARKDOWN_TEMPLATE = "https://apply.workable.com/{slug}/jobs/view/{shortcode}.md"
DEFAULT_GAP_S = 3.0

# Ordered substring patterns (first hit wins — "part-time" before "time"-like
# fragments; the alpha's table, kept).
_EMPLOYMENT_PATTERNS: Tuple[Tuple[str, str], ...] = (
    ("intern", "INTERN"), ("internship", "INTERN"), ("trainee", "INTERN"),
    ("contract", "CONTRACT"), ("contractor", "CONTRACT"), ("freelance", "CONTRACT"),
    ("fixed-term", "CONTRACT"), ("fixed term", "CONTRACT"),
    ("temporary", "TEMPORARY"), ("casual", "TEMPORARY"), ("seasonal", "TEMPORARY"),
    ("part-time", "PART_TIME"), ("part time", "PART_TIME"), ("parttime", "PART_TIME"),
    ("full-time", "FULL_TIME"), ("full time", "FULL_TIME"), ("fulltime", "FULL_TIME"),
    ("permanent", "FULL_TIME"),
)

_MARKDOWN_DESCRIPTION = re.compile(r"^## Description[ \t]*$", re.MULTILINE)
_MARKDOWN_APPLY = re.compile(
    r"^## Apply[ \t]*\n\s*\[.*?\]\(https://apply\.workable\.com/", re.MULTILINE)


class WorkableError(RuntimeError):
    """A Workable board could not be read."""


def _employment_from(raw: Any) -> Optional[str]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    norm = raw.strip().lower()
    for needle, mapped in _EMPLOYMENT_PATTERNS:
        if needle in norm:
            return mapped
    return None


def _markdown_body(md_text: str) -> Optional[str]:
    """Cut the published Markdown between `## Description` and `## Apply`."""
    if not md_text:
        return None
    m = _MARKDOWN_DESCRIPTION.search(md_text)
    body = md_text[m.end():] if m else md_text
    cut = _MARKDOWN_APPLY.search(body)
    if cut:
        body = body[:cut.start()]
    body = body.strip()
    return body or None


@register
class WorkableAdapter(BoardAdapter):
    provider_name = "workable"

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
        return host == "workable.com" or host.endswith(".workable.com")

    @staticmethod
    def _resolve_slug(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise WorkableError("empty workable slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise WorkableError(f"not a usable workable URL: {slug!r}")
            s = parsed.path.strip("/")
        if not s or "/" in s:
            raise WorkableError(f"workable slug must be a single account name: {slug!r}")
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
        account = self._resolve_slug(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"slug": account, "pages": 0, "items": 0,
                           "empty_board": False, "details_read": 0, "closed": 0,
                           "errors": []}

        rl.wait()
        status, raw_bytes, _ = _run_fetch(
            f"{API_TEMPLATE.format(slug=account)}?details=true", transport, retry, limiter)
        self.last_board["pages"] += 1
        if status == 404:
            raise WorkableError(
                f"workable board_not_found: no widget account {account!r}")
        if status != 200:
            raise WorkableError(f"workable widget API HTTP {status} for {account}")
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            raise WorkableError(f"workable widget API non-JSON for {account}")
        if not isinstance(payload, dict) or not isinstance(payload.get("jobs"), list):
            raise WorkableError(
                f"workable widget API returned an unreadable payload for {account}")

        company = payload.get("name")
        company = company.strip() if isinstance(company, str) and company.strip() else account

        records: List[JobRecord] = []
        seen: set = set()
        for item in payload["jobs"]:
            if not isinstance(item, dict):
                continue
            rec = self._record(item, account, company)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records

        if include_details and records:
            self._hydrate_markdown(records, account, rl, transport, retry, limiter)
        return records

    def _record(self, item: Dict[str, Any], account: str, company: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        shortcode = str(item.get("shortcode") or item.get("id") or "").strip()
        title = item.get("title")
        if not shortcode or not isinstance(title, str) or not title.strip():
            return None

        # Location: a string ("Berlin, Germany") or a structured dict [VERIFY].
        loc = item.get("location")
        loc_text = ""
        country: Optional[str] = None
        if isinstance(loc, str):
            loc_text = loc.strip()
        elif isinstance(loc, dict):
            bits = [str(loc[k]).strip() for k in ("city", "state", "country")
                    if isinstance(loc.get(k), str) and str(loc[k]).strip()]
            loc_text = ", ".join(bits)
            cc = loc.get("country_code") or loc.get("countryCode")
            if isinstance(cc, str) and len(cc.strip()) == 2:
                country = cc.strip().upper()

        is_remote: Optional[bool] = None
        for key in ("telecommuting", "remote"):
            if isinstance(item.get(key), bool):
                is_remote = item[key]
                break

        commitment_raw = item.get("type") or item.get("employment_type")
        commitment = (commitment_raw.strip()
                      if isinstance(commitment_raw, str) and commitment_raw.strip() else None)

        published = item.get("published") or item.get("published_on")
        posted_at = published.strip() if isinstance(published, str) and published.strip() else None

        description = item.get("description")
        if not isinstance(description, str):
            description = ""

        url = item.get("url") or item.get("apply_url")
        if not isinstance(url, str) or not url.strip():
            url = f"https://apply.workable.com/{account}/j/{shortcode}/"

        gid = make_global_id(self.provider_name, account, shortcode)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=shortcode,
            url=url.strip(),
            title=title.strip(),
            company=company,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country,
            description=description,
            is_remote=is_remote,                # EXPLICIT-ONLY
            employment_type=_employment_from(commitment),
            commitment=commitment,
            department=item.get("department") if isinstance(item.get("department"), str) else None,
            posted_at=posted_at,
            apply_url=item.get("apply_url").strip()
            if isinstance(item.get("apply_url"), str) and item.get("apply_url").strip() else None,
            raw=json.dumps(item, ensure_ascii=False),  # the widget row as served
            fetched_at=ts,
        )

    def _hydrate_markdown(self, records: List[JobRecord], account: str,
                          rl: MinGapRateLimiter, transport, retry, limiter) -> None:
        """Best-effort `.md` fallback for rows whose widget body is empty."""
        for rec in records:
            if rec.description and rec.description.strip():
                continue
            shortcode = rec.ats_id
            rl.wait()
            status, raw_bytes, _ = _run_fetch(
                MARKDOWN_TEMPLATE.format(slug=account, shortcode=shortcode),
                transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status == 410:
                rec.is_stale = True  # posting gone: row kept, closure recorded
                self.last_board["closed"] += 1
                continue
            if status != 200:
                continue  # best-effort: the listing row stands
            body = _markdown_body(raw_bytes.decode("utf-8", errors="replace"))
            if body:
                rec.description = body


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="workable", transport=transport, retry=retry, limiter=limiter,
            headers={"Accept": "application/json"},
        )

    return asyncio.run(_go())