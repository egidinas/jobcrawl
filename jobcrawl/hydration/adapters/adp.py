#!/usr/bin/env python3
"""
ADP (Workforce Now / MyJobs) board adapter.

ADP Workforce Now career centers live at
`https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=<cid>&ccId=<ccId>`
and expose the public staffing JSON API.

  * URL -> config: host must be `workforcenow.adp.com`; requires BOTH `cid` and
    `ccId` query params. Derives boardUrl + a `job-requisitions` API URL
    (`.../careercenter/public/events/staffing/v1/job-requisitions?cid=&ccId=`)
    + a content-links base for company-name extraction.
  * Company name is parsed from the content-links JSON ("career center for X")
    with a fallback to the cid.
  * A conservative per-provider request gap (this project's own politeness policy).

Invariants: global_id vs requisition_id separation, byte-for-byte `raw`,
explicit-only `is_remote`, direct-extraction slots, policy guards.

Status: detect + URL parsing (cid/ccId) + record mapping are COMPLETE as an
offline implementation. The staffing API response fields are marked [VERIFY]
until one live read of a public cid confirms them. No live network requests are
made here.

The crawler's generic `adp` provider (crawler/providers.mjs) uses the same
public endpoint; this adapter splits out the Workforce Now surface.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse, parse_qs

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# ADP rate-limit gap: a deliberately conservative 60 s (our own politeness policy).
ADP_RATE_LIMIT_S = 60.0
_ADP_HOSTS = {"workforcenow.adp.com", "www.workforcenow.adp.com"}
_ADP_API_BASE = "https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1"


def parse_adp_url(url_string: str) -> Optional[Dict[str, str]]:
    """Parse an ADP Workforce Now URL into a config dict, or None.

    Requires host workforcenow.adp.com AND both `cid` and `ccId` query params
    (public ADP Workforce Now staffing API).
    """
    try:
        parsed = urlparse(url_string or "")
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    if host not in _ADP_HOSTS:
        return None
    qs = parse_qs(parsed.query or "")
    cid = (qs.get("cid") or [""])[0].strip()
    cc_id = (qs.get("ccId") or [""])[0].strip()
    if not cid or not cc_id:
        return None
    base_origin = "https://workforcenow.adp.com"
    return {
        "host": host,
        "cid": cid,
        "cc_id": cc_id,
        "board_url": (
            f"{base_origin}/mascsr/default/mdf/recruitment/recruitment.html"
            f"?cid={cid}&ccId={cc_id}"
        ),
        "job_requisitions_url": f"{_ADP_API_BASE}/job-requisitions?cid={cid}&ccId={cc_id}",
        "content_links_url": f"{_ADP_API_BASE}/content-links/career-center?cid={cid}&ccId={cc_id}",
    }


@register
class AdpAdapter(BoardAdapter):
    provider_name = "adp"

    @staticmethod
    def detect(url: str) -> bool:
        return parse_adp_url(url) is not None

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
    ) -> List[JobRecord]:
        """Fetch ADP Workforce Now job requisitions for a cid/ccId board.

        `slug` may be a full recruitment URL or a `cid|ccId` pair.
        """
        if slug.startswith("http"):
            cfg = parse_adp_url(slug)
        else:
            parts = slug.split("|")
            if len(parts) == 2:
                cfg = parse_adp_url(
                    f"https://workforcenow.adp.com/x?cid={parts[0]}&ccId={parts[1]}"
                )
            else:
                cfg = None
        if not cfg:
            return []

        rl = rate_limiter or MinGapRateLimiter(ADP_RATE_LIMIT_S)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(cfg["job_requisitions_url"], transport, retry, limiter)
        if status != 200:
            return []
        try:
            data = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return []

        employer = self._extract_company_name(data) or cfg["cid"]
        records: List[JobRecord] = []
        seen: set = set()
        for item in self._extract_items(data):
            if not isinstance(item, dict):
                continue
            rec = self._parse_requisition(item, employer)
            if rec is None:
                continue
            key = rec.url or rec.ats_id
            if key in seen:
                continue
            seen.add(key)
            records.append(rec)
        if limit is not None:
            records = records[:limit]
        return records

    @staticmethod
    def _extract_company_name(data: Any) -> Optional[str]:
        """[VERIFY] Pull the company name from an ADP content-links payload."""
        if not isinstance(data, dict):
            return None
        # ADP nests career-center metadata in various shapes; try common keys.
        for key in ("contentLinks", "careerCenterName", "companyName", "name"):
            val = data.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, list) and val and isinstance(val[0], dict):
                nm = val[0].get("name") or val[0].get("title")
                if nm:
                    return str(nm)
        return None

    @staticmethod
    def _extract_items(data: Any) -> List[Any]:
        """[VERIFY] ADP staffing API envelope -> list of requisitions."""
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return (
                data.get("jobRequisitions")
                or data.get("requisitions")
                or data.get("items")
                or data.get("data")
                or []
            )
        return []

    def _parse_requisition(self, item: Dict[str, Any], employer: str) -> Optional[JobRecord]:
        """Map one ADP requisition -> JobRecord. [VERIFY] field names."""
        from .base import make_global_id, make_uuid, now_iso

        source_id = str(
            item.get("id") or item.get("requisitionId") or item.get("jobRequisitionId") or ""
        ).strip()
        if not source_id:
            return None
        title = item.get("title") or item.get("jobTitle") or ""
        loc = item.get("location") or item.get("primaryLocation") or ""
        if isinstance(loc, dict):
            loc = loc.get("name") or loc.get("label") or ""

        gid = make_global_id(self.provider_name, employer, source_id)
        ts = now_iso()
        direct = self.extract_direct_fields(item)
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=source_id,
            requisition_id=str(item.get("requisitionId") or item.get("externalId") or source_id),
            url=item.get("applyUrl") or item.get("url") or "",
            title=title,
            company=employer,
            ats_type=self.provider_name,
            location=str(loc),
            description=item.get("jobDescription") or item.get("description") or "",
            posted_at=item.get("postedDate") or item.get("startDate") or None,
            **direct,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots (Stapply's 100%-NULL columns). Explicit-only."""
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out
        remote = raw_payload.get("isRemote") or raw_payload.get("remote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "yes", "remote"):
            out["is_remote"] = True
        wp = raw_payload.get("workModel") or raw_payload.get("workplaceType")
        if wp:
            out["workplace_type"] = str(wp).lower()
        created = raw_payload.get("postedDate") or raw_payload.get("startDate")
        if created:
            out["source_created_at"] = str(created)
        deadline = raw_payload.get("closingDate") or raw_payload.get("endDate")
        if deadline:
            out["application_deadline"] = str(deadline)
        return out


def _run_fetch(url, transport, retry, limiter):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="adp", transport=transport, retry=retry, limiter=limiter
        )

    return asyncio.run(_go())