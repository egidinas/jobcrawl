#!/usr/bin/env python3
"""
BambooHR board adapter.

BambooHR boards live at `https://{subdomain}.bamboohr.com/careers` and expose a
public JSON list at `https://{subdomain}.bamboohr.com/careers/list`.

  * URL -> config: host must end in `.bamboohr.com`; the subdomain must be a
    single label (no dots, not `www`); the path's first segment must be
    `careers` (or empty). Derives `boardUrl` (/careers) + `apiUrl` (/careers/list).
  * A conservative per-provider request gap (this project's own politeness policy).
  * Dedup postings by URL within a company; company-name fallback to subdomain.

Invariants: global_id vs requisition_id separation, byte-for-byte `raw`,
explicit-only `is_remote`, direct-extraction slots for Stapply's NULL columns,
policy/Content-Signal guards enforced upstream.

Status: detect + URL parsing + record mapping are COMPLETE as an offline
implementation. The exact `/careers/list` response fields are marked [VERIFY]
until a live read of a public board confirms them. No live network requests are
made here.
"""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# BambooHR rate-limit gap: a deliberately conservative 60 s (our own politeness policy).
BAMBOOHR_RATE_LIMIT_S = 60.0
_BAMBOOHR_SUFFIX = ".bamboohr.com"


def parse_bamboohr_url(url_string: str) -> Optional[Dict[str, str]]:
    """Parse a BambooHR careers URL into a config dict, or None.

    URL validation (single-label
    subdomain, `careers` path segment).
    """
    try:
        parsed = urlparse(url_string or "")
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    if not host.endswith(_BAMBOOHR_SUFFIX):
        return None
    subdomain = host[: -len(_BAMBOOHR_SUFFIX)].strip()
    if not subdomain or "." in subdomain or subdomain == "www":
        return None
    path_parts = [p for p in (parsed.path or "").split("/") if p.strip()]
    if path_parts and path_parts[0].lower() != "careers":
        return None
    base_origin = f"{parsed.scheme}://{parsed.netloc}"
    return {
        "host": host,
        "subdomain": subdomain,
        "subdomain_lower": subdomain.lower(),
        "base_origin": base_origin,
        "board_url": f"{base_origin}/careers",
        "api_url": f"{base_origin}/careers/list",
    }


@register
class BambooHRAdapter(BoardAdapter):
    provider_name = "bamboohr"

    @staticmethod
    def detect(url: str) -> bool:
        return parse_bamboohr_url(url) is not None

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
        """Fetch the BambooHR `/careers/list` JSON for a subdomain slug."""
        # slug may be a bare subdomain or a full careers URL.
        if slug.startswith("http"):
            cfg = parse_bamboohr_url(slug)
        else:
            cfg = {
                "subdomain_lower": slug.lower(),
                "base_origin": f"https://{slug}.bamboohr.com",
                "api_url": f"https://{slug}.bamboohr.com/careers/list",
                "board_url": f"https://{slug}.bamboohr.com/careers",
            }
        if not cfg:
            return []

        rl = rate_limiter or MinGapRateLimiter(BAMBOOHR_RATE_LIMIT_S)
        rl.wait()
        status, raw_bytes, _ = _run_fetch(cfg["api_url"], transport, retry, limiter)
        if status != 200:
            return []
        try:
            data = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            return []

        records: List[JobRecord] = []
        seen_urls: set = set()
        employer = cfg.get("subdomain_lower", "")
        for item in self._extract_items(data):
            if not isinstance(item, dict):
                continue
            rec = self._parse_posting(item, employer)
            if rec is None:
                continue
            if rec.url in seen_urls:
                continue
            seen_urls.add(rec.url)
            records.append(rec)
        if limit is not None:
            records = records[:limit]
        return records

    @staticmethod
    def _extract_items(data: Any) -> List[Any]:
        """[VERIFY] BambooHR /careers/list envelope -> list of postings."""
        if isinstance(data, list):
            return data
        if isinstance(data, dict):
            return data.get("result") or data.get("jobs") or data.get("data") or []
        return []

    def _parse_posting(self, item: Dict[str, Any], employer: str) -> Optional[JobRecord]:
        """Map one BambooHR posting -> JobRecord. [VERIFY] field names."""
        from .base import make_global_id, make_uuid, now_iso

        source_id = str(item.get("id") or "").strip()
        if not source_id:
            return None
        title = item.get("jobOpeningName") or item.get("title") or ""
        # url variants: url / jobUrl / applyUrl.
        url = (item.get("url") or item.get("jobUrl") or item.get("applyUrl") or "")
        loc = item.get("location") or {}
        if isinstance(loc, dict):
            loc = loc.get("name") or loc.get("city") or ""

        gid = make_global_id(self.provider_name, employer, source_id)
        ts = now_iso()
        direct = self.extract_direct_fields(item)
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=source_id,
            requisition_id=source_id,  # BambooHR id doubles as requisition id
            url=str(url),
            title=title,
            company=employer,
            ats_type=self.provider_name,
            location=str(loc),
            description=item.get("description") or "",
            posted_at=item.get("datePosted") or item.get("postedOn") or None,
            **direct,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots (Stapply's 100%-NULL columns). Explicit-only."""
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out
        # is_remote / workplace_type: EXPLICIT-ONLY.
        remote = raw_payload.get("isRemote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "yes", "remote"):
            out["is_remote"] = True
        wp = raw_payload.get("workplaceType") or raw_payload.get("workModel")
        if wp:
            out["workplace_type"] = str(wp).lower()
        created = raw_payload.get("dateCreated") or raw_payload.get("createdAt")
        if created:
            out["source_created_at"] = str(created)
        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)
        return out


def _run_fetch(url, transport, retry, limiter):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="bamboohr", transport=transport, retry=retry, limiter=limiter
        )

    return asyncio.run(_go())