#!/usr/bin/env python3
"""
BoardAdapter base class and the canonical JobRecord schema.

This is the reference implementation for the new provider adapters. It is
ready for code review; it makes NO network requests itself (see the concrete
providers and typed_client.py for the fetch layer).

Design goals, mirroring the main-repo crawler patterns (read-only reference):
  * jobcrawl/crawler/providers.mjs  -> detect(url) / resolve(entry) / provider shapes
  * jobcrawl/crawler/ats-resolve.mjs -> probe+verify, tiered slug resolution
  * jobcrawl/crawler/resilience.mjs  -> circuit breakers (see probe_verify.py)
  * jobcrawl/crawler/hostbackoff.mjs -> per-host backoff escalation
  * jobcrawl/crawler/rawcapture.mjs  -> byte-for-byte `raw` retention

Key schema rules baked into JobRecord:
  * `global_id` / `uuid` are OUR stable identifiers. `requisition_id` is the
    SOURCE's own identifier and is kept SEPARATE — never conflated. Stapply's
    free snapshot leaves requisition_id 100% NULL; a direct adapter that can
    read it from the ATS API fills the direct-extraction slot.
  * `raw` is retained BYTE-FOR-BYTE (the exact bytes/text the source returned),
    never re-serialized or reformatted.
  * `is_remote` is EXPLICIT-ONLY: True only when the source explicitly states
    remote. A missing field is None (unknown), never inferred as False/True.
  * Dates are plain ISO-8601 strings (no timezone coercion); the source's own
    string is preserved in `raw` regardless.

Direct-extraction slots (fields Stapply's free ATS Parquet leaves 100% NULL,
but a direct adapter can populate from the ATS API):
    requisition_id, source_created_at, source_updated_at, application_deadline,
    language, lat, lon, workplace_type, is_remote, per-source nuts_code
"""

from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
import os

# Key of the Python-side metadata slot kept losslessly inside `raw` (the "raw.__hydration__" slot).
DEFAULT_META_KEY = "__hydration__"

# One identifying User-Agent for every outbound adapter request. Override per deployment with the
# JOBCRAWL_USER_AGENT environment variable (read at import time).
DEFAULT_USER_AGENT = "jobcrawl (+https://github.com/egidinas/jobcrawl)"
USER_AGENT = os.environ.get("JOBCRAWL_USER_AGENT") or DEFAULT_USER_AGENT

# ---------------------------------------------------------------------------
# Canonical job schema (full 44-column CanonicalJob contract; see
# CANONICAL_JOB_FIELDS below and canonicaljob_parity_summary.md)
# ---------------------------------------------------------------------------


@dataclass
class JobRecord:
    """One normalized job posting.

    Field groups:
      Identity      : global_id, uuid, ats_id, requisition_id
      Core          : url, title, company, ats_type, location, country_iso, region
      Direct-extract: language, lat, lon, is_remote, workplace_type,
                      source_created_at, source_updated_at, application_deadline,
                      nuts_code
      Salary        : salary_min, salary_max, salary_currency, salary_period, salary_summary
      Employment    : employment_type, commitment, department, team
      Content       : description, raw
      Meta          : posted_at, fetched_at, is_stale, apply_url, company_website
    """

    # --- Identity ---------------------------------------------------------
    global_id: str                      # OUR stable id (hash of provider+slug+source id)
    uuid: str                           # OUR per-row uuid
    ats_id: str                         # source's row id (Stapply `ats_id`)
    requisition_id: Optional[str] = None  # SOURCE's requisition id (direct-extract slot)

    # --- Core -------------------------------------------------------------
    url: str = ""
    title: str = ""
    company: str = ""
    ats_type: str = ""                  # provider name (personio, teamtailor, ...)
    location: str = ""
    country_iso: Optional[str] = None
    region: Optional[str] = None

    # --- Direct-extraction slots (Stapply NULL; adapter may fill) ----------
    language: Optional[str] = None
    lat: Optional[float] = None
    lon: Optional[float] = None
    is_remote: Optional[bool] = None    # EXPLICIT-ONLY: None = unknown, never inferred
    workplace_type: Optional[str] = None  # on_site / hybrid / remote (explicit only)
    source_created_at: Optional[str] = None
    source_updated_at: Optional[str] = None
    application_deadline: Optional[str] = None
    nuts_code: Optional[str] = None     # per-source NUTS region code (EURES etc.)

    # --- Salary -----------------------------------------------------------
    salary_min: Optional[float] = None
    salary_max: Optional[float] = None
    salary_currency: Optional[str] = None
    salary_period: Optional[str] = None
    salary_summary: Optional[str] = None
    compensation_components: Optional[str] = None  # CanonicalJob col (source string/JSON)

    # --- Employment -------------------------------------------------------
    employment_type: Optional[str] = None
    commitment: Optional[str] = None
    department: Optional[str] = None
    team: Optional[str] = None
    experience: Optional[int] = None              # years of experience (CanonicalJob BIGINT)
    workload_percentages: Optional[str] = None    # CanonicalJob col (source string/JSON)
    engagement_type: Optional[str] = None         # CanonicalJob col

    # --- Classification / requirements (CanonicalJob) ---------------------
    job_category: Optional[str] = None
    education_requirements: Optional[str] = None
    skill_requirements: Optional[str] = None

    # --- Content ----------------------------------------------------------
    description: str = ""
    raw: str = ""                       # BYTE-FOR-BYTE source payload, never reformatted

    # --- Meta -------------------------------------------------------------
    posted_at: Optional[str] = None     # plain ISO-8601 string, no tz coercion
    fetched_at: Optional[str] = None
    is_stale: Optional[bool] = None
    apply_url: Optional[str] = None
    company_website: Optional[str] = None
    locations: Optional[str] = None     # CanonicalJob col (plural location list, source string)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "JobRecord":
        """Reconstruct a JobRecord from a dict with TYPE COERCION (typed round-trip).

        P0-4: `to_dict()` -> `from_dict()` round-trips with STABLE
        types so native e7279f9 Parquet/JSON rows load without type drift:
          * lat / lon / salary_min / salary_max -> float | None
          * experience                          -> int | None
          * is_remote / is_stale                -> bool | None
          * every other CanonicalJob field      -> str | None
        Numeric strings are coerced; un-coercible values become None. The
        nested/structured columns (locations, compensation_components,
        workload_percentages, skill_requirements, education_requirements) are
        kept as their SOURCE strings (byte-for-byte, never pre-parsed) — parsing
        them is a downstream concern, so the raw text is preserved here.
        """
        def _f(v: Any) -> Optional[float]:
            if v is None or v == "":
                return None
            try:
                return float(v)
            except (TypeError, ValueError):
                return None

        def _i(v: Any) -> Optional[int]:
            if v is None or v == "":
                return None
            if isinstance(v, bool):
                return int(v)
            try:
                return int(v)
            except (TypeError, ValueError):
                try:
                    return int(float(v))
                except (TypeError, ValueError):
                    return None

        def _b(v: Any) -> Optional[bool]:
            if v is None or v == "":
                return None
            if isinstance(v, bool):
                return v
            if isinstance(v, (int, float)):
                return bool(v)
            s = str(v).strip().lower()
            if s in ("true", "1", "yes", "t", "y"):
                return True
            if s in ("false", "0", "no", "f", "n"):
                return False
            return None

        def _s(v: Any) -> Optional[str]:
            return None if v is None else str(v)

        _FLOAT_FIELDS = ("lat", "lon", "salary_min", "salary_max")
        kwargs: Dict[str, Any] = {}
        for field_name in CANONICAL_JOB_FIELDS:
            if field_name not in d:
                continue
            v = d[field_name]
            if field_name in _FLOAT_FIELDS:
                kwargs[field_name] = _f(v)
            elif field_name == "experience":
                kwargs[field_name] = _i(v)
            elif field_name in ("is_remote", "is_stale"):
                kwargs[field_name] = _b(v)
            else:
                kwargs[field_name] = _s(v)
        # Identity fields are required positional args; default to empty.
        kwargs.setdefault("global_id", "")
        kwargs.setdefault("uuid", "")
        kwargs.setdefault("ats_id", "")
        return cls(**kwargs)


# ---------------------------------------------------------------------------
# CanonicalJob 44-column contract (P0 #4)
# ---------------------------------------------------------------------------
# The full 44-column CanonicalJob schema (Stapply manifest `schema_columns`
# v2.0). Every
# JobRecord MUST expose all 44 base fields so downstream parity checks, the
# 60s gate, and promotion hold. `nuts_code` is the 44th column (EURES carries
# it directly; other sources derive it downstream).
#
# Identity-generation note: `global_id` / `uuid` are derived deterministically
# by make_global_id / make_uuid below. Cross-check the exact derivation against
# feature branch `e7279f9` (read-only) during promotion — that branch is
# the authoritative CanonicalJob identity contract and is not available locally.

CANONICAL_JOB_FIELDS: Tuple[str, ...] = (
    "global_id", "uuid", "url", "title", "company", "ats_type", "ats_id", "location",
    "country_iso", "region", "language", "lat", "lon", "is_remote",
    "salary_min", "salary_max", "salary_currency", "salary_period", "salary_summary",
    "employment_type", "department", "team", "description", "posted_at", "requisition_id",
    "apply_url", "company_website", "commitment", "fetched_at", "source_created_at",
    "source_updated_at", "application_deadline", "experience", "workplace_type",
    "locations", "compensation_components", "workload_percentages", "job_category",
    "engagement_type", "education_requirements", "skill_requirements", "raw", "is_stale",
    "nuts_code",
)


def validate_job_record(rec: "JobRecord") -> List[str]:
    """Validate a JobRecord against the full 44-column CanonicalJob contract.

    Returns a list of problems (empty == valid). Checks that:
      * every one of the 44 CANONICAL_JOB_FIELDS is present on the record;
      * the identity fields (global_id, uuid, ats_id) are non-empty;
      * `raw` is retained (byte-for-byte source payload, may be empty string but
        the field must exist and be a string).

    Does NOT enforce value semantics (is_remote explicit-only, date formats) —
    those are adapter responsibilities — only the 44-field structural contract.
    """
    problems: List[str] = []
    d = rec.to_dict()
    for field in CANONICAL_JOB_FIELDS:
        if field not in d:
            problems.append(f"missing CanonicalJob field: {field}")
    # Identity fields must be non-empty.
    for idf in ("global_id", "uuid", "ats_id"):
        if not str(d.get(idf) or "").strip():
            problems.append(f"identity field empty: {idf}")
    # raw must exist and be a string.
    if not isinstance(d.get("raw"), str):
        problems.append("raw is not a string")
    # P0-4 nested/typed field checks: numeric and boolean fields must carry
    # their declared types (not strings leaked from a JSON/Parquet round-trip).
    for f in ("lat", "lon", "salary_min", "salary_max"):
        v = d.get(f)
        if v is not None and not isinstance(v, (int, float)):
            problems.append(f"{f} is not numeric: {type(v).__name__}")
    exp = d.get("experience")
    if exp is not None and (not isinstance(exp, int) or isinstance(exp, bool)):
        problems.append(f"experience is not int: {type(exp).__name__}")
    for f in ("is_remote", "is_stale"):
        v = d.get(f)
        if v is not None and not isinstance(v, bool):
            problems.append(f"{f} is not bool: {type(v).__name__}")
    return problems


# ---------------------------------------------------------------------------
# Identifier helpers
# ---------------------------------------------------------------------------


# Fixed RFC 4122 namespace for CanonicalJob UUID derivation. Deriving the
# per-row uuid as a UUIDv5 (SHA-1 name-based) in this namespace makes it a
# VALID standard UUID (not a raw hash hex) and deterministic across
# processes/runs for the same inputs.
# Frozen: this string seeds every Python-generated uuid. Do not rename it.
CANONICAL_JOB_UUID_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_DNS, "atlas-madenetwork.canonicaljob")


def make_global_id(provider: str, slug: str, source_id: str) -> str:
    """Build OUR stable global_id from (provider, slug, source_id).

    Deliberately deterministic so the same source posting always maps to the
    same global_id across crawl cycles. Uses a short sha1 of the join key.

    Identity contract (P0-4): global_id is the stable, SOURCE-DERIVED identity
    (provider + board slug + the source's own id). It is kept strictly separate
    from the source's `requisition_id` and from the per-row `uuid`. Byte-level
    parity with the native e7279f9 derivation is a release gate (that branch is
    not available offline); this deterministic scheme is the offline reference.
    """
    key = f"{provider}\x1f{slug}\x1f{source_id}"
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:32]


def make_uuid(provider: str, global_id: str, fetch_ts: str) -> str:
    """Build a per-row RFC 4122 UUIDv5. Stable per (provider, global_id, fetch_ts).

    P0-4: the per-row uuid is a VALID standard UUID (UUIDv5, SHA-1
    name-based within CANONICAL_JOB_UUID_NAMESPACE) — not a raw hash hex and
    not a random v4. The same inputs always yield the same UUID across
    processes/runs. Byte-level parity with the native e7279f9 uuid semantics is
    a release gate (that branch is not available offline).
    """
    key = f"{provider}\x1f{global_id}\x1f{fetch_ts}"
    return str(uuid.uuid5(CANONICAL_JOB_UUID_NAMESPACE, key))


def now_iso() -> str:
    """Plain UTC ISO-8601 timestamp (no timezone object coercion)."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---------------------------------------------------------------------------
# BoardAdapter base class
# ---------------------------------------------------------------------------


class BoardAdapter:
    """Base class for all board/provider adapters.

    Subclasses MUST implement:
      * `provider_name` (class attr)
      * `detect(url)` — decide whether this adapter handles a URL/slug
      * `fetch_jobs(slug, ...)` — return a list of JobRecord (network layer)

    Subclasses MAY override:
      * `verify_company(probed_name, expected)` — company-name verification
      * `extract_direct_fields(raw_payload)` — fill direct-extraction slots
    """

    provider_name: str = ""

    # --- routing ----------------------------------------------------------

    @staticmethod
    def detect(url: str) -> bool:
        """True if this adapter handles the given URL. Override in subclass."""
        raise NotImplementedError

    # --- fetching ---------------------------------------------------------

    def fetch_jobs(self, slug: str, **kwargs: Any) -> List[JobRecord]:
        """Fetch all jobs for a board slug. Override in subclass (network).

        Returns JobRecord list. Must retain the byte-for-byte `raw` payload on
        each record. Must NOT infer is_remote — leave None when the source is
        silent.
        """
        raise NotImplementedError

    # --- company verification (probe+verify) ------------------------------

    def verify_company(self, probed_name: str, expected_name: str) -> bool:
        """Company-name verification for probe+verify.

        Default: case-insensitive substring match either way. Override for
        provider-specific normalization (e.g. strip legal suffixes).
        """
        a = (probed_name or "").lower().strip()
        b = (expected_name or "").lower().strip()
        if not a or not b:
            return False
        return a in b or b in a

    # --- direct-extraction slots ------------------------------------------

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Fill direct-extraction slots from a raw ATS payload.

        Returns a dict keyed by JobRecord field name (requisition_id,
        source_created_at, source_updated_at, application_deadline, language,
        lat, lon, is_remote, workplace_type, nuts_code). Default returns {}
        (no extraction). Subclasses override per ATS API shape.

        CRITICAL: is_remote is EXPLICIT-ONLY. Return True/False only when the
        source explicitly states it; otherwise omit the key (-> None/unknown).
        """
        return {}

    # --- helpers for subclasses -------------------------------------------

    def build_record(
        self,
        slug: str,
        source_id: str,
        raw: str,
        **fields: Any,
    ) -> JobRecord:
        """Convenience: build a JobRecord with identity fields pre-filled.

        `raw` is stored byte-for-byte. Identity is derived from
        (provider_name, slug, source_id). Direct-extraction fields should be
        passed explicitly via `fields` (from extract_direct_fields).
        """
        gid = make_global_id(self.provider_name, slug, source_id)
        ts = fields.pop("fetched_at", None) or now_iso()
        rec = JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=str(source_id),
            ats_type=self.provider_name,
            fetched_at=ts,
            raw=raw,
            **fields,
        )
        return rec