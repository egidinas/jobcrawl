#!/usr/bin/env python3
"""
Deterministic hydration & precedence merger + role-slice pre-triage.

Standalone, offline, dependency-free (stdlib only; imports the 44-column
CanonicalJob contract from adapters/base.py as the single source of truth).
NO network calls, no writes outside the caller's explicit output paths.

---------------------------------------------------------------------------
Source precedence
---------------------------------------------------------------------------
    live_verified_ats (3)  >  eures_ba (2)  >  static_snapshot (1)

A hydration merges an incoming SNAPSHOT (one source) into an existing DB
record whose fields carry per-field provenance. Deterministic field rules:

  * NULL/empty preservation — a NULL/empty incoming value NEVER overwrites a
    non-empty existing value (for any field, any precedence).
  * Additive enrichment — an empty existing field is filled by any non-empty
    incoming value (e.g. a missing country via the `country_code` alias, or a
    net-new direct-ATS URL filling an empty `apply_url`).
  * Precedence conflicts (both non-empty) — the HIGHER-precedence source wins
    ("upgraded"); a LOWER-precedence value is BLOCKED and recorded as a
    conflict (audit). Same precedence: the existing value is kept (idempotent
    re-hydration) EXCEPT `description`, where the longer text wins ("lengthened").
  * Validated fields — `requisition_id`, `source_updated_at`,
    `source_created_at`, `application_deadline`, `description`, `ats_id` and
    the verified `employer_scope` attribution follow the rules above and are
    therefore NEVER overwritten by NULLs or lower-precedence snapshot values.
    Identity fields (`global_id`, `uuid`) are likewise fill-only.

---------------------------------------------------------------------------
45-key CanonicalJob contract
---------------------------------------------------------------------------
Output records carry EXACTLY the 45 keys: the 44 CanonicalJob columns
(43 Stapply columns + `nuts_code`, per adapters.base.CANONICAL_JOB_FIELDS)
plus an `enrichment` object:

    enrichment = {
        "clearance":       None | {"stated": bool, "level": str|None,
                                   "source": str, "basis": str},
        "employer_scope":  None | {"scope": str, "verified_by": str,
                                   "evidence": str|None},
        "posting_scope":   None | {"scope": str, "source": str},
        "fn":              None | str,
        "derived": {            # null-initialized derivation slots
            "is_inferred": None, "seniority": None, "workplace_type": None,
            "isco3": None, "esco_uri": None,
        },
    }

`clearance` is SOURCE-STATED (it records what a source declared, with its
provenance) and merges under the same precedence rules. `derived` slots are
null-initialized here and filled DOWNSTREAM (derivation passes); hydration
preserves any already-derived non-null value and never invents one.

---------------------------------------------------------------------------
role_slice_filter
---------------------------------------------------------------------------
Pre-triage for role-slice candidates (e.g. the 118/422 sets): separates
genuine engineering/R&D roles (avionics, propulsion, space, photonics,
robotics R&D, ...) from industrial service/sales/recruiter noise (e.g.
"Servicetechniker Robotik" — the ROLE is service; "Robotik" is only a domain
word). Genuinely ambiguous titles route to MANUAL_REVIEW, never auto-promoted.
Only `rd_engineering` is promoted; this is a heuristic pre-triage, and the
full scope machinery plugs in later via review.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple, Union
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from jobcrawl.hydration.adapters.base import CANONICAL_JOB_FIELDS, DEFAULT_META_KEY  # 44 columns incl. nuts_code

# ---------------------------------------------------------------------------
# Contract: 45 keys = 44 CanonicalJob columns + enrichment
# ---------------------------------------------------------------------------

CANONICAL_JOB_45_KEYS: Tuple[str, ...] = CANONICAL_JOB_FIELDS + ("enrichment",)

# ---------------------------------------------------------------------------
# Source precedence
# ---------------------------------------------------------------------------

SOURCE_PRECEDENCE: Dict[str, int] = {
    "live_verified_ats": 3,
    "eures_ba": 2,
    "static_snapshot": 1,
}

# Fields explicitly called out as validated (never NULL-overwritten, never
# taken from a lower-precedence source). The general merge rules protect
# EVERY field; this set documents/audits the critical ones.
VALIDATED_FIELDS = frozenset({
    "requisition_id", "source_updated_at", "source_created_at",
    "application_deadline", "description", "ats_id",
    "global_id", "uuid",
})

# Additive snapshot fields that map into the contract (fill-if-empty).
FIELD_ALIASES: Dict[str, str] = {
    "country_code": "country_iso",
    "country": "country_iso",
    "ats": "ats_type",
    "provider": "ats_type",
}

ENRICHMENT_SUBFIELDS = ("clearance", "employer_scope", "posting_scope", "fn",
                        "source_metadata", "unmapped_fields",
                        "locations_all", "seen_sources")
# Dict-valued subfields deep-merge on hydration (union of keys, recursive for
# nested dicts) rather than scalar-replaced.
ENRICHMENT_DICT_SUBFIELDS = ("source_metadata", "unmapped_fields")
# List-valued subfields merge by union (dedup, order-preserving).
ENRICHMENT_LIST_SUBFIELDS = ("locations_all", "seen_sources")
ENRICHMENT_DERIVED_SLOTS = ("is_inferred", "seniority", "workplace_type",
                            "isco3", "esco_uri")

# JS canonical enrichment (export boundary)
JS_ENRICHMENT_KEYS = (
    "employer_scope", "posting_scope", "board", "fn", "f2", "lv",
    "isco_08", "nace_rev21", "sen_band", "clearance", "skill_grounding",
    "rejected_candidates",
)

# Generic URL path segments that are not stable posting identifiers.
_GENERIC_URL_SEGMENTS = frozenset({
    "job", "jobs", "career", "careers", "position", "positions",
    "vacancy", "vacancies", "posting", "postings", "listing", "listings",
    "apply", "apply-now", "join-us", "detail", "details", "opening", "openings",
})


def source_rank(source: str) -> int:
    """Precedence rank of a source name (unknown sources rank lowest+1)."""
    if source not in SOURCE_PRECEDENCE:
        return 0
    return SOURCE_PRECEDENCE[source]


def empty_enrichment() -> Dict[str, Any]:
    """Null-initialized enrichment object (clearance/employer_scope/derived).

    `source_metadata` / `unmapped_fields` are dicts (deep-merged on hydration),
    `locations_all` / `seen_sources` are lists (union-merged on hydration).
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


def empty_record() -> Dict[str, Any]:
    """45-key null-initialized CanonicalJob record."""
    rec: Dict[str, Any] = {k: None for k in CANONICAL_JOB_45_KEYS}
    rec["enrichment"] = empty_enrichment()
    return rec


def _is_empty(value: Any) -> bool:
    """Empty == None, blank string, empty list/dict. 0 / 0.0 / False are NOT empty."""
    if value is None:
        return True
    if isinstance(value, str):
        return value.strip() == ""
    if isinstance(value, (list, dict)):
        return len(value) == 0
    return False


# ---------------------------------------------------------------------------
# Merge result + core merge
# ---------------------------------------------------------------------------


@dataclass
class HydrationResult:
    """Outcome of one hydration merge (full audit trail)."""

    record: Dict[str, Any]                 # exactly 45 keys
    provenance: Dict[str, str]             # field -> source providing current value
    filled: List[str] = field(default_factory=list)        # empty -> enriched
    upgraded: List[str] = field(default_factory=list)      # higher precedence replaced
    lengthened: List[str] = field(default_factory=list)    # same-rank longer description
    conflicts: List[Dict[str, Any]] = field(default_factory=list)
    ignored_keys: List[str] = field(default_factory=list)  # non-contract keys seen

    @property
    def blocked(self) -> List[str]:
        return [c["field"] for c in self.conflicts if c.get("blocked")]


def _merge_scalar(
    field_name: str,
    existing: Any,
    incoming: Any,
    existing_rank: int,
    incoming_rank: int,
) -> Tuple[Any, str, Optional[Dict[str, Any]]]:
    """Merge one scalar field. Returns (value, action, conflict_or_None).

    Actions: "kept" | "filled" | "upgraded" | "lengthened" | "blocked_lower"
             | "blocked_same"
    """
    if _is_empty(incoming):
        return existing, "kept", None                      # NULL never overwrites
    if _is_empty(existing):
        return incoming, "filled", None                    # additive enrichment
    # Both non-empty:
    if incoming_rank > existing_rank:
        return incoming, "upgraded", None
    if incoming_rank < existing_rank:
        return existing, "blocked_lower", {
            "field": field_name, "kept": existing, "rejected": incoming,
            "kept_rank": existing_rank, "rejected_rank": incoming_rank,
            "reason": "lower_precedence_blocked", "blocked": True,
        }
    # Same rank: existing kept, except description -> longer wins.
    if field_name == "description":
        if len(str(incoming)) > len(str(existing)):
            return incoming, "lengthened", None
    return existing, "blocked_same", {
        "field": field_name, "kept": existing, "rejected": incoming,
        "kept_rank": existing_rank, "rejected_rank": incoming_rank,
        "reason": "same_precedence_existing_kept", "blocked": True,
    }


def hydrate_record(
    db_record: Dict[str, Any],
    snapshot: Dict[str, Any],
    *,
    snapshot_source: str = "static_snapshot",
    db_provenance: Optional[Dict[str, str]] = None,
    db_source: str = "static_snapshot",
) -> HydrationResult:
    """Merge `snapshot` (from `snapshot_source`) into `db_record`.

    `db_record` is an existing 45-key record (missing keys are null-filled).
    `db_provenance` maps field -> source for the CURRENT value of each field;
    fields without provenance fall back to `db_source`. The result record has
    EXACTLY the 45 contract keys; non-contract keys on either side are ignored
    and listed in `ignored_keys`.

    Deterministic: same inputs -> same record, provenance, and audit lists.
    """
    snap_rank = source_rank(snapshot_source)
    if snapshot_source not in SOURCE_PRECEDENCE:
        raise ValueError(
            f"unknown snapshot_source {snapshot_source!r}; "
            f"known: {sorted(SOURCE_PRECEDENCE)}"
        )
    db_default_rank = source_rank(db_source)

    result = HydrationResult(record=empty_record(), provenance=dict(db_provenance or {}))

    # --- normalize the snapshot keys through aliases -----------------------
    snap_norm: Dict[str, Any] = {}
    for k, v in (snapshot or {}).items():
        if k == "enrichment":
            continue  # handled separately below (not an "ignored" key)
        mapped = FIELD_ALIASES.get(k, k)
        if mapped in CANONICAL_JOB_45_KEYS and mapped != "enrichment":
            snap_norm[mapped] = v
        else:
            result.ignored_keys.append(f"snapshot:{k}")
    snap_enrichment = snapshot.get("enrichment") if isinstance(snapshot.get("enrichment"), dict) else {}

    # --- seed from the DB record -------------------------------------------
    merged = empty_record()
    for k in CANONICAL_JOB_45_KEYS:
        if k == "enrichment":
            continue
        if k in (db_record or {}):
            merged[k] = db_record[k]
        # else: stays None (null-initialized)
    for k in (db_record or {}):
        if k not in CANONICAL_JOB_45_KEYS:
            result.ignored_keys.append(f"db:{k}")

    db_enrichment = db_record.get("enrichment") if isinstance(db_record.get("enrichment"), dict) else {}

    # --- merge the 44 scalar columns ---------------------------------------
    for k in CANONICAL_JOB_45_KEYS:
        if k == "enrichment":
            continue
        existing = merged.get(k)
        incoming = snap_norm.get(k)
        if k not in snap_norm:
            continue  # snapshot says nothing about this field
        existing_rank = source_rank(result.provenance.get(k, db_source)) if not _is_empty(existing) else db_default_rank
        value, action, conflict = _merge_scalar(k, existing, incoming, existing_rank, snap_rank)
        merged[k] = value
        if conflict:
            result.conflicts.append(conflict)
        if action == "filled":
            result.provenance[k] = snapshot_source
            result.filled.append(k)
        elif action == "upgraded":
            result.provenance[k] = snapshot_source
            result.upgraded.append(k)
        elif action == "lengthened":
            # Same rank, longer text: the value now comes from the snapshot.
            result.provenance[k] = snapshot_source
            result.lengthened.append(k)
        # "kept"/"blocked_*": existing stays authoritative; ensure provenance is credited.
        else:
            if not _is_empty(existing) and k not in result.provenance:
                result.provenance[k] = db_source

    # --- merge enrichment (clearance / employer_scope / derived) -----------
    out_enr = empty_enrichment()
    prov = result.provenance
    for sub in ENRICHMENT_SUBFIELDS + tuple(f"derived.{s}" for s in ENRICHMENT_DERIVED_SLOTS):
        is_derived = sub.startswith("derived.")
        if is_derived:
            slot = sub.split(".", 1)[1]
            existing = (db_enrichment.get("derived") or {}).get(slot) if isinstance(db_enrichment.get("derived"), dict) else None
            incoming = (snap_enrichment.get("derived") or {}).get(slot) if isinstance(snap_enrichment.get("derived"), dict) else None
            snap_has = isinstance(snap_enrichment.get("derived"), dict) and slot in snap_enrichment["derived"]
        else:
            existing = db_enrichment.get(sub)
            incoming = snap_enrichment.get(sub)
            snap_has = sub in snap_enrichment

        if not snap_has:
            # snapshot says nothing about this subfield -> preserve existing
            if is_derived:
                out_enr["derived"][slot] = existing
            else:
                out_enr[sub] = existing
            continue

        # Dict/list subfields: deep/union merge (non-destructive).
        if sub in ENRICHMENT_DICT_SUBFIELDS:
            if _is_empty(incoming):
                value, action = existing, "kept"
            elif _is_empty(existing):
                value, action = (dict(incoming) if isinstance(incoming, dict) else incoming), "filled"
            else:
                value = _deep_merge_dict(existing, incoming)
                action = "kept" if value == existing else "upgraded"
            conflict = None
        elif sub in ENRICHMENT_LIST_SUBFIELDS:
            if _is_empty(incoming):
                value, action = existing, "kept"
            elif _is_empty(existing):
                value, action = (list(incoming) if isinstance(incoming, list) else [incoming]), "filled"
            else:
                value = _union_merge_list(existing, incoming)
                action = "kept" if value == existing else "upgraded"
            conflict = None
        else:
            existing_rank = source_rank(prov.get(f"enrichment.{sub}", db_source)) if not _is_empty(existing) else db_default_rank
            value, action, conflict = _merge_scalar(f"enrichment.{sub}", existing, incoming,
                                                    existing_rank, snap_rank)

        if conflict:
            result.conflicts.append(conflict)
        if action == "filled":
            prov[f"enrichment.{sub}"] = snapshot_source
            result.filled.append(f"enrichment.{sub}")
        elif action in ("upgraded", "lengthened"):
            prov[f"enrichment.{sub}"] = snapshot_source
            (result.upgraded if action == "upgraded" else result.lengthened).append(f"enrichment.{sub}")
        else:
            if not _is_empty(value) and f"enrichment.{sub}" not in prov:
                prov[f"enrichment.{sub}"] = db_source

        if is_derived:
            out_enr["derived"][slot] = value
        else:
            out_enr[sub] = value

    # Preserve DB derived slots the snapshot never mentioned (already handled
    # above), and guarantee every derived slot exists (null-initialized).
    for slot in ENRICHMENT_DERIVED_SLOTS:
        if slot not in out_enr["derived"]:
            out_enr["derived"][slot] = (db_enrichment.get("derived") or {}).get(slot) if isinstance(db_enrichment.get("derived"), dict) else None

    merged["enrichment"] = out_enr
    result.record = merged
    return result


def validate_45_keys(record: Dict[str, Any]) -> List[str]:
    """Validate a record against the 45-key contract. Returns problems ([] == valid)."""
    problems: List[str] = []
    keys = set(record.keys())
    expected = set(CANONICAL_JOB_45_KEYS)
    for missing in sorted(expected - keys):
        problems.append(f"missing key: {missing}")
    for extra in sorted(keys - expected):
        problems.append(f"extra key: {extra}")
    enr = record.get("enrichment")
    if not isinstance(enr, dict):
        problems.append("enrichment is not a dict")
        return problems

    # Accept JS-shaped enrichment (canonical export boundary) or rich internal shape.
    if all(k in enr for k in JS_ENRICHMENT_KEYS) and not any(k in enr for k in ("source_metadata", "unmapped_fields", "derived")):
        for sub in JS_ENRICHMENT_KEYS:
            if sub not in enr:
                problems.append(f"enrichment.{sub} missing")
        return problems

    # Rich/internal shape (legacy + merge-internal)
    for sub in ENRICHMENT_SUBFIELDS:
        if sub not in enr:
            problems.append(f"enrichment.{sub} missing")
    derived = enr.get("derived")
    if not isinstance(derived, dict):
        problems.append("enrichment.derived is not a dict")
    else:
        for slot in ENRICHMENT_DERIVED_SLOTS:
            if slot not in derived:
                problems.append(f"enrichment.derived.{slot} missing")
    return problems


def _unpack_meta_from_raw(raw: Any) -> Dict[str, Any]:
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


def normalize_legacy_record(record: Dict[str, Any]) -> Dict[str, Any]:
    """Backfill missing contract keys/enrichment subkeys without overwriting existing values.

    Used for legacy prior snapshots (e.g. Stapply rows with empty `{}` enrichment)
    so they can be merged/retained without silent drops. Also lifts raw.__hydration__
    metadata (unmapped_fields/source_metadata/etc.) so merge/export preserve them.
    """
    out: Dict[str, Any] = dict(record or {})
    for k in CANONICAL_JOB_45_KEYS:
        if k == "enrichment":
            continue
        if k not in out:
            out[k] = None
    enr_in = out.get("enrichment")
    if not isinstance(enr_in, dict):
        enr_in = {}
    enr = empty_enrichment()
    # Preserve any existing enrichment values; backfill missing subkeys.
    for sub in ENRICHMENT_SUBFIELDS:
        if sub in enr_in:
            enr[sub] = enr_in[sub]
    # derived: backfill missing slots without overwriting existing ones
    derived_in = enr_in.get("derived")
    if isinstance(derived_in, dict):
        for slot in ENRICHMENT_DERIVED_SLOTS:
            if slot in derived_in:
                enr["derived"][slot] = derived_in[slot]

    # Lift metadata from raw.__hydration__ (JS export boundary stores it there).
    hmeta = _unpack_meta_from_raw(out.get("raw"))
    if hmeta:
        if isinstance(hmeta.get("unmapped_fields"), dict) and hmeta.get("unmapped_fields"):
            base = enr.get("unmapped_fields") if isinstance(enr.get("unmapped_fields"), dict) else {}
            merged = dict(base)
            for k, v in hmeta["unmapped_fields"].items():
                merged.setdefault(k, v)
            enr["unmapped_fields"] = merged
        if isinstance(hmeta.get("source_metadata"), dict) and hmeta.get("source_metadata"):
            base = enr.get("source_metadata") if isinstance(enr.get("source_metadata"), dict) else {}
            merged = dict(base)
            for k, v in hmeta["source_metadata"].items():
                merged.setdefault(k, v)
            enr["source_metadata"] = merged
        for list_key in ("locations_all", "seen_sources"):
            if isinstance(hmeta.get(list_key), list) and hmeta.get(list_key):
                existing = enr.get(list_key) if isinstance(enr.get(list_key), list) else []
                seen = set()
                out_list = []
                for item in list(existing) + list(hmeta[list_key]):
                    try:
                        sig = json.dumps(item, ensure_ascii=False, sort_keys=True)
                    except Exception:
                        sig = str(item)
                    if sig in seen:
                        continue
                    seen.add(sig)
                    out_list.append(item)
                enr[list_key] = out_list
        if isinstance(hmeta.get("derived"), dict):
            d = enr.get("derived") if isinstance(enr.get("derived"), dict) else {}
            d = dict(d)
            for slot in ENRICHMENT_DERIVED_SLOTS:
                if d.get(slot) is None and hmeta["derived"].get(slot) is not None:
                    d[slot] = hmeta["derived"][slot]
            enr["derived"] = d

    # preserve unknown legacy keys inside source_metadata._legacy (non-destructive)
    unknown = {k: v for k, v in enr_in.items() if k not in set(ENRICHMENT_SUBFIELDS) | {"derived"}}
    if unknown:
        sm = enr.get("source_metadata")
        if not isinstance(sm, dict):
            sm = {}
        legacy = sm.get("_legacy_enrichment")
        if not isinstance(legacy, dict):
            legacy = {}
        for k, v in unknown.items():
            legacy.setdefault(k, v)
        sm = dict(sm)
        sm["_legacy_enrichment"] = legacy
        enr["source_metadata"] = sm
    out["enrichment"] = enr
    return out



# ---------------------------------------------------------------------------
# Deep-merge / union-merge helpers (enrichment subfields)
# ---------------------------------------------------------------------------

def _deep_merge_dict(existing: Any, incoming: Any) -> Any:
    """Deep-merge two dict-like values (union of keys, recursive for dicts).

    Existing non-null/non-empty scalar values win over incoming when both are
    present at the same leaf (non-destructive). Incoming fills missing keys.
    """
    if not isinstance(existing, dict):
        existing = {}
    if not isinstance(incoming, dict):
        incoming = {}
    out: Dict[str, Any] = dict(existing)
    for k, in_v in incoming.items():
        if k not in out or _is_empty(out.get(k)):
            out[k] = in_v
            continue
        ex_v = out[k]
        if isinstance(ex_v, dict) and isinstance(in_v, dict):
            out[k] = _deep_merge_dict(ex_v, in_v)
        else:
            # keep existing non-empty leaf (non-destructive)
            out[k] = ex_v
    return out


def _union_merge_list(existing: Any, incoming: Any) -> List[Any]:
    """Union-merge two lists: dedup, order-preserving (existing first)."""
    def _items(v: Any) -> List[Any]:
        if isinstance(v, list):
            return v
        if v is None:
            return []
        return [v]
    out: List[Any] = []
    seen: set = set()
    for item in _items(existing) + _items(incoming):
        # Use JSON-stable key for dict/list dedup; otherwise repr/value.
        try:
            key = json.dumps(item, sort_keys=True, ensure_ascii=False)
        except Exception:
            key = repr(item)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


# ---------------------------------------------------------------------------
# Record matching (Tier-1 fallback + Tier-2 cross-aggregator bridge)
# ---------------------------------------------------------------------------

_TRACKING_PARAMS = frozenset({
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "gclid", "fbclid", "mc_cid", "mc_eid", "ref", "source",
})


def canonicalize_posting_url(url: Any) -> Optional[str]:
    """Canonicalize a posting URL for deterministic matching."""
    if not isinstance(url, str) or not url.strip():
        return None
    s = url.strip()
    try:
        parts = urlsplit(s)
    except Exception:
        return s.lower().rstrip("/") or None
    scheme = (parts.scheme or "https").lower()
    netloc = (parts.netloc or "").lower()
    if not netloc and not parts.path:
        return None
    if netloc.endswith(":443") and scheme == "https":
        netloc = netloc[:-4]
    if netloc.endswith(":80") and scheme == "http":
        netloc = netloc[:-3]
    path = re.sub(r"/+", "/", parts.path or "")
    path = path.rstrip("/") or "/"
    q = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
         if k.lower() not in _TRACKING_PARAMS]
    q.sort()
    query = urlencode(q, doseq=True)
    return urlunsplit((scheme, netloc, path, query, ""))


def _normalize_title_for_match(title: Any) -> str:
    """Lowercase, strip gender tags, fold umlauts, alnum+spaces only."""
    if not isinstance(title, str):
        return ""
    t = title.lower()
    t = re.sub(
        r"\(\s*(?:m|w|d|x|f|divers|diverse|all|mwf|dmw|mdw|wmd|fmd|dw|wd)\s*"
        r"(?:[/,]\s*(?:m|w|d|x|f|divers|diverse|all|mwf|dmw|mdw|wmd|fmd|dw|wd))*\s*\)",
        " ", t, flags=re.I,
    )
    t = t.translate(str.maketrans({"ä": "a", "ö": "o", "ü": "u", "ß": "ss"}))
    t = t.replace("&", " ")
    t = re.sub(r"[^a-z0-9]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def normalize_title_stem(title: Any) -> str:
    """Normalized title stem for Tier-2 bridge matching (deterministic)."""
    t = _normalize_title_for_match(title)
    if not t:
        return ""
    drop = frozenset({"m", "w", "d", "x", "f", "mw", "mwd", "fmd", "gn", "all",
                      "gender", "the", "a", "an", "in", "for", "und", "oder"})
    toks = [tok for tok in t.split() if len(tok) >= 2 and tok not in drop]
    return " ".join(toks).strip()


def _norm_req(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, str):
        s = value.strip()
        return s or None
    s = str(value).strip()
    return s or None


def distinct_non_null_requisition_ids(a: Dict[str, Any], b: Dict[str, Any]) -> bool:
    """True when both records carry distinct non-null requisition_id values."""
    ra = _norm_req(a.get("requisition_id"))
    rb = _norm_req(b.get("requisition_id"))
    return ra is not None and rb is not None and ra != rb


def _get_str(record: Dict[str, Any], key: str) -> Optional[str]:
    v = record.get(key)
    if isinstance(v, str) and v.strip():
        return v.strip()
    return None


def canonical_employer_id(record: Dict[str, Any]) -> Optional[str]:
    """Best-effort canonical employer id for matching."""
    for key in ("canonical_employer_id", "employer_id", "company_id"):
        v = _get_str(record, key)
        if v:
            return v.lower()
    # Check enrichment.source_metadata for an explicit canonical id.
    enr = record.get("enrichment")
    if isinstance(enr, dict):
        sm = enr.get("source_metadata")
        if isinstance(sm, dict):
            for key in ("canonical_employer_id", "employer_id", "company_id"):
                v = sm.get(key)
                if isinstance(v, str) and v.strip():
                    return v.strip().lower()
    # Fallback: normalized company name.
    v = _get_str(record, "company")
    if v:
        norm = re.sub(r"[^a-z0-9]+", " ", v.lower()).strip()
        return norm or None
    return None


def _board_from_record(record: Dict[str, Any]) -> Optional[str]:
    gid = _get_str(record, "global_id")
    if gid:
        parts = gid.split(":")
        # personio:<board>:<id>
        if len(parts) >= 3:
            return parts[1].lower()
    for u in _record_urls(record):
        try:
            host = urlsplit(u).hostname
        except Exception:
            host = None
        if host:
            return host.lower().removeprefix("www.")
    return None


def _record_urls(record: Dict[str, Any]) -> List[str]:
    urls: List[str] = []
    for key in ("url", "apply_url", "source_url"):
        v = canonicalize_posting_url(record.get(key))
        if v and v not in urls:
            urls.append(v)
    return urls


def _nuts_or_city(record: Dict[str, Any]) -> Optional[str]:
    for key in ("nuts_code", "location", "city"):
        v = _get_str(record, key)
        if v:
            return v.lower()
    return None


def _parse_ts(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _within_active_window(a: Dict[str, Any], b: Dict[str, Any], *, active_window_days: int = 45) -> bool:
    """True when records are considered within the same active window.

    If timestamps are missing/unparseable, default to True (do not block a
    plausible bridge on missing metadata).
    """
    keys = ("source_updated_at", "posted_at", "fetched_at", "source_created_at")
    ta = next((_parse_ts(a.get(k)) for k in keys if _parse_ts(a.get(k)) is not None), None)
    tb = next((_parse_ts(b.get(k)) for k in keys if _parse_ts(b.get(k)) is not None), None)
    if ta is None or tb is None:
        return True
    return abs((ta - tb).total_seconds()) <= active_window_days * 86400


def match_tier1(existing: Dict[str, Any], incoming: Dict[str, Any]) -> Optional[str]:
    """Tier-1 fallback matching.

    Match on global_id, then (ats_type, ats_id), then canonicalized posting URL,
    then (canonical_employer_id, requisition_id). Strictly blocks the
    (canonical_employer_id, requisition_id) fallback (and weaker matches) when
    both sides have distinct non-null requisition_id values (R1 != R2).
    """
    req_conflict = distinct_non_null_requisition_ids(existing, incoming)

    eg = _get_str(existing, "global_id")
    ig = _get_str(incoming, "global_id")
    if eg and ig and eg == ig:
        return "global_id"

    eat = _get_str(existing, "ats_type")
    iat = _get_str(incoming, "ats_type")
    ea = _get_str(existing, "ats_id")
    ia = _get_str(incoming, "ats_id")
    if eat and iat and ea and ia and eat.lower() == iat.lower() and ea == ia:
        # Scoped ATS IDs are tenant-scoped; require same board/host to avoid cross-tenant false merge.
        scoped = {"avature","bamboohr","beisen","cornerstone","eightfold","icims","jobvite","personio","phenom","successfactors","taleo"}
        if eat.lower() in scoped:
            eb = _board_from_record(existing)
            ib = _board_from_record(incoming)
            if eb and ib and eb == ib:
                return "ats_type_ats_id"
            # fall through
        else:
            return "ats_type_ats_id"

    # Requisition-based conflict blocks URL/weak matches (recycled URLs, etc.).
    if req_conflict:
        return None

    e_urls = set(_record_urls(existing))
    i_urls = set(_record_urls(incoming))
    if e_urls and i_urls and (e_urls & i_urls):
        return "canonical_url"

    er = _norm_req(existing.get("requisition_id"))
    ir = _norm_req(incoming.get("requisition_id"))
    ec = canonical_employer_id(existing)
    ic = canonical_employer_id(incoming)
    if er and ir and er == ir and ec and ic and ec == ic:
        return "canonical_employer_id_requisition_id"
    return None


def match_tier2_bridge(existing: Dict[str, Any], incoming: Dict[str, Any], *, active_window_days: int = 45) -> Optional[str]:
    """Tier-2 cross-aggregator bridge.

    Used when one side lacks requisition_id (e.g. EURES/BA <-> direct ATS).
    Matches on (canonical_employer_id, normalized_title_stem, nuts_code_or_city)
    within an active window.
    """
    if distinct_non_null_requisition_ids(existing, incoming):
        return None
    er = _norm_req(existing.get("requisition_id"))
    ir = _norm_req(incoming.get("requisition_id"))
    # Bridge only when one side lacks requisition_id.
    if er and ir:
        return None
    if not _within_active_window(existing, incoming, active_window_days=active_window_days):
        return None

    ec = canonical_employer_id(existing)
    ic = canonical_employer_id(incoming)
    et = normalize_title_stem(existing.get("title"))
    it = normalize_title_stem(incoming.get("title"))
    el = _nuts_or_city(existing)
    il = _nuts_or_city(incoming)
    if ec and ic and ec == ic and et and it and et == it and el and il and el == il:
        return "employer_title_location_bridge"
    return None


def find_matching_record(
    db_records: List[Dict[str, Any]],
    snapshot: Dict[str, Any],
    *,
    active_window_days: int = 45,
) -> Tuple[Optional[int], Optional[str]]:
    """Find the best matching DB record index for a snapshot.

    Returns (index, reason) or (None, None).
    Tier-1 is tried first across all records; Tier-2 bridge is tried only when
    Tier-1 yields no match.
    """
    for i, rec in enumerate(db_records):
        reason = match_tier1(rec, snapshot)
        if reason:
            return i, reason
    for i, rec in enumerate(db_records):
        reason = match_tier2_bridge(rec, snapshot, active_window_days=active_window_days)
        if reason:
            return i, reason
    return None, None


def hydrate_records(
    db_records: List[Dict[str, Any]],
    snapshots: List[Dict[str, Any]],
    *,
    snapshot_source: str = "static_snapshot",
    db_source: str = "static_snapshot",
    db_provenance: Optional[List[Dict[str, str]]] = None,
    active_window_days: int = 45,
) -> Dict[str, Any]:
    """Hydrate/merge snapshots into a DB record list (deterministic).

    Uses Tier-1 fallback matching then Tier-2 cross-aggregator bridge.
    Unmatched snapshots are appended as new 45-key records.
    `db_provenance` (optional) is a per-record provenance list aligned with
    `db_records`; missing entries default to empty.
    """
    out = [dict(r) for r in db_records]
    provenance: List[Dict[str, str]] = [dict(p) for p in (db_provenance or [])]
    while len(provenance) < len(out):
        provenance.append({})
    results: List[Dict[str, Any]] = []
    for snap in snapshots:
        idx, reason = find_matching_record(out, snap, active_window_days=active_window_days)
        if idx is None:
            new_rec = empty_record()
            # seed via hydration from empty
            res = hydrate_record(new_rec, snap, snapshot_source=snapshot_source, db_provenance={}, db_source=db_source)
            out.append(res.record)
            provenance.append(res.provenance)
            results.append({"action": "inserted", "match": None, "index": len(out) - 1,
                            "filled": res.filled, "upgraded": res.upgraded, "conflicts": res.conflicts})
        else:
            res = hydrate_record(out[idx], snap, snapshot_source=snapshot_source,
                                 db_provenance=provenance[idx], db_source=db_source)
            out[idx] = res.record
            provenance[idx] = res.provenance
            results.append({"action": "merged", "match": reason, "index": idx,
                            "filled": res.filled, "upgraded": res.upgraded, "conflicts": res.conflicts})
    return {"records": out, "provenance": provenance, "results": results}
# ---------------------------------------------------------------------------
# Role-slice pre-triage
# ---------------------------------------------------------------------------

ROLE_RD_ENGINEERING = "rd_engineering"        # auto-promoted (the only promotion)
ROLE_INDUSTRIAL_NOISE = "industrial_noise"    # service/sales/recruiter noise
ROLE_MANUAL_REVIEW = "manual_review"          # ambiguous -> flagged, never promoted
ROLE_OUT_OF_SLICE = "out_of_slice"            # no signals at all

# Role words that mark a genuine engineering/R&D position.
_RD_ROLE_SIGNALS: Tuple[str, ...] = (
    "entwickler", "entwicklerin", "entwicklungsingenieur", "engineer", "ingenieur",
    "ingenieurin", "rnd", "f&e", "fu&e", "forschung", "research", "wissenschaftlich",
    "wissenschaftler", "wissenschaftlerin", "physiker", "chemiker", "phd", "doktor",
    "konstruktion", "konstrukteur", "datenwissenschaftler", "architekt", "architect",
    "verfahrenstechnik", "verfahrensingenieur", "hochschullehr",
)

# Domain words (avionics/propulsion/space/photonics/robotics/...): a domain word
# ALONE does not make a title R&D — it marks ambiguity (manual review).
_RD_DOMAIN_SIGNALS: Tuple[str, ...] = (
    "avionik", "avionics", "antrieb", "antriebe", "propulsion", "weltraum",
    "raumfahrt", "raumfahrts", "satellit", "satellite", "spacecraft", "photonik",
    "photonics", "robotik", "robotics", "radar", "sensorik", "quantum", "quanten",
    "luftfahrt", "aerospace", "mikroelektronik", "halbleiter", "laser", "optik",
    "automatisierung", "bahntechnik", "fernwerk", "werkstoff", "verbundwerkstoff",
)

# Industrial service / sales / recruiter noise role words.
_NOISE_SIGNALS: Tuple[str, ...] = (
    # service
    "servicetechniker", "servicemonteur", "servicefahrer", "servicepartner",
    "service technician", "service engineer", "service advisor", "serviceberater",
    "field service", "field technician", "instandhaltungstechniker",
    # sales
    "verkaufer", "verkauferin", "vertrieb", "sales", "account manager",
    "ausenverkauf", "handelsvertreter", "außendienst" , "aussendienst",
    # recruiter / HR
    "recruiter", "recruiting", "talent acquisition", "talent advisor",
    "personalberater", "personalberatung", "personalsachbearbeiter",
    "human resources",
    # student / temp labor
    "werkstudent", "working student", "aushilfe",
)

_GENDER_TAG_RE = re.compile(
    r"\(\s*(?:m|w|d|x|f|divers|diverse|all|mwf|dmw|mdw|wmd|fmd|dw|wd)\s*"
    r"(?:[/,]\s*(?:m|w|d|x|f|divers|diverse|all|mwf|dmw|mdw|wmd|fmd|dw|wd))*\s*\)",
    re.I,
)
_UMLAUT_FOLD = str.maketrans({"ä": "a", "ö": "o", "ü": "u", "ß": "ss",
                              "Ä": "a", "Ö": "o", "Ü": "u"})


def normalize_title_for_slice(title: str) -> str:
    """Lowercase, strip gender tags, fold umlauts, drop '&', alnum+spaces only."""
    t = (title or "").lower()
    t = _GENDER_TAG_RE.sub(" ", t)
    t = t.translate(_UMLAUT_FOLD)
    t = t.replace("&", "")
    t = re.sub(r"[^a-z0-9]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def _has_signal(normalized: str, signals: Iterable[str]) -> bool:
    for sig in signals:
        s = sig.lower()
        if len(s) < 4:
            # short signals ("fe", "rnd") match on word boundaries only
            if re.search(rf"(?<![a-z0-9]){re.escape(s)}(?![a-z0-9])", normalized):
                return True
        elif s in normalized:
            return True
    return False


def classify_role_slice(title: str) -> str:
    """Classify one title into the role-slice buckets (heuristic pre-triage).

      * noise + role words   -> manual_review   (mixed signals, e.g. "Entwickler
                                & Service Technician Robotik")
      * noise only           -> industrial_noise (e.g. "Servicetechniker Robotik":
                                the ROLE is service; "Robotik" is only a domain word)
      * role words only      -> rd_engineering   (e.g. "Robotik-Entwickler (m/w/d)",
                                "Avionics Engineer")  — the ONLY promoted bucket
      * domain words only    -> manual_review   (role unclear; never auto-promoted)
      * no signals           -> out_of_slice
    """
    t = normalize_title_for_slice(title)
    if not t:
        return ROLE_OUT_OF_SLICE
    has_role = _has_signal(t, _RD_ROLE_SIGNALS)
    has_domain = _has_signal(t, _RD_DOMAIN_SIGNALS)
    has_noise = _has_signal(t, _NOISE_SIGNALS)
    if has_noise and has_role:
        return ROLE_MANUAL_REVIEW
    if has_noise:
        return ROLE_INDUSTRIAL_NOISE
    if has_role:
        return ROLE_RD_ENGINEERING
    if has_domain:
        return ROLE_MANUAL_REVIEW
    return ROLE_OUT_OF_SLICE


def role_slice_filter(
    items: Iterable[Union[str, Dict[str, Any]]],
    *,
    title_key: str = "title",
) -> Dict[str, Any]:
    """Classify a batch of titles (or record dicts) for the role slice.

    Returns {"results": [...], "counts": {...}, "promoted": [...]}. Only
    `rd_engineering` items are promoted; ambiguous items land in
    `manual_review` for human review. Counts are reported per bucket (the
    118/422 candidate-set sizes are data context, not hardcoded here).
    """
    results: List[Dict[str, Any]] = []
    counts = {ROLE_RD_ENGINEERING: 0, ROLE_INDUSTRIAL_NOISE: 0,
              ROLE_MANUAL_REVIEW: 0, ROLE_OUT_OF_SLICE: 0}
    for item in items:
        title = item if isinstance(item, str) else str(item.get(title_key) or "")
        cls = classify_role_slice(title)
        counts[cls] += 1
        results.append({
            "title": title,
            "role_slice": cls,
            "promote": cls == ROLE_RD_ENGINEERING,
            "manual_review": cls == ROLE_MANUAL_REVIEW,
        })
    return {
        "results": results,
        "counts": counts,
        "promoted": [r for r in results if r["promote"]],
    }