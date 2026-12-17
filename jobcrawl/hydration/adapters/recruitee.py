#!/usr/bin/env python3
"""
Recruitee board adapter (127 boards in the 5,936-board set).

Recruitee exposes a clean public JSON API per tenant (alpha ported in
spirit from kalil0321/ats-scrapers `recruitee.py`, MIT, Copyright (c) 2026
Kalil Bouzigues — re-expressed as original code; see
ATS_ALPHA_GAP_AUDIT.md):

    GET https://{slug}.recruitee.com/api/offers

ONE payload with every ACTIVE offer — no pagination, description and
requirements inline (both HTML; composed into one plain-text body: tags
stripped, entities decoded, joined "\\n\\n", capped 25,000 chars).
Custom domains are supported by passing the full careers URL as the slug
(the API lives at the same path on the custom host).

Board-gone / API-off doctrines (the alpha's, kept):
  * 403 whose body carries "Public API disabled" -> the employer turned
    the public feed off -> RecruiteeError (not a retryable failure);
  * a redirect to `recruitee.com/careers_not_hosted` -> the site is no
    longer hosted -> RecruiteeError;
  * any other 403 -> RecruiteeError (the transport's breaker/backoff has
    already retried what was retryable).

`remote` (bool) is the ONLY explicit remote signal -> EXPLICIT-ONLY
`is_remote`. `employment_type`/`employment_type_code` map to the canonical
enum; the original string is kept in `commitment`.

Routing: `detect()` matches `*.recruitee.com` hosts; custom-domain boards
are provider-specified (`--provider recruitee --slug https://careers.acme.com`).

[VERIFY] markers flag the offer location/salary shapes for one live read.

Live: `python3 adapters/live_runner.py --provider recruitee --slug <slug> --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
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

API_PATH = "/api/offers"
DEFAULT_GAP_S = 3.0
DESCRIPTION_CAP = 25_000

# Where Recruitee sends visitors of a careers site that is no longer hosted.
CLOSED_SITE_MARKER = "recruitee.com/careers_not_hosted"
# What /api/offers answers (403) when the employer turned the public feed off.
API_DISABLED_MARKER = "Public API disabled"

_TAG_RE = re.compile(r"<[^>]+>")

_EMPLOYMENT_MAP = {
    "permanent": "FULL_TIME", "fulltime": "FULL_TIME", "fulltime_permanent": "FULL_TIME",
    "full_time": "FULL_TIME", "permanent_fulltime": "FULL_TIME",
    "permanent_full_time": "FULL_TIME",
    "fixed_term": "CONTRACT", "temporary": "TEMPORARY", "contract": "CONTRACT",
    "freelance": "CONTRACT",
    "internship": "INTERN", "intern": "INTERN",
}


class RecruiteeError(RuntimeError):
    """A Recruitee board could not be read."""


def _compose_description(offer: Dict[str, Any]) -> Optional[str]:
    """`description` + `requirements` -> one plain-text body (alpha doctrine)."""
    parts: List[str] = []
    for key in ("description", "requirements"):
        value = offer.get(key)
        if isinstance(value, str) and value.strip():
            cleaned = _TAG_RE.sub(" ", value)
            cleaned = html_mod.unescape(cleaned)
            cleaned = re.sub(r"\s+", " ", cleaned).strip()
            if cleaned:
                parts.append(cleaned)
    if not parts:
        return None
    return "\n\n".join(parts)[:DESCRIPTION_CAP]


def _norm_key(value: Any) -> Optional[str]:
    if not isinstance(value, str) or not value.strip():
        return None
    return value.strip().lower().replace("-", "_").replace(" ", "_")


def _location_fields(offer: Dict[str, Any]) -> Tuple[str, Optional[str], Optional[float], Optional[float]]:
    """(location, country_iso, lat, lon) from the offer's location shapes [VERIFY]."""
    loc = offer.get("location")
    country: Optional[str] = None
    lat = lon = None
    if isinstance(loc, dict):
        bits = [str(loc[k]).strip() for k in ("city", "state", "country")
                if isinstance(loc.get(k), str) and str(loc[k]).strip()]
        loc_text = ", ".join(bits)
        raw_country = loc.get("country") or loc.get("addressCountry")
        country_code = loc.get("country_code") or loc.get("countryCode")
        if isinstance(country_code, str) and len(country_code.strip()) == 2:
            country = country_code.strip().upper()
        elif isinstance(raw_country, str) and len(raw_country.strip()) == 2:
            country = raw_country.strip().upper()
        if isinstance(loc.get("lat"), (int, float)):
            lat = float(loc["lat"])
        if isinstance(loc.get("lng"), (int, float)) or isinstance(loc.get("lon"), (int, float)):
            lon = float(loc.get("lng") if isinstance(loc.get("lng"), (int, float)) else loc["lon"])
    elif isinstance(loc, str):
        loc_text = loc.strip()
    else:
        loc_text = ""
    if country is None:
        for key in ("country_code", "countryCode", "country"):
            v = offer.get(key)
            if isinstance(v, str) and len(v.strip()) == 2 and v.strip().isalpha():
                country = v.strip().upper()
                break
    return loc_text, country, lat, lon


def _salary_fields(offer: Dict[str, Any]) -> Dict[str, Any]:
    """Salary block -> salary_* fields [VERIFY key names against a live tenant]."""
    out: Dict[str, Any] = {}
    sal = offer.get("salary")
    if isinstance(sal, dict):
        for src, dst in (("min", "salary_min"), ("max", "salary_max")):
            v = sal.get(src)
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[dst] = float(v)
        cur = sal.get("currency")
        if isinstance(cur, str) and cur.strip():
            out["salary_currency"] = cur.strip().upper()
        summary = sal.get("summary") or sal.get("amount")
        if isinstance(summary, str) and summary.strip():
            out["salary_summary"] = summary.strip()
    elif isinstance(sal, str) and sal.strip():
        out["salary_summary"] = sal.strip()
    return out



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "id", "title", "slug", "description", "requirements", "careers_url", "careers_apply_url",
    "company_name", "department", "tags", "options_cv", "options_cover_letter", "options_photo",
    "options_phone", "status", "employment_type_code", "category_code", "experience_code",
    "education_code", "remote", "hybrid", "on_site", "locations", "city", "state_name",
    "state_code", "country", "country_code", "postal_code", "min_hours", "max_hours",
    "salary", "created_at", "published_at", "updated_at", "lang_code",
    "open_questions", "translations", "position", "employment_type", "experience",
    "education", "category", "sharing_title", "sharing_description", "sharing_image",
    "mailbox_email", "seo_title", "seo_description", "follow_url",
    "guid", "location", "locations_question", "locations_question_required",
    "locations_question_type", "location_question_visible",
    "options_salutation", "options_title", "dynamic_fields", "highlight",
    "min_hours_per_week", "max_hours_per_week",
}

@register
class RecruiteeAdapter(BoardAdapter):
    provider_name = "recruitee"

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
        return host == "recruitee.com" or host.endswith(".recruitee.com")

    @staticmethod
    def _resolve_base(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise RecruiteeError("empty recruitee slug")
        if s.lower().startswith(("http://", "https://")):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise RecruiteeError(f"not a usable recruitee URL: {slug!r}")
            return f"{parsed.scheme}://{parsed.netloc}"
        if "/" in s or "." in s:
            raise RecruiteeError(
                f"recruitee slug must be a bare tenant name or a full URL: {slug!r}")
        return f"https://{s}.recruitee.com"

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,  # no-op: offers carry description inline
    ) -> List[JobRecord]:
        base = self._resolve_base(slug)
        api_url = f"{base}{API_PATH}"
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"base": base, "pages": 0, "items": 0,
                           "empty_board": False, "errors": []}

        rl.wait()
        status, raw_bytes, headers = _run_fetch(api_url, transport, retry, limiter)
        self.last_board["pages"] += 1

        if status == 403:
            body = raw_bytes.decode("utf-8", errors="replace")
            if API_DISABLED_MARKER.lower() in body.lower():
                raise RecruiteeError(
                    f"recruitee board {base!r} has its public API disabled "
                    f"(employer opt-out — never bypassed)")
            raise RecruiteeError(f"recruitee {api_url} returned 403")
        if status in (301, 302, 303, 307, 308):
            location = ""
            for k, v in (headers or {}).items():
                if k.lower() == "location":
                    location = v
                    break
            if CLOSED_SITE_MARKER in location:
                raise RecruiteeError(
                    f"recruitee board {base!r} is no longer hosted "
                    f"(redirects to {CLOSED_SITE_MARKER})")
            raise RecruiteeError(
                f"recruitee {api_url} redirected (HTTP {status}) to {location!r} "
                f"[VERIFY: transport redirect policy]")
        if status != 200:
            raise RecruiteeError(f"recruitee API HTTP {status} for {base}")
        try:
            payload = json.loads(raw_bytes.decode("utf-8"))
        except json.JSONDecodeError:
            raise RecruiteeError(f"recruitee returned non-JSON for {base}")

        offers = payload if isinstance(payload, list) else None
        if offers is None and isinstance(payload, dict):
            for key in ("offers", "data"):
                if isinstance(payload.get(key), list):
                    offers = payload[key]
                    break
        if offers is None:
            raise RecruiteeError(f"recruitee returned an unreadable payload for {base}")

        records: List[JobRecord] = []
        seen: set = set()
        for offer in offers:
            if not isinstance(offer, dict):
                continue
            rec = self._record(offer, base)
            if rec is None or rec.ats_id in seen:
                continue
            seen.add(rec.ats_id)
            records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["items"] = len(records)
        self.last_board["empty_board"] = not records
        return records

    def _record(self, offer: Dict[str, Any], base: str) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        title = offer.get("title") or offer.get("position")
        if not isinstance(title, str) or not title.strip():
            return None
        ats_id = str(offer.get("id") or offer.get("slug") or "").strip()
        if not ats_id:
            return None

        loc_text, country, lat, lon = _location_fields(offer)

        url = offer.get("url") or offer.get("careers_url")
        if isinstance(url, str) and url.strip():
            url = url.strip()
        else:
            offer_slug = offer.get("slug") or offer.get("id", "")
            url = f"{base}/o/{offer_slug}"  # [VERIFY] canonical offer path

        is_remote = offer.get("remote") if isinstance(offer.get("remote"), bool) else None

        emp_raw = offer.get("employment_type_code") or offer.get("employment_type")
        employment_type = _EMPLOYMENT_MAP.get(_norm_key(emp_raw) or "")
        commitment = (offer.get("category") or offer.get("schedule")
                      if isinstance(offer.get("category") or offer.get("schedule"), str)
                      else None)

        apply_url = offer.get("careers_apply_url")
        salary = _salary_fields(offer)

        created = offer.get("created_at") or offer.get("published_at")
        updated = offer.get("updated_at")

        gid = make_global_id(self.provider_name, base, ats_id)
        ts = now_iso()
        company = offer.get("company_name")
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=ats_id,
            url=url,
            title=title.strip(),
            company=company.strip() if isinstance(company, str) and company.strip() else base,
            ats_type=self.provider_name,
            location=loc_text,
            country_iso=country,
            lat=lat,
            lon=lon,
            description=_compose_description(offer) or "",
            is_remote=is_remote,                # EXPLICIT-ONLY (`remote` bool)
            employment_type=employment_type,
            commitment=commitment,
            department=offer.get("department") if isinstance(offer.get("department"), str) else None,
            team=offer.get("team") if isinstance(offer.get("team"), str) else None,
            posted_at=created.strip() if isinstance(created, str) and created.strip() else None,
            source_updated_at=updated.strip() if isinstance(updated, str) and updated.strip() else None,
            apply_url=apply_url.strip() if isinstance(apply_url, str) and apply_url.strip() else None,
            salary_min=salary.get("salary_min"),
            salary_max=salary.get("salary_max"),
            salary_currency=salary.get("salary_currency"),
            salary_summary=salary.get("salary_summary"),
            raw=json.dumps(offer, ensure_ascii=False),  # the offer as served
            fetched_at=ts,
        )


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="recruitee", transport=transport, retry=retry, limiter=limiter,
            headers={"Accept": "application/json"},
        )

    return asyncio.run(_go())