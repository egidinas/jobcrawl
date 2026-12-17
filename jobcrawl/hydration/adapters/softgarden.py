#!/usr/bin/env python3
"""
Softgarden board adapter.

Supports legacy list/jobs/openings feeds and JSON-LD DataFeed (dataFeedElement/item wrappers).
Direct-extraction slots may populate: requisition_id, source_created_at, source_updated_at,
application_deadline, language, workplace_type, is_remote (explicit only).
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .board_config import BoardConfig

_FEED_URL_TEMPLATE = "https://{slug}.career.softgarden.de/jobs.json"

CONSUMED_KEYS = {
    # legacy/flat keys
    "id", "key", "uuid", "name", "title", "location", "url", "absolute_url",
    "description", "requisition_id", "date_created", "created_at", "date_updated",
    "updated_at", "application_deadline", "language", "is_remote", "workplace_type",
    # schema.org/DataFeed keys
    "@type", "@id", "@context", "identifier", "datePosted", "validThrough",
    "employmentType", "jobLocation", "hiringOrganization", "directApply",
    "industry", "qualifications", "responsibilities", "dateModified", "item",
    "meta", "dataFeedElement", "itemListElement", "items", "openings", "jobs",
    "numberOfItems",
}


def _normalize_iso_date_or_datetime(value: Any) -> Optional[str]:
    if value is None:
        return None
    if not isinstance(value, str):
        value = str(value)
    s = value.strip()
    if not s:
        return None
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        try:
            datetime.strptime(s, "%Y-%m-%d")
            return s
        except Exception:
            pass
    try:
        ss = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(ss)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        return dt.isoformat().replace("+00:00", "Z")
    except Exception:
        return s


def _normalize_posted_at(value: Any) -> Optional[str]:
    v = _normalize_iso_date_or_datetime(value)
    if not v:
        return None
    if "T" in v:
        try:
            dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
            return dt.astimezone(timezone.utc).date().isoformat()
        except Exception:
            return v
    return v


def _stringify_location(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        if "city" in value and not isinstance(value.get("address"), dict):
            city = value.get("city")
            return str(city).strip() if city else ""
        addr = value.get("address")
        if isinstance(addr, dict):
            parts = []
            for k in ("streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"):
                vv = addr.get(k)
                if isinstance(vv, str) and vv.strip():
                    parts.append(vv.strip())
                elif isinstance(vv, dict):
                    name = vv.get("name")
                    if isinstance(name, str) and name.strip():
                        parts.append(name.strip())
            seen = set()
            out = []
            for p in parts:
                if p.lower() in seen:
                    continue
                seen.add(p.lower())
                out.append(p)
            return ", ".join(out)
        for k in ("name", "city", "addressLocality"):
            vv = value.get(k)
            if isinstance(vv, str) and vv.strip():
                return vv.strip()
        return ""
    if isinstance(value, list):
        parts = [_stringify_location(v) for v in value]
        parts = [p for p in parts if p]
        return " | ".join(parts)
    return str(value).strip()


def _first_str(*values: Any) -> str:
    for v in values:
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def _id_like_to_str(value: Any) -> str:
    """Return stable ID string for int/str IDs; reject bool/empty/non-id objects."""
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return str(value)
    if isinstance(value, str):
        s = value.strip()
        return s
    return ""


def _source_id_from_item(item: Dict[str, Any]) -> str:
    ident = item.get("identifier")
    if isinstance(ident, dict):
        # Prefer explicit value/id over human-readable name.
        for k in ("value", "id", "@id"):
            sid = _id_like_to_str(ident.get(k))
            if sid:
                return sid
        sid = _id_like_to_str(ident.get("name"))
        if sid:
            return sid
    elif isinstance(ident, (str, int, float)) and not isinstance(ident, bool):
        sid = _id_like_to_str(ident)
        if sid:
            return sid
    for k in ("id", "key", "uuid", "@id"):
        sid = _id_like_to_str(item.get(k))
        if sid:
            return sid
    return ""


def _unwrap_item(entry: Any) -> Any:
    if not isinstance(entry, dict):
        return entry
    item = entry.get("item")
    if isinstance(item, dict):
        if entry.get("dateModified") and not item.get("dateModified"):
            merged = dict(item)
            merged["dateModified"] = entry.get("dateModified")
            return merged
        return item
    return entry


@register
class SoftgardenAdapter(BoardAdapter):
    provider_name = "softgarden"

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return ".career.softgarden.de" in u or ".career.softgarden.com" in u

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
        include_details: bool = True,
    ) -> List[JobRecord]:
        feed_url = _FEED_URL_TEMPLATE.format(slug=slug)
        if rate_limiter is not None:
            rate_limiter.wait()
        status, body, _headers = _run_fetch(feed_url, transport, retry, limiter)
        if status != 200:
            return []
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            return []
        return self._parse_feed(data, slug, board_config=board_config, limit=limit)

    def _parse_feed(self, data: Any, slug: str, *, board_config: Optional[BoardConfig] = None,
                    limit: Optional[int] = None) -> List[JobRecord]:
        """Parse Softgarden feed (legacy list/jobs/openings and JSON-LD DataFeed)."""
        records: List[JobRecord] = []
        if isinstance(data, list):
            items = data
        elif isinstance(data, dict):
            items = None
            for key in ("jobs", "openings", "dataFeedElement", "itemListElement", "items"):
                val = data.get(key)
                if isinstance(val, list):
                    items = val
                    break
            if items is None:
                return []
        else:
            return []

        for entry in items:
            if not isinstance(entry, dict):
                # legacy lists may contain non-dict garbage; skip fail-closed
                continue
            item = _unwrap_item(entry)
            if not isinstance(item, dict):
                continue
            rec = self._parse_job(item, slug, board_config=board_config)
            if rec is None:
                continue
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        return records

    def _parse_job(self, item: Dict[str, Any], slug: str, *, board_config: Optional[BoardConfig] = None) -> Optional[JobRecord]:
        source_id = _source_id_from_item(item)
        if not source_id:
            return None

        title = _first_str(item.get("title"), item.get("name"))
        location = _stringify_location(item.get("jobLocation") if "jobLocation" in item else item.get("location"))
        url = _first_str(item.get("url"), item.get("absolute_url"), item.get("@id"))
        description = item.get("description") if isinstance(item.get("description"), str) else ""
        company = None
        if board_config and getattr(board_config, "name", None):
            company = str(board_config.name).strip() or None
        if not company:
            org = item.get("hiringOrganization")
            if isinstance(org, dict):
                company = _first_str(org.get("name")) or None
            elif isinstance(org, str):
                company = org.strip() or None

        direct = self.extract_direct_fields(item)
        posted_at = direct.pop("posted_at", None)
        if not posted_at:
            posted_at = _normalize_posted_at(item.get("datePosted"))

        raw = json.dumps(item, ensure_ascii=False)
        return self.build_record(
            slug=slug,
            source_id=source_id,
            raw=raw,
            url=url,
            title=title,
            company=company,
            location=location,
            description=description,
            posted_at=posted_at,
            **direct,
        )

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out
        req = raw_payload.get("key") or raw_payload.get("requisition_id")
        ident = raw_payload.get("identifier")
        if not req and isinstance(ident, dict):
            req = _id_like_to_str(ident.get("value")) or _id_like_to_str(ident.get("id"))
        if req:
            out["requisition_id"] = str(req)

        created = raw_payload.get("date_created") or raw_payload.get("created_at") or raw_payload.get("datePosted")
        created_norm = _normalize_iso_date_or_datetime(created)
        if created_norm:
            out["source_created_at"] = created_norm
            out["posted_at"] = _normalize_posted_at(created)

        updated = raw_payload.get("date_updated") or raw_payload.get("updated_at") or raw_payload.get("dateModified")
        updated_norm = _normalize_iso_date_or_datetime(updated)
        if updated_norm:
            out["source_updated_at"] = updated_norm

        deadline = raw_payload.get("application_deadline") or raw_payload.get("validThrough")
        deadline_norm = _normalize_iso_date_or_datetime(deadline)
        if deadline_norm:
            out["application_deadline"] = deadline_norm

        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)

        remote = raw_payload.get("is_remote")
        if isinstance(remote, bool):
            out["is_remote"] = remote
        wp = raw_payload.get("workplace_type")
        if wp:
            out["workplace_type"] = str(wp).lower()

        et = raw_payload.get("employmentType")
        if isinstance(et, list):
            for v in et:
                if isinstance(v, str) and v.strip():
                    out["employment_type"] = v.strip()
                    break
        elif isinstance(et, str) and et.strip():
            out["employment_type"] = et.strip()
        return out


def _run_fetch(url, transport, retry, limiter):
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="softgarden", transport=transport, retry=retry, limiter=limiter
        )

    return asyncio.run(_go())
