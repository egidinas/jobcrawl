#!/usr/bin/env python3
"""
45-key CanonicalJob emit + source-stated clearance detection.

The adapters emit `JobRecord` (44 CanonicalJob columns, adapters/base.py).
Downstream consumers (the live runner, hydration, the 60s gate) need the
**45-key** contract:

    45 keys = 44 CanonicalJob columns + `enrichment`

    enrichment = {
        "clearance":       None | {"stated": bool, "level": str|None,
                                   "source": str, "basis": str,
                                   "span": [int, int]},
        "employer_scope": None | {"scope": str, "verified_by": str,
                                   "evidence": str|None},
        "posting_scope":   None | {"scope": str, "source": str},
        "fn":              None | str,
        "source_metadata": {...},   # dict: locations_all, seen_sources, seniority, ...
        "unmapped_fields": {...},   # dict: structured upstream fields not mapped
        "locations_all":   [...],   # list of location strings (union-merged)
        "seen_sources":    [...],   # list of source identifiers (union-merged)
        "derived":         {"is_inferred": None, "seniority": None,
                            "workplace_type": None, "isco3": None, "esco_uri": None},
    }

`source_metadata` holds structured extras (e.g. `locations_all`, `seen_sources`,
`seniority`, `years_of_experience`, `industry`, `job_start_date`, `direct_apply`)
and deep-merges on hydration. `unmapped_fields` captures structured upstream
fields no CanonicalJob column consumed (PII-guarded, size-capped). `locations_all`
and `seen_sources` are lists merged by union. All four merge non-destructively:
an existing non-null value is never overwritten by a lower-precedence or NULL
incoming value.

This mirrors `hydration_merger.py` (the merge-contract authority) exactly;
the slot names are re-declared here so the adapters package stays
loosely coupled, and `validate_canonical_45` cross-checks against
`hydration_merger.validate_45_keys` when it is importable.

`clearance` is SOURCE-STATED: it records that a source's own text explicitly
declares a security clearance (requirement or holding) — never a derived
inference. `detect_stated_clearance` uses a tight, documented keyword list
(DE + EN) and records the match span for provenance. Level extraction is
deliberately NOT done here (that is derivation, a downstream slot).
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid as _uuid
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import urlparse

from .base import CANONICAL_JOB_FIELDS, DEFAULT_META_KEY, JobRecord

# ---------------------------------------------------------------------------
# 45-key contract (44 columns + enrichment) — JS canonical.mjs (831e373) parity
# ---------------------------------------------------------------------------

CANONICAL_45_KEYS: Tuple[str, ...] = CANONICAL_JOB_FIELDS + ("enrichment",)

# JS enrichment: exactly 12 keys in this order (additionalProperties:false).
JS_ENRICHMENT_KEYS: Tuple[str, ...] = (
    "employer_scope", "posting_scope", "board", "fn", "f2", "lv",
    "isco_08", "nace_rev21", "sen_band", "clearance", "skill_grounding",
    "rejected_candidates",
)

# Python extension metadata (preserved losslessly inside raw.__hydration__).
ENRICHMENT_SUBFIELDS: Tuple[str, ...] = ("clearance", "employer_scope",
                                          "posting_scope", "fn",
                                          "source_metadata", "unmapped_fields",
                                          "locations_all", "seen_sources")
ENRICHMENT_DICT_SUBFIELDS: Tuple[str, ...] = ("source_metadata", "unmapped_fields")
ENRICHMENT_LIST_SUBFIELDS: Tuple[str, ...] = ("locations_all", "seen_sources")
ENRICHMENT_DERIVED_SLOTS: Tuple[str, ...] = (
    "is_inferred", "seniority", "workplace_type", "isco3", "esco_uri",
)

SCOPED_GLOBAL_ID_TYPES = {
    "avature", "bamboohr", "beisen", "cornerstone", "eightfold", "icims",
    "jobvite", "personio", "phenom", "successfactors", "taleo",
}


def _board_from_url(url: Optional[str]) -> Optional[str]:
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        purl = urlparse(url.strip())
    except Exception:
        return None
    host = (purl.hostname or "").lower().removeprefix("www.")
    if not host:
        return None
    if host.endswith("tbe.taleo.net"):
        org = None
        for part in (purl.query or "").split("&"):
            if part.startswith("org=") and len(part) > 4:
                org = part.split("=", 1)[1].strip()
                break
        return f"{host}/{org}" if org else host
    if host.endswith("jobvite.com"):
        seg = (purl.path or "/").strip("/").split("/", 1)[0].strip()
        return f"{host}/{seg}" if seg else host
    return host


def js_global_id(*, ats_type: Optional[str], ats_id: Optional[str], url: Optional[str] = None, board_url: Optional[str] = None) -> str:
    """Global ID per canonical.mjs (831e373), case preserved, no hashing."""
    typ = (ats_type or "").strip().lower()
    aid = ats_id.strip() if isinstance(ats_id, str) and ats_id.strip() else None
    if aid and any(ch in aid for ch in "\n\r\t\0"):
        aid = None
    board = _board_from_url(url) or _board_from_url(board_url)
    if aid:
        if typ in SCOPED_GLOBAL_ID_TYPES and board:
            return f"{typ}:{board}:{aid}"
        return f"{typ}:{aid}"
    fb = str(_uuid.uuid4())
    if typ in SCOPED_GLOBAL_ID_TYPES and board:
        return f"{typ}:{board}:{fb}"
    return f"{typ}:{fb}"


def empty_enrichment_js() -> Dict[str, Any]:
    """Null-initialized JS-shaped enrichment (12 keys, canonical.mjs order)."""
    return {k: None for k in JS_ENRICHMENT_KEYS}


def empty_enrichment() -> Dict[str, Any]:
    """Internal rich enrichment (backward-compat for merge/tests).

    Canonical export boundary uses JS-shaped enrichment via to_canonical_45().
    """
    return {
        "clearance": None,
        "employer_scope": None,
        "posting_scope": None,
        "fn": None,
        "source_metadata": {},
        "unmapped_fields": {},
        "locations_all": [],
        "seen_sources": [],
        "derived": {slot: None for slot in ENRICHMENT_DERIVED_SLOTS},
    }


def empty_internal_metadata() -> Dict[str, Any]:
    return {
        "source_metadata": {},
        "unmapped_fields": {},
        "locations_all": [],
        "seen_sources": [],
        "derived": {slot: None for slot in ENRICHMENT_DERIVED_SLOTS},
    }


# ---------------------------------------------------------------------------
# extract_unmapped_fields — capture structured upstream fields that no
# CanonicalJob column consumed, so nothing is silently dropped (Step 2).
# ---------------------------------------------------------------------------

# Upstream keys that carry personal data about individuals and must never be
# propagated from a raw ATS payload into the canonical record (PII guard).
# Matched as whole keys or as underscore-delimited words within a key.
_PII_KEY_WORDS = (
    # contact / direct identifiers
    "email", "e_mail", "mailbox",
    "phone", "telephone", "telephone_number", "mobile", "cell", "fax",
    "ssn", "social_security", "national_id", "passport", "passport_number",
    "id_number",
    # personal names
    "first_name", "last_name", "full_name", "given_name", "family_name",
    "surname", "username", "login", "user_name",
    # personal addresses / dob
    "home_address", "street_address", "personal_address",
    "dob", "date_of_birth", "birthdate", "birth_date",
    # financial / secrets
    "credit_card", "creditcard", "bank_account", "iban", "account_number",
    "password", "passwd", "secret", "token", "api_key", "access_token",
    "credential", "credentials",
)


def _is_pii_key(key: str) -> bool:
    """True if `key` looks like a personal-identifiers key (case-insensitive)."""
    k = key.lower()
    for word in _PII_KEY_WORDS:
        if k == word:
            return True
        # underscore-delimited word boundary: _word, word_, _word_, or word alone
        if re.search(r"(?:^|_)" + re.escape(word) + r"(?:_|$)", k):
            return True
    return False


def extract_unmapped_fields(
    payload: Dict[str, Any],
    consumed_keys: Iterable[str],
    *,
    max_value_bytes: int = 1024,
    max_keys: int = 64,
) -> Dict[str, Any]:
    """Return upstream fields not already mapped to CanonicalJob columns.

    PII keys (email, phone, name, address, id numbers, secrets, …) are dropped.
    String values are truncated to `max_value_bytes` (UTF-8, safe on multibyte
    boundaries). Dict/list values are JSON-serialized before truncation.
    Result is capped at `max_keys` entries, emitted in sorted-key order for
    determinism. Non-JSON-safe scalars are coerced to `str`.
    """
    consumed = set(consumed_keys)
    out: Dict[str, Any] = {}
    for key in sorted(payload.keys()):
        if len(out) >= max_keys:
            break
        if key in consumed:
            continue
        if _is_pii_key(key):
            continue
        value = payload[key]
        if value is None:
            continue
        if isinstance(value, (str, int, float, bool)):
            v: Any = value
        elif isinstance(value, (dict, list)):
            v = json.dumps(value, ensure_ascii=False)
        else:
            v = str(value)
        if isinstance(v, str):
            b = v.encode("utf-8")
            if len(b) > max_value_bytes:
                v = b[:max_value_bytes].decode("utf-8", errors="ignore")
        out[key] = v
    return out


# ---------------------------------------------------------------------------
# Source-stated clearance detection (tight keyword list, DE + EN)
# ---------------------------------------------------------------------------

# Each entry: (compiled regex, canonical basis label). Deliberately narrow —
# a false "clearance stated" is worse than a miss (misses stay reviewable).
_CLEARANCE_PATTERNS: Tuple[Tuple["re.Pattern[str]", str], ...] = (
    (re.compile(r"sicherheitsfreigabe", re.IGNORECASE), "sicherheitsfreigabe"),
    (re.compile(r"sicherheits\b[\s\-]?(?:ueberpruefung|überprüfung)", re.IGNORECASE), "sicherheitsüberprüfung"),
    (re.compile(r"security\s+clearance", re.IGNORECASE), "security clearance"),
    (re.compile(r"\bS\s*Ä\s*S\b|\bSÄS\b", re.IGNORECASE), "SÄS"),
)

# Placeholder-ish requisition values seen in the wild (Greenhouse alpha):
# only keep identifiers that look real.
_REQUISITION_PLACEHOLDERS = frozenset({"see opening id", "tbd", "n/a", "tba", "none", ""})


def is_real_requisition_id(value: Optional[Any]) -> Optional[str]:
    """Normalize a candidate requisition id; None for placeholders/empty."""
    if value is None:
        return None
    s = str(value).strip()
    if not s or s.lower() in _REQUISITION_PLACEHOLDERS:
        return None
    return s


def detect_stated_clearance(text: Optional[str]) -> Optional[Dict[str, Any]]:
    """Source-stated clearance object when the text explicitly declares one.

    Returns {"stated": True, "level": None, "source": "source_text",
    "basis": <matched keyword>, "span": [start, end]} — or None. Level is
    intentionally None here: deriving levels is a downstream concern.
    """
    if not text:
        return None
    for pattern, basis in _CLEARANCE_PATTERNS:
        m = pattern.search(text)
        if m:
            return {
                "stated": True,
                "level": None,
                "source": "source_text",
                "basis": basis,
                "span": [m.start(), m.end()],
            }
    return None


# ---------------------------------------------------------------------------
# Emit
# ---------------------------------------------------------------------------


def enrichment_from_record(
    record: JobRecord,
    *,
    clearance: Optional[Dict[str, Any]] = None,
    employer_scope: Optional[Dict[str, Any]] = None,
    posting_scope: Optional[Dict[str, Any]] = None,
    fn: Optional[str] = None,
    source_metadata: Optional[Dict[str, Any]] = None,
    unmapped_fields: Optional[Dict[str, Any]] = None,
    locations_all: Optional[List[str]] = None,
    seen_sources: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Build the enrichment object for a record.

    `clearance` is auto-detected from the record's own description/title when
    not supplied explicitly (source-stated only). Derived slots stay
    null-initialized (downstream fills them).

    `source_metadata` / `unmapped_fields` are dicts (deep-merged on hydration),
    `locations_all` / `seen_sources` are lists (union-merged on hydration).
    """
    enr = empty_enrichment()
    if clearance is None:
        clearance = detect_stated_clearance(record.description) or detect_stated_clearance(record.title)
    enr["clearance"] = clearance
    enr["employer_scope"] = employer_scope
    enr["posting_scope"] = posting_scope
    enr["fn"] = fn
    if source_metadata is not None:
        enr["source_metadata"] = dict(source_metadata)
    if unmapped_fields is not None:
        enr["unmapped_fields"] = dict(unmapped_fields)
    if locations_all is not None:
        enr["locations_all"] = list(locations_all)
    if seen_sources is not None:
        enr["seen_sources"] = list(seen_sources)
    return enr


JS_45_KEYS: Tuple[str, ...] = (
    "global_id", "uuid", "url", "title", "company", "ats_type", "ats_id", "location", "nuts_code",
    "country_iso", "region", "lat", "lon", "is_remote", "workplace_type", "locations",
    "salary_currency", "salary_period", "salary_summary", "salary_min", "salary_max", "compensation_components",
    "experience", "employment_type", "commitment", "workload_percentages", "department", "team",
    "job_category", "engagement_type", "requisition_id", "apply_url", "company_website",
    "education_requirements", "skill_requirements", "description", "posted_at", "source_created_at",
    "source_updated_at", "fetched_at", "is_stale", "application_deadline", "language", "raw", "enrichment",
)


def _pack_raw_with_meta(raw: Any, hmeta: Dict[str, Any]) -> Any:
    """Preserve Python metadata losslessly inside raw extension slot."""
    if not hmeta:
        return raw
    # Try to pack into JSON object if raw is JSON object string or dict.
    if isinstance(raw, dict):
        base = dict(raw)
        base[DEFAULT_META_KEY] = hmeta
        return json.dumps(base, ensure_ascii=False)
    if isinstance(raw, str):
        s = raw.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                obj = json.loads(s)
            except Exception:
                obj = None
            if isinstance(obj, dict):
                obj[DEFAULT_META_KEY] = hmeta
                return json.dumps(obj, ensure_ascii=False)
        # Non-JSON raw: wrap.
        wrapper = {"__provider_raw__": raw, DEFAULT_META_KEY: hmeta}
        return json.dumps(wrapper, ensure_ascii=False)
    if raw is None:
        return json.dumps({DEFAULT_META_KEY: hmeta}, ensure_ascii=False)
    return raw


def _clearance_to_list(value: Any) -> Optional[List[str]]:
    """Normalize clearance to list[str] | None (canonical export schema)."""
    if value is None:
        return None
    if isinstance(value, list):
        out = [str(v).strip() for v in value if isinstance(v, (str, int, float)) and str(v).strip()]
        return out or None
    if isinstance(value, dict):
        # preserve only stated clearances
        stated = value.get("stated")
        if stated is False:
            return None
        # prefer explicit level, then basis, then generic marker
        level = value.get("level")
        if isinstance(level, str) and level.strip():
            return [level.strip()]
        basis = value.get("basis")
        if isinstance(basis, str) and basis.strip():
            return [basis.strip()]
        if stated is True:
            return ["clearance_stated"]
        return None
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return None


def _clearance_detail(value: Any) -> Optional[Dict[str, Any]]:
    """Extract detailed clearance evidence object for raw.__hydration__."""
    if isinstance(value, dict):
        return dict(value)
    return None


def _unpack_meta(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        v = raw.get(DEFAULT_META_KEY)
        return v if isinstance(v, dict) else {}
    if isinstance(raw, str):
        s = raw.strip()
        if not s.startswith("{"):
            return {}
        try:
            obj = json.loads(s)
        except Exception:
            return {}
        if isinstance(obj, dict):
            v = obj.get(DEFAULT_META_KEY)
            return v if isinstance(v, dict) else {}
    return {}


def to_canonical_45(
    record: JobRecord,
    *,
    enrichment: Optional[Dict[str, Any]] = None,
    raw_payload: Optional[Dict[str, Any]] = None,
    consumed_keys: Optional[Iterable[str]] = None,
) -> Dict[str, Any]:
    """Emit one record as a 45-key CanonicalJob dict (canonical.mjs export boundary).

    Export boundary: JS 45 keys/order, JS scoped global_id, uuid=null, JS 12-key
    enrichment. Python metadata and internal IDs are preserved losslessly inside
    raw.__hydration__ (allowed extension slot).
    """
    from .base import validate_job_record

    problems = validate_job_record(record)
    if problems:
        raise ValueError(f"record does not satisfy CanonicalJob contract: {problems}")
    base = record.to_dict()

    internal = enrichment if isinstance(enrichment, dict) else enrichment_from_record(record)
    internal = dict(internal)

    # Capture unmapped fields from raw payload (PII-guarded).
    unmapped = dict(internal.get("unmapped_fields") or {}) if isinstance(internal.get("unmapped_fields"), dict) else {}
    if raw_payload is not None:
        extracted = extract_unmapped_fields(raw_payload, set(consumed_keys) if consumed_keys is not None else set(CANONICAL_JOB_FIELDS))
        for k, v in extracted.items():
            unmapped.setdefault(k, v)
    internal["unmapped_fields"] = unmapped

    # JS-shaped enrichment (12 keys only).
    js_enr = empty_enrichment_js()
    for k in JS_ENRICHMENT_KEYS:
        if k in internal and internal[k] is not None:
            js_enr[k] = internal[k]
    # clearance comes from internal/auto-detect
    if js_enr.get("clearance") is None:
        js_enr["clearance"] = internal.get("clearance")
    clearance_detail = _clearance_detail(js_enr.get("clearance")) or _clearance_detail(internal.get("clearance"))
    js_enr["clearance"] = _clearance_to_list(js_enr.get("clearance"))

    # Preserve python metadata losslessly in raw.__hydration__
    hmeta = {
        "schema": "hydration_internal_v1",
        "internal_global_id": base.get("global_id"),
        "internal_uuid": base.get("uuid"),
        "source_metadata": internal.get("source_metadata") if isinstance(internal.get("source_metadata"), dict) else {},
        "unmapped_fields": unmapped,
        "locations_all": internal.get("locations_all") if isinstance(internal.get("locations_all"), list) else [],
        "seen_sources": internal.get("seen_sources") if isinstance(internal.get("seen_sources"), list) else [],
        "derived": internal.get("derived") if isinstance(internal.get("derived"), dict) else {slot: None for slot in ENRICHMENT_DERIVED_SLOTS},
    }
    if clearance_detail is not None:
        hmeta["clearance_detail"] = clearance_detail
    raw_out = _pack_raw_with_meta(base.get("raw"), hmeta)

    # JS identity
    gid = js_global_id(ats_type=base.get("ats_type"), ats_id=base.get("ats_id"), url=base.get("url"))

    out: Dict[str, Any] = {}
    for k in JS_45_KEYS:
        if k == "global_id":
            out[k] = gid
        elif k == "uuid":
            out[k] = None
        elif k == "enrichment":
            out[k] = js_enr
        elif k == "raw":
            out[k] = raw_out
        else:
            out[k] = base.get(k)
    return out


def canonicalize_45_dict(record: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize an arbitrary 45-key dict to JS canonical export shape.

    Preserves Python metadata losslessly in raw.__hydration__.
    """
    rec = dict(record or {})
    base = {k: rec.get(k) for k in CANONICAL_JOB_FIELDS}
    enr_in = rec.get("enrichment") if isinstance(rec.get("enrichment"), dict) else {}

    hmeta = _unpack_meta(rec.get("raw"))
    internal = empty_internal_metadata()
    for k in ("source_metadata", "unmapped_fields", "locations_all", "seen_sources", "derived"):
        if k in hmeta and hmeta[k] is not None:
            internal[k] = hmeta[k]
    for k in ("source_metadata", "unmapped_fields", "locations_all", "seen_sources", "derived"):
        if k in enr_in and enr_in[k] is not None:
            internal[k] = enr_in[k]

    js_enr = empty_enrichment_js()
    for k in JS_ENRICHMENT_KEYS:
        if k in enr_in:
            js_enr[k] = enr_in[k]
    clearance_detail = _clearance_detail(js_enr.get("clearance")) or _clearance_detail(hmeta.get("clearance_detail"))
    js_enr["clearance"] = _clearance_to_list(js_enr.get("clearance"))

    internal_global_id = hmeta.get("internal_global_id") or rec.get("global_id")
    internal_uuid = hmeta.get("internal_uuid") or rec.get("uuid")
    hmeta_out = {
        "schema": "hydration_internal_v1",
        "internal_global_id": internal_global_id,
        "internal_uuid": internal_uuid,
        "source_metadata": internal.get("source_metadata") if isinstance(internal.get("source_metadata"), dict) else {},
        "unmapped_fields": internal.get("unmapped_fields") if isinstance(internal.get("unmapped_fields"), dict) else {},
        "locations_all": internal.get("locations_all") if isinstance(internal.get("locations_all"), list) else [],
        "seen_sources": internal.get("seen_sources") if isinstance(internal.get("seen_sources"), list) else [],
        "derived": internal.get("derived") if isinstance(internal.get("derived"), dict) else {slot: None for slot in ENRICHMENT_DERIVED_SLOTS},
    }
    if clearance_detail is not None:
        hmeta_out["clearance_detail"] = clearance_detail
    raw_out = _pack_raw_with_meta(rec.get("raw"), hmeta_out)
    gid = js_global_id(ats_type=base.get("ats_type"), ats_id=base.get("ats_id"), url=base.get("url"))

    out: Dict[str, Any] = {}
    for k in JS_45_KEYS:
        if k == "global_id":
            out[k] = gid
        elif k == "uuid":
            out[k] = None
        elif k == "enrichment":
            out[k] = js_enr
        elif k == "raw":
            out[k] = raw_out
        else:
            out[k] = base.get(k)
    return out


def validate_canonical_45(record: Dict[str, Any]) -> List[str]:
    """Validate a 45-key dict. Returns problems ([] == valid).

    Cross-checks against hydration_merger.validate_45_keys when importable
    (single source of truth); otherwise runs the local structural check.
    """
    try:
        from jobcrawl.hydration.hydration_merger import validate_45_keys  # type: ignore
        return validate_45_keys(record)
    except ImportError:
        pass
    problems: List[str] = []
    keys = set(record.keys())
    expected = set(CANONICAL_45_KEYS)
    for missing in sorted(expected - keys):
        problems.append(f"missing key: {missing}")
    for extra in sorted(keys - expected):
        problems.append(f"extra key: {extra}")
    enr = record.get("enrichment")
    if not isinstance(enr, dict):
        problems.append("enrichment is not a dict")
    else:
        for sub in ENRICHMENT_SUBFIELDS:
            if sub not in enr:
                problems.append(f"enrichment.{sub} missing")
        # dict-valued subfields deep-merge on hydration; list-valued union-merge.
        for sub in ENRICHMENT_DICT_SUBFIELDS:
            if sub in enr and not isinstance(enr[sub], dict):
                problems.append(f"enrichment.{sub} is not a dict")
        for sub in ENRICHMENT_LIST_SUBFIELDS:
            if sub in enr and not isinstance(enr[sub], list):
                problems.append(f"enrichment.{sub} is not a list")
        derived = enr.get("derived")
        if not isinstance(derived, dict):
            problems.append("enrichment.derived is not a dict")
        else:
            for slot in ENRICHMENT_DERIVED_SLOTS:
                if slot not in derived:
                    problems.append(f"enrichment.derived.{slot} missing")
    return problems