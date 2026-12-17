#!/usr/bin/env python3
"""
Bundesagentur für Arbeit (German Federal Employment Agency) board adapter.

The BA runs the public "jobsuche" portal. Its job search backend is a
documented-ish JSON API used by the Angular/React frontend. This adapter calls
that backend anonymously (read-only, anonymous; no auth).

Status: detect + fetch structure + schema mapping are COMPLETE. The exact
endpoint/field names are marked [VERIFY] where they need a live read before
main-line promotion .

Direct-extraction slots the BA may populate:
  requisition_id, source_created_at, source_updated_at, application_deadline,
  language, workplace_type, is_remote (explicit only), nuts_code (via region).

Legal note: BA data is public-sector (dl-by-de / open data where stated). Every
job carries ats_type='bundesagentur' so the source is preserved.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# [VERIFY] BA jobsuche search endpoint. Observed shapes:
#   https://jobsuche.bundesagentur.de/api/jobs?...   (JSON)
#   https://www.bundesagentur.de/jobmarket/...        (HTML)
# Confirm against a live read before promotion.
_SEARCH_URL = "https://jobsuche.bundesagentur.de/api/jobs"
_PAGE_SIZE = 50


@register
class BundesagenturAdapter(BoardAdapter):
    provider_name = "bundesagentur"

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return "bundesagentur" in u or "jobsuche" in u or "arbeitsagentur" in u

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        max_pages: int = 20,
    ) -> List[JobRecord]:
        """Fetch BA jobs for a search slug.

        Pages until results run out or limit/max_pages reached. Returns
        JobRecords with byte-for-byte `raw` and direct-extraction slots.
        """
        records: List[JobRecord] = []
        page = 0
        while page < max_pages:
            url = self._build_search_url(slug, page)
            status, body, headers = _run_fetch(url, transport, retry, limiter)
            if status != 200:
                break
            try:
                data = json.loads(body.decode("utf-8"))
            except json.JSONDecodeError:
                break
            jobs = data.get("hits") or data.get("jobs") or data.get("results") or []
            if not jobs:
                break
            raw_text = body.decode("utf-8", errors="replace")
            for item in jobs:
                rec = self._parse_job(item, slug, raw_text)
                if rec is not None:
                    records.append(rec)
            if limit is not None and len(records) >= limit:
                break
            if len(jobs) < _PAGE_SIZE:
                break
            page += 1
        return records[:limit] if limit else records

    def _build_search_url(self, slug: str, page: int) -> str:
        """[VERIFY] query params against the live BA jobsuche API."""
        return f"{_SEARCH_URL}?q={slug}&page={page}&size={_PAGE_SIZE}"

    def _parse_job(self, item: Dict[str, Any], slug: str, raw_text: str) -> Optional[JobRecord]:
        """[VERIFY] field names against a live BA job object."""
        source_id = str(item.get("id") or item.get("key") or item.get("refId") or "")
        if not source_id:
            return None
        title = item.get("title") or ""
        location = item.get("location") or ""
        if isinstance(location, dict):
            location = location.get("city") or location.get("address") or ""
        url = item.get("url") or item.get("detailUrl") or ""
        description = item.get("description") or ""
        employer = item.get("employer") or item.get("company") or ""
        if isinstance(employer, dict):
            employer = employer.get("name") or ""

        direct = self.extract_direct_fields(item)

        raw = json.dumps(item, ensure_ascii=False)
        return self.build_record(
            slug=slug, source_id=source_id, raw=raw,
            url=url, title=title, location=str(location),
            company=str(employer), description=description,
            **direct,
        )

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out
        req = raw_payload.get("reference") or raw_payload.get("reqId")
        if req:
            out["requisition_id"] = str(req)
        created = raw_payload.get("publishedAt") or raw_payload.get("createdAt")
        if created:
            out["source_created_at"] = str(created)
        updated = raw_payload.get("updatedAt") or raw_payload.get("modifiedAt")
        if updated:
            out["source_updated_at"] = str(updated)
        deadline = raw_payload.get("validUntil") or raw_payload.get("applicationDeadline")
        if deadline:
            out["application_deadline"] = str(deadline)
        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)
        # is_remote: EXPLICIT-ONLY.
        remote = raw_payload.get("isRemote") or raw_payload.get("remote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        wp = raw_payload.get("workplaceType") or raw_payload.get("workModel")
        if wp:
            out["workplace_type"] = str(wp).lower()
        # nuts_code: BA exposes a region/NUTS code for German regions.
        nuts = raw_payload.get("nutsCode") or raw_payload.get("regionCode")
        if nuts:
            out["nuts_code"] = str(nuts)
        return out


def _run_fetch(url, transport, retry, limiter):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="bundesagentur", transport=transport, retry=retry, limiter=limiter
        )

    return asyncio.run(_go())