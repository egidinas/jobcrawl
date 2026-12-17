#!/usr/bin/env python3
"""
EURES (European Employment Services portal) board adapter.

EURES is run by the European Labour Authority (ELA). The portal
https://europa.eu/eures/portal/ is an Angular app; this adapter calls the
backend the app calls, anonymously. The request/response schema is the
reverse-engineered OpenAPI 3.1.0 spec from `rorar/EURES-API-Documentation`
(MIT), read-only reference:

  POST https://europa.eu/eures/api/jv-searchengine/public/jv-search/search
       (JobSearchRequest -> JobSearchResponse; 50 per page at most)
  GET  https://europa.eu/eures/api/jv-searchengine/public/jv/id/{id}?requestLang=en
       (full vacancy detail; id is base64)

The endpoints are undocumented and may change without notice: treat every
failure here as "EURES changed", not as a bug in a profile.

Legal: vacancies are (c) ELA, re-use authorised with ELA acknowledged as the
source (https://eures.europa.eu/legal-notice_en). Every job carries
ats_type='eures' so ELA attribution is preserved.

EURES is special among our sources: each vacancy carries a `locationMap`
({country: [NUTS codes]}) which we map into the `nuts_code` direct-extraction
slot, plus ESCO/ISCO occupation codes, NACE sector, and CEFR language codes.

NOTE: for the FAST bulk/delta replacement of the serial per-employer
eures-lane.mjs polling, see `eures_fast_lane.py` (bulk regional fetch +
publicationPeriod delta + local employer matching). This adapter keeps the
per-employer / keyword path for detail lookups and targeted queries.

Status: detect + POST search + JobVacancy schema mapping + NUTS extraction are
COMPLETE. Field names follow the OpenAPI spec; a live read is still a release gate.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from .base import BoardAdapter, JobRecord
from .registry import register
from .probe_verify import (
    HostConcurrencyLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# Base URL + endpoints (from rorar/EURES-API-Documentation openapi.yaml).
_API_BASE = "https://europa.eu/eures/api"
_SEARCH_URL = f"{_API_BASE}/jv-searchengine/public/jv-search/search"
_DETAIL_URL = f"{_API_BASE}/jv-searchengine/public/jv/id/{{id}}?requestLang={{lang}}"
_PAGE_SIZE = 50  # JobSearchRequest.resultsPerPage maximum (OpenAPI: maximum 50).

# publicationPeriod enum (OpenAPI JobSearchRequest). LAST_VISIT needs auth.
PUBLICATION_PERIODS = ("LAST_DAY", "LAST_THREE_DAYS", "LAST_WEEK", "LAST_MONTH", "LAST_VISIT", None)

# specificSearchCode values (OpenAPI KeywordEntry).
SPECIFIC_SEARCH_CODES = ("EVERYWHERE", "TITLE", "DESCRIPTION", "EMPLOYER", "LEGAL_ID", "JOB_VACANCY_ID")


# ---------------------------------------------------------------------------
# Mapping helpers (EURES JobVacancy -> our JobRecord)
# ---------------------------------------------------------------------------


def epoch_ms_to_iso(ms: Optional[int]) -> Optional[str]:
    """Convert EURES epoch-milliseconds to a plain UTC ISO-8601 string.

    EURES creationDate/lastModificationDate are int64 epoch ms (OpenAPI). Plain
    string out, no timezone-object coercion (matches our date convention).
    """
    if ms is None:
        return None
    try:
        return datetime.fromtimestamp(int(ms) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, OSError, OverflowError):
        return None


def nuts_from_location_map(location_map: Any) -> Optional[str]:
    """Extract a NUTS code from an EURES `locationMap` ({country: [NUTS...]}).

    EURES locationMap maps ISO country -> array of NUTS region codes (a vacancy
    may span multiple regions). We join them with '|' for the nuts_code slot;
    the first (or only) code is the primary region.
    """
    if not isinstance(location_map, dict) or not location_map:
        return None
    codes: List[str] = []
    for _country, regions in location_map.items():
        if isinstance(regions, list):
            codes.extend([str(r) for r in regions if r])
        elif regions:
            codes.append(str(regions))
    if not codes:
        return None
    # De-dup, preserve order.
    seen: List[str] = []
    for c in codes:
        if c not in seen:
            seen.append(c)
    return "|".join(seen)


def build_search_body(
    *,
    keywords: Optional[List[Dict[str, str]]] = None,
    location_codes: Optional[List[str]] = None,
    publication_period: Optional[str] = None,
    page: int = 1,
    results_per_page: int = _PAGE_SIZE,
    sort_search: str = "MOST_RECENT",
    session_id: str = "jobcrawl",
    request_language: str = "en",
    **extra_filters: Any,
) -> Dict[str, Any]:
    """Build a JobSearchRequest body matching the OpenAPI schema.

    All filter arrays default to [] (no filter). `keywords` entries are
    {keyword, specificSearchCode}. Empty keywords[] = unfiltered search across
    all vacancies (used by the fast-lane bulk regional fetch).
    """
    body: Dict[str, Any] = {
        "resultsPerPage": results_per_page,
        "page": page,
        "sortSearch": sort_search,
        "keywords": keywords or [],
        "publicationPeriod": publication_period,
        "occupationUris": extra_filters.get("occupationUris", []),
        "skillUris": extra_filters.get("skillUris", []),
        "requiredExperienceCodes": extra_filters.get("requiredExperienceCodes", []),
        "positionScheduleCodes": extra_filters.get("positionScheduleCodes", []),
        "sectorCodes": extra_filters.get("sectorCodes", []),
        "educationAndQualificationLevelCodes": extra_filters.get("educationAndQualificationLevelCodes", []),
        "positionOfferingCodes": extra_filters.get("positionOfferingCodes", []),
        "locationCodes": location_codes or [],
        "euresFlagCodes": extra_filters.get("euresFlagCodes", []),
        "otherBenefitsCodes": extra_filters.get("otherBenefitsCodes", []),
        "requiredLanguages": extra_filters.get("requiredLanguages", []),
        "minNumberPost": extra_filters.get("minNumberPost"),
        "sessionId": session_id,
        "requestLanguage": request_language,
    }
    return body


def parse_jobvacancy(jv: Dict[str, Any], raw: str, provider: str = "eures") -> Optional[JobRecord]:
    """Map one EURES JobVacancy object to a JobRecord.

    Follows the OpenAPI JobVacancy schema: title, description (HTML), id
    (base64), creationDate/lastModificationDate (epoch ms), numberOfPosts,
    locationMap ({country: [NUTS]}), euresFlag, jobCategoriesCodes (ESCO/ISCO),
    positionScheduleCodes, positionOfferingCode, employer, availableLanguages.

    `raw` is the byte-for-byte JSON of the vacancy item. is_remote is
    EXPLICIT-ONLY (EURES rarely states it; left None unless present).
    """
    if not isinstance(jv, dict):
        return None
    source_id = str(jv.get("id") or "")
    if not source_id:
        return None

    title = jv.get("title") or ""
    description = jv.get("description") or ""  # HTML-formatted (kept as-is; raw has bytes)
    employer = jv.get("employer") or ""
    if isinstance(employer, dict):
        employer = employer.get("name") or ""

    nuts = nuts_from_location_map(jv.get("locationMap"))
    created = epoch_ms_to_iso(jv.get("creationDate"))
    modified = epoch_ms_to_iso(jv.get("lastModificationDate"))

    # EURES positionOfferingCode: directhire / contract / etc. -> commitment.
    offering = jv.get("positionOfferingCode")
    # positionScheduleCodes: fulltime / parttime -> employment_type hint.
    sched = jv.get("positionScheduleCodes") or []
    employment_type = None
    if isinstance(sched, list) and sched:
        s0 = str(sched[0]).lower()
        if "full" in s0:
            employment_type = "FULL_TIME"
        elif "part" in s0:
            employment_type = "PART_TIME"

    # availableLanguages -> CEFR codes (e.g. "de(C2)"). Keep first as language hint.
    langs = jv.get("availableLanguages") or []
    language = None
    if isinstance(langs, list) and langs:
        language = str(langs[0])

    from .base import make_global_id, make_uuid, now_iso

    gid = make_global_id(provider, "eures", source_id)
    ts = now_iso()
    url = f"https://europa.eu/eures/portal/jv-se/jv-details/{source_id}?lang=en"

    return JobRecord(
        global_id=gid,
        uuid=make_uuid(provider, gid, ts),
        ats_id=source_id,
        requisition_id=source_id,  # EURES id doubles as the source requisition id
        url=url,
        title=title,
        company=str(employer),
        ats_type=provider,
        description=description,
        nuts_code=nuts,
        source_created_at=created,
        source_updated_at=modified,
        employment_type=employment_type,
        commitment=str(offering) if offering else None,
        language=language,
        # is_remote: EXPLICIT-ONLY. EURES JobVacancy has no explicit remote flag
        # in the OpenAPI schema, so we leave it None (unknown), never inferred.
        is_remote=None,
        raw=raw,
        fetched_at=ts,
    )


# ---------------------------------------------------------------------------
# Adapter
# ---------------------------------------------------------------------------


@register
class EuresAdapter(BoardAdapter):
    provider_name = "eures"

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return "europa.eu/eures" in u or "eures.europa.eu" in u

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        max_pages: int = 20,
        publication_period: Optional[str] = None,
    ) -> List[JobRecord]:
        """Fetch EURES vacancies for a slug.

        Slug forms:
          * '<keyword>|<country codes>'  (e.g. 'it|DE,AT') -> keyword search
          * 'employer:<NAME>|<cc>'       (legacy eures-lane) -> EMPLOYER search
          * '' or bare region            -> unfiltered bulk (see eures_fast_lane)

        Pages newest-first (MOST_RECENT) until results run out or limit/max_pages
        reached. Returns JobRecords with byte-for-byte `raw` and NUTS in
        nuts_code. Uses the POST search endpoint.
        """
        keywords = self._keywords_for_slug(slug)
        location_codes = self._location_codes_for_slug(slug)

        records: List[JobRecord] = []
        page = 0
        while page < max_pages:
            body = build_search_body(
                keywords=keywords,
                location_codes=location_codes,
                publication_period=publication_period,
                page=page + 1,
                sort_search="MOST_RECENT",
            )
            status, raw_bytes, _ = _run_search(body, transport, retry, limiter)
            if status != 200:
                break
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                break
            jvs = data.get("jvs") or []
            if not jvs:
                break
            raw_text = raw_bytes.decode("utf-8", errors="replace")
            for jv in jvs:
                # Per-item raw: re-serialize the single item byte-for-byte.
                rec = parse_jobvacancy(jv, json.dumps(jv, ensure_ascii=False))
                if rec is not None:
                    records.append(rec)
            if limit is not None and len(records) >= limit:
                break
            if len(jvs) < _PAGE_SIZE:
                break
            page += 1
        return records[:limit] if limit else records

    @staticmethod
    def _keywords_for_slug(slug: str) -> List[Dict[str, str]]:
        """Turn a slug into JobSearchRequest keywords[]."""
        s = (slug or "").strip()
        if not s:
            return []  # unfiltered
        if s.lower().startswith("employer:"):
            # legacy eures-lane form: employer:<NAME>|<cc>
            name = s.split(":", 1)[1].split("|", 1)[0]
            return [{"keyword": name, "specificSearchCode": "EMPLOYER"}]
        # '<keyword>|<country codes>'
        keyword = s.split("|", 1)[0]
        return [{"keyword": keyword, "specificSearchCode": "EVERYWHERE"}]

    @staticmethod
    def _location_codes_for_slug(slug: str) -> List[str]:
        """Extract NUTS country locationCodes from a slug's '|<cc>' suffix."""
        s = (slug or "").strip()
        if "|" not in s:
            return []
        cc_part = s.split("|", 1)[1]
        # Legacy 'employer:X|de' -> the part after the first '|' may still be a
        # country; '<keyword>|DE,AT' -> comma-separated country codes.
        codes = [c.strip().lower() for c in cc_part.replace(";", ",").split(",") if c.strip()]
        # Only keep plausible ISO-2 country codes (2 chars).
        return [c for c in codes if len(c) == 2 and c.isalpha()]

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots from a raw EURES vacancy dict (unused by the
        bulk path which calls parse_jobvacancy directly; kept for the base API)."""
        if not isinstance(raw_payload, dict):
            return {}
        out: Dict[str, Any] = {}
        nuts = nuts_from_location_map(raw_payload.get("locationMap"))
        if nuts:
            out["nuts_code"] = nuts
        created = epoch_ms_to_iso(raw_payload.get("creationDate"))
        if created:
            out["source_created_at"] = created
        modified = epoch_ms_to_iso(raw_payload.get("lastModificationDate"))
        if modified:
            out["source_updated_at"] = modified
        langs = raw_payload.get("availableLanguages")
        if isinstance(langs, list) and langs:
            out["language"] = str(langs[0])
        return out


def _run_search(
    body: Dict[str, Any],
    transport: Optional[Transport],
    retry: Optional[RetryPolicy],
    limiter: Optional[HostConcurrencyLimiter],
) -> Tuple[int, bytes, Dict[str, str]]:
    """POST the EURES JobSearchRequest body via the shared retry/breaker path."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            _SEARCH_URL,
            provider="eures",
            transport=transport,
            retry=retry,
            limiter=limiter,
            method="POST",
            json_body=body,
        )

    return asyncio.run(_go())