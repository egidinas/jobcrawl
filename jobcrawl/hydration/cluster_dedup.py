#!/usr/bin/env python3
"""Non-destructive 4-tier medallion deduplication.

Separates immutable job_sightings from reversible canonical_clusters.
Additive module for scale_dedup_v2. Stdlib only.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Protocol, Sequence, Tuple

from jobcrawl.hydration.adapters.base import DEFAULT_META_KEY
from jobcrawl.hydration.adapters.canonical45 import _clearance_to_list as _canonical_clearance_to_list
from jobcrawl.hydration.boilerplate import EmployerBoilerplateModel, compute_content_hash, normalize_text_for_hash


# ---------------------------------------------------------------------------
# Source authority (lower = higher authority)
# ---------------------------------------------------------------------------

DIRECT_ATS_PROVIDERS = {
    "workday", "greenhouse", "lever", "ashby", "personio", "sap_hr_cloud",
    "smartrecruiters", "softgarden", "teamtailor", "recruitee", "bamboohr",
    "rippling", "icims", "breezy", "workable", "join_com", "varbi", "reachmee",
    # C1/C2 direct ATS providers (common names)
    "successfactors", "taleo", "avature", "oracle_cloud", "cornerstone", "mhm",
    "csod", "jobvite", "phenom", "eightfold", "smartrecruiters_global", "dayforce",
    "dover", "fountain", "pinpoint", "recruitee_v2", "bullhorn",
}

CAREER_SITE_PROVIDERS = {"career_site", "jsonld_fallback"}
PUBLIC_INSTITUTIONAL_PROVIDERS = {"eures"}


def source_authority_rank(provider: str) -> int:
    p = (provider or "").strip().lower()
    if p in CAREER_SITE_PROVIDERS:
        return 20
    if p in PUBLIC_INSTITUTIONAL_PROVIDERS:
        return 30
    if p in {"static_snapshot", "agency", "unknown", ""}:
        return 40
    # direct ATS default (including all C1/C2 direct ATS providers)
    if p in DIRECT_ATS_PROVIDERS or p.startswith("ats_") or p.endswith("_ats"):
        return 10
    # heuristic: known direct-ish providers not enumerated
    # treat unknown-but-not-aggregator as direct ATS unless clearly aggregator
    if "agency" in p or "aggregat" in p or "snapshot" in p:
        return 40
    return 10


SOURCE_AUTHORITY_RANK = {
    # explicit examples
    "workday": 10, "greenhouse": 10, "lever": 10, "ashby": 10, "personio": 10,
    "sap_hr_cloud": 10, "smartrecruiters": 10, "softgarden": 10, "teamtailor": 10,
    "recruitee": 10, "bamboohr": 10, "rippling": 10, "icims": 10, "breezy": 10,
    "workable": 10, "join_com": 10, "varbi": 10, "reachmee": 10,
    "career_site": 20, "jsonld_fallback": 20,
    "eures": 30,
    "static_snapshot": 40, "agency": 40, "unknown": 40,
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    v = str(value).strip()
    if not v:
        return None
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        # try date only
        try:
            dt = datetime.strptime(v[:10], "%Y-%m-%d")
        except Exception:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _norm_space(s: Optional[str]) -> str:
    return re.sub(r"\s+", " ", str(s or "")).strip()


def _norm_city(location: Optional[str]) -> str:
    # simple city/location normalizer for blocking
    s = normalize_text_for_hash(location)
    # remove common country suffix noise
    s = re.sub(r"\b(germany|deutschland|austria|osterreich|oesterreich|switzerland|schweiz|united states|usa|uk)\b", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _normalize_employer_key(name: Optional[str]) -> str:
    s = normalize_text_for_hash(name)
    s = re.sub(r"\b(gmbh|ag|se|kg|ohg|mbh|co kg|inc|llc|ltd|limited|corp|corporation|group|holding|holdings|the)\b", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" -")
    return s


# Explicit id parameters (?reqId=..., /job_id/...): the token that follows is the id.
_REQ_ID_RE = re.compile(r"(?:req(?:uisition)?[_-]?id[=/]|job[_-]?id[=/]|position[_-]?id[=/]|opening[_-]?id[=/])(?P<id>[A-Za-z0-9_-]{2,})", re.I)
# A job page path (/job/<location>/<title>_R-12345, /jobs/12345): only its LAST segment can carry the requisition id, and only
# as an id-shaped token. The segments before it are location / category names ("Munich"), shared by many different postings.
_JOB_PATH_RE = re.compile(r"/jobs?/(?P<tail>[^?#]+)", re.I)
_REQ_TOKEN_RE = re.compile(r"(?:^|[_\-])(?P<id>(?:jr|req|r)[_\-]?\d{3,}|\d{4,})$", re.I)
_NUMERIC_RE = re.compile(r"(\d{4,})")


def extract_external_req_id(*, ats_id: Optional[str] = None, url: Optional[str] = None, apply_url: Optional[str] = None) -> Optional[str]:
    # Prefer explicit URL pattern like /de/job/1149920
    for candidate in (url, apply_url):
        if not candidate:
            continue
        m = _REQ_ID_RE.search(str(candidate))
        if m:
            return m.group("id").strip().lower()
        jp = _JOB_PATH_RE.search(str(candidate))
        if jp:
            tail = [x for x in jp.group("tail").split("/") if x]
            if tail:
                tm = _REQ_TOKEN_RE.search(tail[-1])
                if tm:
                    return tm.group("id").strip().lower()
        # path segments with numeric id
        segs = [s for s in re.split(r"[/?#=&]", str(candidate)) if s]
        for seg in reversed(segs):
            if re.fullmatch(r"\d{4,}", seg):
                return seg
    # fallback to numeric stem from ats_id
    if ats_id:
        nums = _NUMERIC_RE.findall(str(ats_id))
        if nums:
            return nums[-1]   # the tail run: "2024-Engineer_R-12345" is 12345, not 2024
        s = str(ats_id).strip()
        if s:
            return s.lower()
    return None


def _sha256_text(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def _clearance_to_list(value: Any) -> Optional[List[str]]:
    """Same normalization as the exporter (list[str] | None, never []): one implementation, no drift from 1491b27."""
    return _canonical_clearance_to_list(value)


def merge_clearance(*values: Any) -> Optional[List[str]]:
    merged: List[str] = []
    seen = set()
    for v in values:
        items = _clearance_to_list(v)
        if not items:
            continue
        for item in items:
            if item not in seen:
                seen.add(item)
                merged.append(item)
    return sorted(set(merged)) or None


def _is_nonempty(v: Any) -> bool:
    if v is None:
        return False
    if isinstance(v, str):
        return v.strip() != ""
    if isinstance(v, (list, dict, tuple, set)):
        return len(v) > 0
    return True


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------

def _safe_get(d: Dict[str, Any], *keys: str, default: Any = None) -> Any:
    cur: Any = d
    for k in keys:
        if not isinstance(cur, dict):
            return default
        cur = cur.get(k)
    return default if cur is None else cur


@dataclass
class SightingRecord:
    sighting_id: str
    provider: str
    board_key: str
    global_id: str
    source_tier_tag: str
    authority_rank: int
    canonical_employer_key: str
    country_iso: Optional[str]
    city_norm: str
    title_norm: str
    desc_norm: str
    desc_stripped_norm: str
    external_req_id: Optional[str]
    ats_id: Optional[str]
    url: Optional[str]
    apply_url: Optional[str]
    content_hash: str
    first_seen_at: str
    last_seen_at: str
    closed_at: Optional[str]
    is_active: bool
    is_agency_or_aggregator: bool
    row: Dict[str, Any]  # canonical 45-key record (working copy)

    @property
    def location_compatible_key(self) -> str:
        return self.city_norm


@dataclass
class ClusterMember:
    canonical_cluster_id: str
    sighting_id: str
    match_tier: str
    match_score: Optional[float]
    link_type: str  # primary|duplicate|syndicated_copy_of|repost
    is_primary: bool


@dataclass
class ClusterRecord:
    canonical_cluster_id: str
    primary_sighting_id: str
    sighting_ids: List[str] = field(default_factory=list)
    match_tiers: List[str] = field(default_factory=list)
    first_seen_at: Optional[str] = None
    last_seen_at: Optional[str] = None
    closed_at: Optional[str] = None
    is_active: bool = True
    repost_of_cluster_id: Optional[str] = None


class SemanticMatcher(Protocol):
    def similarity(self, a: SightingRecord, b: SightingRecord) -> float: ...


class TokenSyndicationMatcher:
    """Stdlib default: shared rare-token + req-ID overlap for agency/aggregator copies."""

    def __init__(self, min_shared_tokens: int = 3, min_score: float = 0.35):
        self.min_shared_tokens = min_shared_tokens
        self.min_score = min_score

    def _tokens(self, s: SightingRecord) -> set[str]:
        text = f"{s.title_norm} {s.desc_stripped_norm}"
        toks = set(re.findall(r"[a-z0-9äöüß]{3,}", text.lower()))
        # drop very common tokens
        stop = {"und","der","die","das","mit","fur","für","the","and","you","your","our","wir","sie","bei","eine","einer","einem","ein","den","dem","des","ist","sind","auf","als","von","oder","zum","zur","im","in","an","to","of","for","with"}
        return {t for t in toks if t not in stop}

    def similarity(self, a: SightingRecord, b: SightingRecord) -> float:
        if not (a.is_agency_or_aggregator or b.is_agency_or_aggregator):
            return 0.0
        # req-id overlap is a strong syndication clue
        if a.external_req_id and b.external_req_id and a.external_req_id == b.external_req_id:
            return 1.0
        ta, tb = self._tokens(a), self._tokens(b)
        if not ta or not tb:
            return 0.0
        shared = ta & tb
        if len(shared) < self.min_shared_tokens:
            return 0.0
        score = len(shared) / max(1, min(len(ta), len(tb)))
        return score


# ---------------------------------------------------------------------------
# MinHash / LSH
# ---------------------------------------------------------------------------

M61 = (1 << 61) - 1
_M61_MASK = M61


def _m61(x: int) -> int:
    # fast modulo for 2^61-1
    x = (x & M61) + (x >> 61)
    if x >= M61:
        x -= M61
    return x


def _blake64(s: str) -> int:
    return int.from_bytes(hashlib.blake2b(s.encode("utf-8"), digest_size=8).digest(), "big")


def _word_tokens(text: str) -> List[str]:
    return re.findall(r"[a-z0-9äöüß]+", (text or "").lower(), flags=re.UNICODE)


def shingles_for_text(text: str) -> Tuple[set[str], str]:
    """Return (shingles, mode). mode in {'word5','char4','skip'}."""
    norm = normalize_text_for_hash(text)
    if len(norm) < 40:
        return set(), "skip"
    toks = _word_tokens(norm)
    if len(toks) >= 15:
        n = 5
        if len(toks) < n:
            return set(toks), "word5"
        return {" ".join(toks[i:i+n]) for i in range(len(toks) - n + 1)}, "word5"
    # fallback to 4-char shingles
    s = norm.replace(" ", "")
    if len(s) < 4:
        return set(), "skip"
    return {s[i:i+4] for i in range(len(s) - 4 + 1)}, "char4"


def _minhash_coeffs(perms: int = 128) -> List[Tuple[int, int]]:
    # deterministic coefficients
    coeffs: List[Tuple[int, int]] = []
    for i in range(perms):
        # derive from blake2b for stability
        a = _blake64(f"minhash-a-{i}") % (M61 - 1) + 1
        b = _blake64(f"minhash-b-{i}") % M61
        coeffs.append((a, b))
    return coeffs


_MINHASH_COEFFS = _minhash_coeffs(128)


def minhash_signature(shingles: set[str], perms: int = 128) -> Tuple[int, ...]:
    if not shingles:
        return tuple(M61 for _ in range(perms))
    hs = [_blake64(sh) for sh in shingles]
    sig: List[int] = []
    for i in range(perms):
        a, b = _MINHASH_COEFFS[i]
        m = M61
        for h in hs:
            v = _m61(a * _m61(h) + b)
            if v < m:
                m = v
        sig.append(m)
    return tuple(sig)


def lsh_bands(sig: Sequence[int], bands: int = 16, rows: int = 8) -> List[Tuple[int, Tuple[int, ...]]]:
    assert bands * rows <= len(sig)
    out = []
    for b in range(bands):
        start = b * rows
        chunk = tuple(sig[start:start+rows])
        out.append((b, chunk))
    return out


def jaccard_sets(a: set[str], b: set[str]) -> float:
    if not a and not b:
        return 0.0
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / len(a | b)


def token_jaccard_title(a: Optional[str], b: Optional[str]) -> float:
    ta = set(_word_tokens(normalize_text_for_hash(a)))
    tb = set(_word_tokens(normalize_text_for_hash(b)))
    return jaccard_sets(ta, tb)


# ---------------------------------------------------------------------------
# Canonicalization / merge helpers
# ---------------------------------------------------------------------------

def _source_tier_tag(provider: str) -> str:
    rank = source_authority_rank(provider)
    if rank == 10:
        return "direct_ats"
    if rank == 20:
        return "career_site"
    if rank == 30:
        return "public"
    return "aggregator"


def _normalize_country(country_iso: Optional[str]) -> Optional[str]:
    if country_iso is None:
        return None
    s = str(country_iso).strip().upper()
    return s or None


def _normalize_url(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    s = str(url).strip()
    return s or None


def _ensure_raw_meta(row: Dict[str, Any]) -> Dict[str, Any]:
    raw = row.get("raw")
    if not isinstance(raw, dict):
        raw = {} if raw in (None, "", []) else {"_raw_value": raw}
        row["raw"] = raw
    hmeta = raw.get(DEFAULT_META_KEY)
    if not isinstance(hmeta, dict):
        hmeta = {}
        raw[DEFAULT_META_KEY] = hmeta
    return hmeta


def _ensure_enrichment(row: Dict[str, Any]) -> Dict[str, Any]:
    enrichment = row.get("enrichment")
    if not isinstance(enrichment, dict):
        # create JS-shaped 12-key enrichment
        enrichment = {
            "employer_scope": None, "posting_scope": None, "board": None, "fn": None,
            "f2": None, "lv": None, "isco_08": None, "nace_rev21": None, "sen_band": None,
            "clearance": None, "skill_grounding": None, "rejected_candidates": None,
        }
        row["enrichment"] = enrichment
    # ensure 12 keys exist
    for k in ["employer_scope", "posting_scope", "board", "fn", "f2", "lv", "isco_08", "nace_rev21", "sen_band", "clearance", "skill_grounding", "rejected_candidates"]:
        enrichment.setdefault(k, None)
    # normalize clearance to list[str] | None
    enrichment["clearance"] = _clearance_to_list(enrichment.get("clearance"))
    return enrichment


def _row_employer_name(row: Dict[str, Any]) -> str:
    for k in ("company", "canonical_employer_name", "employer_name"):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    # sometimes nested
    v = _safe_get(row, "raw", DEFAULT_META_KEY, "canonical_employer_name", default=None)
    return str(v).strip() if isinstance(v, str) else ""


def _row_location(row: Dict[str, Any]) -> str:
    for k in ("location", "city", "location_raw"):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def _row_country(row: Dict[str, Any]) -> Optional[str]:
    for k in ("country_iso", "country", "country_code"):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            return _normalize_country(v)
    return None


def _row_posted_at(row: Dict[str, Any]) -> Optional[str]:
    for k in ("posted_at", "first_seen_at", "source_created_at"):
        v = row.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def _is_agency(provider: str, row: Dict[str, Any]) -> bool:
    p = (provider or "").lower()
    if "agency" in p or "aggregat" in p or p in {"static_snapshot"}:
        # static_snapshot can be aggregator-ish in spec scenario; mark as agency/aggregator flag
        return True
    hmeta = _safe_get(row, "raw", DEFAULT_META_KEY, default={})
    if isinstance(hmeta, dict) and hmeta.get("is_agency_or_aggregator"):
        return True
    return False


def make_sighting_record(
    row: Dict[str, Any],
    *,
    board_key: str,
    provider: Optional[str] = None,
    canonical_employer_name: Optional[str] = None,
    seen_at: Optional[str] = None,
    boilerplate_model: Optional[EmployerBoilerplateModel] = None,
) -> SightingRecord:
    row = dict(row)  # shallow copy
    provider = (provider or row.get("ats_type") or row.get("provider") or "unknown").strip().lower()
    global_id = str(row.get("global_id") or "").strip()
    if not global_id:
        raise ValueError("row.global_id is required")
    board_key = str(board_key or row.get("board_key") or provider).strip()
    source_tier_tag = _source_tier_tag(provider)
    authority = source_authority_rank(provider)
    employer_name = canonical_employer_name or _row_employer_name(row)
    employer_key = _normalize_employer_key(employer_name)
    country_iso = _row_country(row)
    city = _row_location(row)
    city_norm = _norm_city(city)
    title = str(row.get("title") or "")
    desc = str(row.get("description") or "")
    title_norm = normalize_text_for_hash(title)
    desc_norm = normalize_text_for_hash(desc)
    # boilerplate-stripped desc for matching
    if boilerplate_model is not None and employer_key:
        stripped_desc, _info = boilerplate_model.strip(employer_key, desc)
        desc_stripped_norm = normalize_text_for_hash(stripped_desc)
    else:
        desc_stripped_norm = desc_norm
    ats_id = str(row.get("ats_id") or "").strip() or None
    url = _normalize_url(row.get("url"))
    apply_url = _normalize_url(row.get("apply_url"))
    req_id = extract_external_req_id(ats_id=ats_id, url=url, apply_url=apply_url)
    enrichment = _ensure_enrichment(row)
    clearance = enrichment.get("clearance")
    p15 = compute_content_hash(title, desc, city, country_iso, clearance)
    seen = seen_at or _now_iso()
    first_seen = str(row.get("first_seen_at") or seen)
    last_seen = str(row.get("last_seen_at") or seen)
    closed_at = row.get("closed_at")
    closed_at = str(closed_at) if isinstance(closed_at, str) and closed_at.strip() else None
    is_active = bool(row.get("is_active", True)) and not bool(closed_at)
    # ensure row has hmeta
    hmeta = _ensure_raw_meta(row)
    hmeta.setdefault("canonical_employer_name", employer_name)
    hmeta.setdefault("board_key", board_key)
    sighting_id = f"{source_tier_tag}:{board_key}:{global_id}"
    return SightingRecord(
        sighting_id=sighting_id,
        provider=provider,
        board_key=board_key,
        global_id=global_id,
        source_tier_tag=source_tier_tag,
        authority_rank=authority,
        canonical_employer_key=employer_key,
        country_iso=country_iso,
        city_norm=city_norm,
        title_norm=title_norm,
        desc_norm=desc_norm,
        desc_stripped_norm=desc_stripped_norm,
        external_req_id=req_id,
        ats_id=ats_id,
        url=url,
        apply_url=apply_url,
        content_hash=p15,
        first_seen_at=first_seen,
        last_seen_at=last_seen,
        closed_at=closed_at,
        is_active=is_active,
        is_agency_or_aggregator=_is_agency(provider, row),
        row=row,
    )


# ---------------------------------------------------------------------------
# Non-destructive merge / projection
# ---------------------------------------------------------------------------

def _merge_raw_meta(dst: Dict[str, Any], src: Dict[str, Any]) -> Dict[str, Any]:
    """Lossless merge of raw.__hydration__."""
    dst_raw = dst.get("raw")
    if not isinstance(dst_raw, dict):
        dst_raw = {} if dst_raw in (None, "", []) else {"_raw_value": dst_raw}
        dst["raw"] = dst_raw
    src_raw = src.get("raw")
    if not isinstance(src_raw, dict):
        src_raw = {} if src_raw in (None, "", []) else {"_raw_value": src_raw}
    dst_hmeta = dst_raw.get(DEFAULT_META_KEY)
    if not isinstance(dst_hmeta, dict):
        dst_hmeta = {}
        dst_raw[DEFAULT_META_KEY] = dst_hmeta
    src_hmeta = src_raw.get(DEFAULT_META_KEY)
    if not isinstance(src_hmeta, dict):
        return dst_hmeta
    for k, v in src_hmeta.items():
        if k not in dst_hmeta or dst_hmeta[k] is None:
            dst_hmeta[k] = json.loads(json.dumps(v)) if isinstance(v, (dict, list)) else v
        elif isinstance(dst_hmeta[k], dict) and isinstance(v, dict):
            # shallow+recursive dict merge
            _deep_merge_dict(dst_hmeta[k], v)
        elif isinstance(dst_hmeta[k], list) and isinstance(v, list):
            # union for list-ish fields like alternate_urls/seen_sources
            if k in {"alternate_urls", "seen_sources", "locations_all", "match_tiers"}:
                dst_hmeta[k] = _union_strings(dst_hmeta[k], v)
            # else keep existing
        # else keep existing
    # preserve non-metadata raw keys losslessly
    for k, v in src_raw.items():
        if k == DEFAULT_META_KEY:
            continue
        if k not in dst_raw or dst_raw[k] is None:
            dst_raw[k] = json.loads(json.dumps(v)) if isinstance(v, (dict, list)) else v
    return dst_hmeta


def _deep_merge_dict(dst: Dict[str, Any], src: Dict[str, Any]) -> None:
    for k, v in src.items():
        if k not in dst or dst[k] is None:
            dst[k] = json.loads(json.dumps(v)) if isinstance(v, (dict, list)) else v
        elif isinstance(dst[k], dict) and isinstance(v, dict):
            _deep_merge_dict(dst[k], v)
        elif isinstance(dst[k], list) and isinstance(v, list):
            if k in {"alternate_urls", "seen_sources", "locations_all", "match_tiers"}:
                dst[k] = _union_strings(dst[k], v)
        # keep existing non-null scalar


def _union_strings(existing: List[Any], incoming: List[Any]) -> List[Any]:
    out: List[Any] = []
    seen = set()
    for item in list(existing) + list(incoming):
        key = json.dumps(item, sort_keys=True, ensure_ascii=False) if isinstance(item, (dict, list)) else str(item)
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


def _non_destructive_field_merge(dst_row: Dict[str, Any], src_row: Dict[str, Any], *, src_authority: int, dst_authority: int) -> Dict[str, Any]:
    """Merge src into dst non-destructively by authority.

    Higher-authority fills non-null; lower-authority backfills strictly null fields.
    """
    # Ensure enrichments
    dst_en = _ensure_enrichment(dst_row)
    src_en = _ensure_enrichment(src_row)
    # clearance union always
    dst_en["clearance"] = merge_clearance(dst_en.get("clearance"), src_en.get("clearance"))

    # merge non-enrichment fields
    for k, src_v in src_row.items():
        if k in {"raw", "enrichment"}:
            continue
        dst_v = dst_row.get(k)
        if _is_nonempty(src_v) and not _is_nonempty(dst_v):
            # backfill null/empty
            dst_row[k] = src_v
        elif _is_nonempty(src_v) and _is_nonempty(dst_v):
            # conflict: higher authority wins (lower rank number = higher authority)
            if src_authority < dst_authority:
                dst_row[k] = src_v
            # else keep dst
    # merge enrichment subfields (except clearance already done)
    for k, src_v in src_en.items():
        if k == "clearance":
            continue
        dst_v = dst_en.get(k)
        if _is_nonempty(src_v) and not _is_nonempty(dst_v):
            dst_en[k] = json.loads(json.dumps(src_v)) if isinstance(src_v, (dict, list)) else src_v
        elif _is_nonempty(src_v) and _is_nonempty(dst_v) and src_authority < dst_authority:
            # higher authority wins for conflicting non-null enrichment scalar/object
            dst_en[k] = json.loads(json.dumps(src_v)) if isinstance(src_v, (dict, list)) else src_v

    _merge_raw_meta(dst_row, src_row)
    return dst_row


def _canonical_45_project(row: Dict[str, Any]) -> Dict[str, Any]:
    """Project to exact 45-key JS order with 12-key enrichment."""
    # Ensure raw/__hydration__ and enrichment
    _ensure_raw_meta(row)
    en = _ensure_enrichment(row)
    # Force clearance type
    en["clearance"] = _clearance_to_list(en.get("clearance"))

    # Build 12-key enrichment in JS order
    js_en = {
        "employer_scope": en.get("employer_scope"),
        "posting_scope": en.get("posting_scope"),
        "board": en.get("board"),
        "fn": en.get("fn"),
        "f2": en.get("f2"),
        "lv": en.get("lv"),
        "isco_08": en.get("isco_08"),
        "nace_rev21": en.get("nace_rev21"),
        "sen_band": en.get("sen_band"),
        "clearance": _clearance_to_list(en.get("clearance")),
        "skill_grounding": en.get("skill_grounding"),
        "rejected_candidates": en.get("rejected_candidates"),
    }

    # 45-key JS order. We import canonical45 for the exact key list.
    try:
        from jobcrawl.hydration.adapters.canonical45 import CANONICAL_45_KEYS
        keys = list(CANONICAL_45_KEYS)
    except Exception:
        # fallback: 44 known columns + enrichment
        keys = [
            "global_id","ats_id","ats_type","url","apply_url","source_url","company","title","location",
            "country_iso","nuts_code","department","team","experience","seniority","workplace_type","is_remote",
            "employment_type","commitment","workload_percentages","job_category","skill_requirements",
            "education_requirements","description","posted_at","source_created_at","source_updated_at",
            "application_deadline","fetched_at","salary_min","salary_max","salary_currency","salary_period",
            "salary_summary","compensation_components","company_website","engagement_type","language","lat","lon",
            "is_stale","uuid","requisition_id","raw","enrichment"
        ]
    out: Dict[str, Any] = {}
    for k in keys:
        if k == "enrichment":
            out[k] = js_en
        elif k == "raw":
            raw = row.get("raw")
            if not isinstance(raw, dict):
                raw = {} if raw in (None, "", []) else {"_raw_value": raw}
            out[k] = raw
        elif k == "uuid":
            out[k] = None  # contract lock
        else:
            out[k] = row.get(k)
    # ensure uuid None
    out["uuid"] = None
    # preserve global_id as-is (scoped)
    if "global_id" in row:
        out["global_id"] = row.get("global_id")
    # ensure raw.__hydration__ exists
    if isinstance(out.get("raw"), dict):
        out["raw"].setdefault(DEFAULT_META_KEY, {})
    return out


# ---------------------------------------------------------------------------
# Deduplicator
# ---------------------------------------------------------------------------

@dataclass
class IngestResult:
    status: str  # inserted_new|updated_existing|linked_duplicate|repost_linked|quarantined_invalid
    sighting_id: Optional[str]
    canonical_cluster_id: Optional[str]
    match_tier: Optional[str] = None
    reason: Optional[str] = None


class MedallionDeduplicator:
    def __init__(
        self,
        *,
        boilerplate_model: Optional[EmployerBoilerplateModel] = None,
        repost_window_days: int = 30,
        audit_sample_size: int = 25,
        semantic_matcher: Optional[SemanticMatcher] = None,
        tier3_min_score: float = 0.35,
    ):
        self.boilerplate_model = boilerplate_model
        self.repost_window_days = int(repost_window_days)
        self.audit_sample_size = int(audit_sample_size)
        self.semantic_matcher = semantic_matcher or TokenSyndicationMatcher(min_score=tier3_min_score)
        self.tier3_min_score = float(tier3_min_score)

        self.sightings: Dict[str, SightingRecord] = {}
        self.clusters: Dict[str, ClusterRecord] = {}
        self.membership: List[ClusterMember] = []
        self.sighting_to_cluster: Dict[str, str] = {}
        self.audit_samples: List[Dict[str, Any]] = []
        self._audit_seen: set[str] = set()
        self._tier2_3_sample_count = 0

        # indexes
        self._exact_key_to_sighting: Dict[Tuple[str, str, str], str] = {}  # (provider, board_key, global_id) -> sighting_id
        self._cluster_by_employer: Dict[str, List[str]] = {}
        self._cluster_by_emp_country: Dict[str, List[str]] = {}
        self._cluster_by_country_city: Dict[str, List[str]] = {}
        self._lsh_index: Dict[Tuple[str, str, int, Tuple[int, ...]], List[str]] = {}  # (emp_key,country,band,chunk) -> [cluster_id]
        self._cluster_shingles: Dict[str, set[str]] = {}

    # ---- public API ----

    def ingest(self, row: Dict[str, Any], *, board_key: str, provider: Optional[str] = None,
               canonical_employer_name: Optional[str] = None, seen_at: Optional[str] = None) -> IngestResult:
        try:
            sighting = make_sighting_record(row, board_key=board_key, provider=provider,
                                            canonical_employer_name=canonical_employer_name,
                                            seen_at=seen_at, boilerplate_model=self.boilerplate_model)
        except Exception as e:
            return IngestResult(status="quarantined_invalid", sighting_id=None, canonical_cluster_id=None, reason=f"invalid_sighting:{type(e).__name__}:{e}")

        # Tier 0
        exact_key = (sighting.provider, sighting.board_key, sighting.global_id)
        existing_sid = self._exact_key_to_sighting.get(exact_key)
        if existing_sid is not None:
            return self._merge_tier0(existing_sid, sighting)

        # store sighting
        self.sightings[sighting.sighting_id] = sighting
        self._exact_key_to_sighting[exact_key] = sighting.sighting_id

        # Tier 1
        t1 = self._find_tier1(sighting)
        if t1 is not None:
            return self._attach_to_cluster(sighting, t1, match_tier="tier1_ref_or_exact", match_score=1.0, link_type="duplicate", audit=False)

        # Tier 2
        t2 = self._find_tier2(sighting)
        if t2 is not None:
            cluster_id, score, same_board_collapse = t2
            res = self._attach_to_cluster(sighting, cluster_id, match_tier="tier2_minhash", match_score=score,
                                           link_type="duplicate", audit=True, same_board_collapse=same_board_collapse)
            return res

        # Tier 3
        t3 = self._find_tier3(sighting)
        if t3 is not None:
            cluster_id, score = t3
            return self._attach_to_cluster(sighting, cluster_id, match_tier="tier3_syndication", match_score=score,
                                           link_type="syndicated_copy_of", audit=True)

        # New cluster (or repost)
        return self._create_or_repost_cluster(sighting)

    def build_outputs(self) -> Dict[str, Any]:
        sightings_out = []
        for sid, s in sorted(self.sightings.items()):
            row = _canonical_45_project(s.row)
            hmeta = _ensure_raw_meta(row)
            hmeta.setdefault("sighting_id", sid)
            hmeta.setdefault("content_hash", s.content_hash)
            sightings_out.append(row)

        clusters_out = []
        for cid, cluster in sorted(self.clusters.items()):
            primary = self.sightings.get(cluster.primary_sighting_id)
            if primary is None:
                continue
            row = self._project_cluster_row(cluster)
            clusters_out.append(row)

        membership_out = [m.__dict__ for m in self.membership]
        return {
            "sightings": sightings_out,
            "canonical_clusters": clusters_out,
            "cluster_membership": membership_out,
            "dedup_audit_sample": list(self.audit_samples),
        }

    # ---- Tier 0 ----

    def _merge_tier0(self, existing_sid: str, incoming: SightingRecord) -> IngestResult:
        existing = self.sightings[existing_sid]
        # preserve first_seen_at, update last_seen_at
        existing.first_seen_at = min(existing.first_seen_at, incoming.first_seen_at) if existing.first_seen_at and incoming.first_seen_at else (existing.first_seen_at or incoming.first_seen_at)
        existing.last_seen_at = max(existing.last_seen_at, incoming.last_seen_at) if existing.last_seen_at and incoming.last_seen_at else (existing.last_seen_at or incoming.last_seen_at)
        if incoming.closed_at and not existing.closed_at:
            existing.closed_at = incoming.closed_at
            existing.is_active = False
        # non-destructive field merge
        _non_destructive_field_merge(existing.row, incoming.row, src_authority=incoming.authority_rank, dst_authority=existing.authority_rank)
        # keep higher authority metadata if needed
        if incoming.authority_rank < existing.authority_rank:
            # prefer higher-authority identity-ish metadata but keep sighting identity stable
            existing.authority_rank = incoming.authority_rank
            existing.source_tier_tag = incoming.source_tier_tag
        existing.content_hash = compute_content_hash(
            existing.row.get("title"), existing.row.get("description"), _row_location(existing.row), _row_country(existing.row),
            _ensure_enrichment(existing.row).get("clearance")
        )
        cluster_id = self.sighting_to_cluster.get(existing_sid)
        if cluster_id:
            self._refresh_cluster(cluster_id)
        return IngestResult(status="updated_existing", sighting_id=existing_sid, canonical_cluster_id=cluster_id, match_tier="tier0_exact")

    # ---- Tier 1 ----

    def _find_tier1(self, sighting: SightingRecord) -> Optional[str]:
        emp = sighting.canonical_employer_key
        if not emp:
            return None
        for cid in self._cluster_by_employer.get(emp, []):
            cluster = self.clusters.get(cid)
            if not cluster:
                continue
            # compare against primary + all members
            for sid in [cluster.primary_sighting_id] + [x for x in cluster.sighting_ids if x != cluster.primary_sighting_id]:
                other = self.sightings.get(sid)
                if not other:
                    continue
                if self._tier1_match(sighting, other):
                    # repost guard: do not link into closed old cluster
                    if self._is_old_closed_cluster(cluster, sighting):
                        continue
                    return cid
        return None

    def _same_board_distinct_active_req(self, a: SightingRecord, b: SightingRecord) -> bool:
        return (
            a.is_active and b.is_active and
            a.provider == b.provider and a.board_key == b.board_key and
            source_authority_rank(a.provider) == 10 and source_authority_rank(b.provider) == 10 and
            bool(a.ats_id) and bool(b.ats_id) and a.ats_id != b.ats_id
        )

    def _tier1_match(self, a: SightingRecord, b: SightingRecord) -> bool:
        same_board_distinct = self._same_board_distinct_active_req(a, b)
        # same non-empty normalized external_req_id AND country_iso matches (or either is null)
        if a.external_req_id and b.external_req_id and a.external_req_id == b.external_req_id:
            if a.country_iso is None or b.country_iso is None or a.country_iso == b.country_iso:
                # If same-board distinct active req IDs, only allow when req IDs actually match (they do here).
                # This is a legitimate cross-locale/reference match.
                return True
        # exact sha256 match on (norm_title, norm_stripped_description, norm_city) with non-empty description (>= 80 chars)
        if len(a.desc_stripped_norm) >= 80 and len(b.desc_stripped_norm) >= 80:
            ka = _sha256_text(json.dumps([a.title_norm, a.desc_stripped_norm, a.city_norm], ensure_ascii=False))
            kb = _sha256_text(json.dumps([b.title_norm, b.desc_stripped_norm, b.city_norm], ensure_ascii=False))
            if ka == kb:
                # Hard same-board anti-overmerge guardrail applies to exact-text matches too.
                if same_board_distinct:
                    # Require very strong match + exact city (identical text satisfies this).
                    if not (self._exact_city_match(a, b) and a.title_norm == b.title_norm):
                        return False
                    # exact text is >=0.97 equivalent; allow but caller will audit via Tier 2 path only.
                    # To be safe, do not auto-merge distinct active req IDs here; let Tier 2 handle/audit.
                    return False
                return True
        return False

    # ---- Tier 2 ----

    def _find_tier2(self, sighting: SightingRecord) -> Optional[Tuple[str, float, bool]]:
        emp = sighting.canonical_employer_key
        if not emp:
            return None
        country = sighting.country_iso or "UNK"
        # Blocked by (canonical_employer_key, country_iso or "UNK") but allow UNK to match concrete country.
        country_blocks = [country]
        if country == "UNK":
            # will scan all countries for this employer via LSH keys; handled below
            country_blocks = ["UNK"]
        else:
            country_blocks = [country, "UNK"]
        shingles, mode = shingles_for_text(sighting.desc_stripped_norm)
        if mode == "skip" or not shingles:
            return None
        sig = minhash_signature(shingles)
        bands = lsh_bands(sig, bands=16, rows=8)

        candidate_cluster_ids: List[str] = []
        seen = set()
        for blk_country in country_blocks:
            for b, chunk in bands:
                idx_key = (emp, blk_country, b, chunk)
                for cid in self._lsh_index.get(idx_key, []):
                    if cid not in seen:
                        seen.add(cid)
                        candidate_cluster_ids.append(cid)
        # If sighting is UNK, also scan any indexed country blocks for this employer+band+chunk
        if country == "UNK":
            for (e2, c2, b2, chunk2), cids in self._lsh_index.items():
                if e2 != emp:
                    continue
                # check matching band/chunk for this sighting
                pass
            # fallback: scan employer clusters directly
            for cid in self._cluster_by_employer.get(emp, []):
                if cid not in seen:
                    seen.add(cid)
                    candidate_cluster_ids.append(cid)

        best: Optional[Tuple[str, float, bool]] = None
        for cid in candidate_cluster_ids:
            cluster = self.clusters.get(cid)
            if not cluster:
                continue
            if self._is_old_closed_cluster(cluster, sighting):
                # repost candidate handled later
                continue
            for sid in [cluster.primary_sighting_id] + [x for x in cluster.sighting_ids if x != cluster.primary_sighting_id]:
                other = self.sightings.get(sid)
                if not other:
                    continue
                if other.canonical_employer_key != emp:
                    continue
                # country block compatibility: same country, or either UNK
                other_country = other.country_iso or "UNK"
                if not (country == other_country or country == "UNK" or other_country == "UNK"):
                    continue
                ok, score, same_board_collapse = self._tier2_match(sighting, other)
                if not ok:
                    continue
                if best is None or score > best[1]:
                    best = (cid, score, same_board_collapse)
        return best

    def _locations_compatible(self, a: SightingRecord, b: SightingRecord) -> bool:
        if not a.city_norm or not b.city_norm:
            return True
        return a.city_norm == b.city_norm

    def _exact_city_match(self, a: SightingRecord, b: SightingRecord) -> bool:
        return bool(a.city_norm) and bool(b.city_norm) and a.city_norm == b.city_norm

    def _tier2_match(self, a: SightingRecord, b: SightingRecord) -> Tuple[bool, float, bool]:
        # same-board active-req guardrail
        same_board_active = (
            a.is_active and b.is_active and
            a.provider == b.provider and a.board_key == b.board_key and
            source_authority_rank(a.provider) == 10 and source_authority_rank(b.provider) == 10 and
            bool(a.ats_id) and bool(b.ats_id) and a.ats_id != b.ats_id
        )

        shingles_a, mode_a = shingles_for_text(a.desc_stripped_norm)
        shingles_b, mode_b = shingles_for_text(b.desc_stripped_norm)
        if mode_a == "skip" or mode_b == "skip" or not shingles_a or not shingles_b:
            return False, 0.0, False
        j_desc = jaccard_sets(shingles_a, shingles_b)
        j_title = token_jaccard_title(a.title_norm, b.title_norm)

        if same_board_active:
            # Hard Same-Board Anti-Overmerge Guardrail
            if j_desc >= 0.97 and j_title >= 0.95 and self._exact_city_match(a, b):
                return True, j_desc, True
            return False, j_desc, False

        # cross-source merge threshold
        if j_desc >= 0.85 and j_title >= 0.65 and self._locations_compatible(a, b):
            return True, j_desc, False
        return False, j_desc, False

    # ---- Tier 3 ----

    def _find_tier3(self, sighting: SightingRecord) -> Optional[Tuple[str, float]]:
        country = sighting.country_iso or "UNK"
        city = sighting.city_norm or ""
        if not city:
            return None
        block_key = f"{country}|{city}|active14d"
        # but we must also ensure same 14d active window block; implement by filtering candidates
        candidates = self._cluster_by_country_city.get(block_key, [])
        best: Optional[Tuple[str, float]] = None
        for cid in candidates:
            cluster = self.clusters.get(cid)
            if not cluster:
                continue
            if self._is_old_closed_cluster(cluster, sighting):
                continue
            if not self._within_active_window(cluster, sighting, window_days=14):
                continue
            primary = self.sightings.get(cluster.primary_sighting_id)
            if not primary:
                continue
            # Hard Employer Protection: Tier 3 never overwrites a direct employer's company with an agency name.
            # We'll allow linking agency sighting to direct employer cluster.
            # Only consider when one side is agency/aggregator or semantic matcher says so.
            score = self.semantic_matcher.similarity(sighting, primary)
            if score < self.tier3_min_score:
                continue
            # don't merge two direct employers from different employer keys
            if not (sighting.is_agency_or_aggregator or primary.is_agency_or_aggregator):
                continue
            # must not be same employer_key (Tier 1/2 would handle; but be safe)
            if sighting.canonical_employer_key and primary.canonical_employer_key and sighting.canonical_employer_key == primary.canonical_employer_key:
                continue
            if best is None or score > best[1]:
                best = (cid, score)
        return best

    def _within_active_window(self, cluster: ClusterRecord, sighting: SightingRecord, window_days: int = 14) -> bool:
        # "active_window_14d" block: both should be active/recent within 14 days window.
        # We'll treat as compatible if either is active and their last_seen/posted are within 14 days.
        now = _parse_iso(sighting.last_seen_at) or datetime.now(timezone.utc)
        # use cluster last_seen
        cl = _parse_iso(cluster.last_seen_at)
        if cl is None:
            return True
        delta = abs((now - cl).total_seconds()) / 86400.0
        # also accept if cluster is active
        if cluster.is_active and sighting.is_active:
            return delta <= window_days
        # if one closed recently, still allow within window
        return delta <= window_days

    def _is_old_closed_cluster(self, cluster: ClusterRecord, sighting: SightingRecord) -> bool:
        if cluster.is_active:
            return False
        if not cluster.closed_at:
            return False
        closed = _parse_iso(cluster.closed_at)
        seen = _parse_iso(sighting.last_seen_at) or _parse_iso(sighting.first_seen_at) or datetime.now(timezone.utc)
        if closed is None:
            return False
        delta_days = (seen - closed).total_seconds() / 86400.0
        return delta_days > self.repost_window_days

    def _find_repost_source(self, sighting: SightingRecord) -> Optional[str]:
        # Find a matching old-closed cluster for repost linking.
        emp = sighting.canonical_employer_key
        if not emp:
            return None
        # check tier1-like matches against old closed clusters
        for cid in self._cluster_by_employer.get(emp, []):
            cluster = self.clusters.get(cid)
            if not cluster or not self._is_old_closed_cluster(cluster, sighting):
                continue
            for sid in [cluster.primary_sighting_id] + list(cluster.sighting_ids):
                other = self.sightings.get(sid)
                if not other:
                    continue
                if self._tier1_match(sighting, other):
                    return cid
        # tier2-like
        country = sighting.country_iso or "UNK"
        shingles, mode = shingles_for_text(sighting.desc_stripped_norm)
        if mode != "skip" and shingles:
            sig = minhash_signature(shingles)
            seen = set()
            for b, chunk in lsh_bands(sig, bands=16, rows=8):
                for cid in self._lsh_index.get((emp, country, b, chunk), []):
                    if cid in seen:
                        continue
                    seen.add(cid)
                    cluster = self.clusters.get(cid)
                    if not cluster or not self._is_old_closed_cluster(cluster, sighting):
                        continue
                    for sid in [cluster.primary_sighting_id] + list(cluster.sighting_ids):
                        other = self.sightings.get(sid)
                        if not other:
                            continue
                        ok, _score, _same = self._tier2_match(sighting, other)
                        if ok:
                            return cid
        return None

    # ---- cluster creation / attachment ----

    def _new_cluster_id(self, sighting: SightingRecord) -> str:
        base = f"{sighting.sighting_id}|{sighting.content_hash}|{sighting.first_seen_at}"
        return "cls_" + hashlib.sha256(base.encode("utf-8")).hexdigest()[:16]

    def _index_cluster(self, cluster: ClusterRecord, primary: SightingRecord) -> None:
        emp = primary.canonical_employer_key
        if emp:
            self._cluster_by_employer.setdefault(emp, []).append(cluster.canonical_cluster_id)
        country = primary.country_iso or "UNK"
        if emp:
            self._cluster_by_emp_country.setdefault(f"{emp}|{country}", []).append(cluster.canonical_cluster_id)
        city = primary.city_norm or ""
        if city:
            self._cluster_by_country_city.setdefault(f"{country}|{city}|active14d", []).append(cluster.canonical_cluster_id)
        # LSH index
        shingles, mode = shingles_for_text(primary.desc_stripped_norm)
        if mode != "skip" and shingles and emp:
            self._cluster_shingles[cluster.canonical_cluster_id] = shingles
            sig = minhash_signature(shingles)
            for b, chunk in lsh_bands(sig, bands=16, rows=8):
                self._lsh_index.setdefault((emp, country, b, chunk), []).append(cluster.canonical_cluster_id)

    def _create_or_repost_cluster(self, sighting: SightingRecord) -> IngestResult:
        repost_of = self._find_repost_source(sighting)
        cid = self._new_cluster_id(sighting)
        cluster = ClusterRecord(
            canonical_cluster_id=cid,
            primary_sighting_id=sighting.sighting_id,
            sighting_ids=[sighting.sighting_id],
            match_tiers=[],
            first_seen_at=sighting.first_seen_at,
            last_seen_at=sighting.last_seen_at,
            closed_at=sighting.closed_at,
            is_active=sighting.is_active,
            repost_of_cluster_id=repost_of,
        )
        self.clusters[cid] = cluster
        self.sighting_to_cluster[sighting.sighting_id] = cid
        self.membership.append(ClusterMember(cid, sighting.sighting_id, "primary", None, "repost" if repost_of else "primary", True))
        self._index_cluster(cluster, sighting)
        status = "repost_linked" if repost_of else "inserted_new"
        # store repost_of in hmeta
        hmeta = _ensure_raw_meta(sighting.row)
        hmeta.setdefault("cluster", {})
        if repost_of:
            hmeta["cluster"]["repost_of_cluster_id"] = repost_of
        return IngestResult(status=status, sighting_id=sighting.sighting_id, canonical_cluster_id=cid, match_tier=None, reason=None)

    def _attach_to_cluster(self, sighting: SightingRecord, cluster_id: str, *, match_tier: str, match_score: Optional[float],
                           link_type: str, audit: bool, same_board_collapse: bool = False) -> IngestResult:
        cluster = self.clusters[cluster_id]
        # don't reopen closed old cluster
        if self._is_old_closed_cluster(cluster, sighting):
            return self._create_or_repost_cluster(sighting)
        self.sighting_to_cluster[sighting.sighting_id] = cluster_id
        cluster.sighting_ids.append(sighting.sighting_id)
        if match_tier not in cluster.match_tiers:
            cluster.match_tiers.append(match_tier)
        cluster.last_seen_at = max(filter(None, [cluster.last_seen_at, sighting.last_seen_at])) or cluster.last_seen_at
        cluster.first_seen_at = min(filter(None, [cluster.first_seen_at, sighting.first_seen_at])) or cluster.first_seen_at
        if not sighting.closed_at:
            cluster.is_active = True
            cluster.closed_at = None
        self.membership.append(ClusterMember(cluster_id, sighting.sighting_id, match_tier, match_score, link_type, False))

        # merge sighting row into cluster primary non-destructively
        primary = self.sightings[cluster.primary_sighting_id]
        _non_destructive_field_merge(primary.row, sighting.row, src_authority=sighting.authority_rank, dst_authority=primary.authority_rank)
        # also update primary metadata if incoming is higher authority
        if self._should_be_primary(sighting, primary):
            # swap primary
            old_primary = primary
            cluster.primary_sighting_id = sighting.sighting_id
            # rebuild primary row as merge of new primary plus all others
            new_primary = sighting
            # start from new primary row, backfill from old primary and others
            merged = dict(new_primary.row)
            _non_destructive_field_merge(merged, old_primary.row, src_authority=old_primary.authority_rank, dst_authority=new_primary.authority_rank)
            new_primary.row = merged
            # mark membership
            for m in self.membership:
                if m.canonical_cluster_id == cluster_id:
                    m.is_primary = (m.sighting_id == cluster.primary_sighting_id)
                    if m.sighting_id == old_primary.sighting_id and m.link_type == "primary":
                        m.link_type = "duplicate"
            # update indexes for primary
            self._index_cluster(cluster, new_primary)
            primary = new_primary
        else:
            # ensure membership primary flag is correct
            for m in self.membership:
                if m.canonical_cluster_id == cluster_id:
                    m.is_primary = (m.sighting_id == cluster.primary_sighting_id)

        # index this sighting's shingles too (improves recall for future LSH candidates)
        emp = sighting.canonical_employer_key
        country = sighting.country_iso or "UNK"
        shingles, mode = shingles_for_text(sighting.desc_stripped_norm)
        if mode != "skip" and shingles and emp:
            sig = minhash_signature(shingles)
            for b, chunk in lsh_bands(sig, bands=16, rows=8):
                self._lsh_index.setdefault((emp, country, b, chunk), []).append(cluster_id)

        # update cluster metadata on primary row
        self._refresh_cluster(cluster_id)

        if audit:
            other = primary if primary.sighting_id != sighting.sighting_id else self._first_other(cluster, sighting.sighting_id)
            self._maybe_add_audit_sample(cluster_id, sighting, other, match_tier, match_score, same_board_collapse)

        return IngestResult(status="linked_duplicate", sighting_id=sighting.sighting_id, canonical_cluster_id=cluster_id, match_tier=match_tier)

    def _first_other(self, cluster: ClusterRecord, sid: str) -> Optional[SightingRecord]:
        for other_sid in cluster.sighting_ids:
            if other_sid != sid:
                return self.sightings.get(other_sid)
        return None

    def _should_be_primary(self, candidate: SightingRecord, current: SightingRecord) -> bool:
        # (authority_rank ASC, has_description DESC, posted_at DESC, global_id ASC)
        cand_desc = 1 if _is_nonempty(candidate.row.get("description")) else 0
        cur_desc = 1 if _is_nonempty(current.row.get("description")) else 0
        cand_posted = str(candidate.row.get("posted_at") or "")
        cur_posted = str(current.row.get("posted_at") or "")
        cand_key = (candidate.authority_rank, -cand_desc, cand_posted, str(candidate.global_id))
        cur_key = (current.authority_rank, -cur_desc, cur_posted, str(current.global_id))
        # posted_at DESC means larger string/date is better -> use negative? but strings ISO compare ok; we want DESC
        cand_key = (candidate.authority_rank, -cand_desc, "1" if False else "", str(candidate.global_id))
        # easier explicit compare
        if candidate.authority_rank != current.authority_rank:
            return candidate.authority_rank < current.authority_rank
        if cand_desc != cur_desc:
            return cand_desc > cur_desc
        if cand_posted != cur_posted:
            return cand_posted > cur_posted
        return str(candidate.global_id) < str(current.global_id)

    def _refresh_cluster(self, cluster_id: str) -> None:
        cluster = self.clusters[cluster_id]
        primary = self.sightings[cluster.primary_sighting_id]
        # recompute union clearance across all sightings
        all_clearances = []
        seen_sources = []
        alternate_urls = []
        for sid in cluster.sighting_ids:
            s = self.sightings.get(sid)
            if not s:
                continue
            en = _ensure_enrichment(s.row)
            all_clearances.append(en.get("clearance"))
            seen_sources.append(f"{s.provider}:{s.board_key}")
            if s.url:
                alternate_urls.append(s.url)
            if s.apply_url:
                alternate_urls.append(s.apply_url)
        merged_clearance = merge_clearance(*all_clearances)
        en = _ensure_enrichment(primary.row)
        en["clearance"] = merged_clearance
        hmeta = _ensure_raw_meta(primary.row)
        cluster_meta = hmeta.setdefault("cluster", {})
        cluster_meta["canonical_cluster_id"] = cluster_id
        cluster_meta["primary_sighting_id"] = cluster.primary_sighting_id
        cluster_meta["sighting_count"] = len(cluster.sighting_ids)
        cluster_meta["match_tiers"] = list(cluster.match_tiers)
        cluster_meta["alternate_urls"] = _union_strings(cluster_meta.get("alternate_urls") if isinstance(cluster_meta.get("alternate_urls"), list) else [], alternate_urls)
        cluster_meta["seen_sources"] = _union_strings(cluster_meta.get("seen_sources") if isinstance(cluster_meta.get("seen_sources"), list) else [], seen_sources)
        cluster_meta["content_hash"] = compute_content_hash(primary.row.get("title"), primary.row.get("description"), _row_location(primary.row), _row_country(primary.row), merged_clearance)
        cluster_meta["repost_of_cluster_id"] = cluster.repost_of_cluster_id
        # also keep top-level convenience in hmeta
        hmeta["content_hash"] = cluster_meta["content_hash"]

    def _maybe_add_audit_sample(self, cluster_id: str, a: SightingRecord, b: Optional[SightingRecord], match_tier: str, match_score: Optional[float], same_board_collapse: bool) -> None:
        if b is None:
            return
        sample_key = "|".join(sorted([a.sighting_id, b.sighting_id])) + f"|{match_tier}"
        if sample_key in self._audit_seen:
            return
        # compute diagnostics
        shingles_a, _ = shingles_for_text(a.desc_stripped_norm)
        shingles_b, _ = shingles_for_text(b.desc_stripped_norm)
        j_desc = jaccard_sets(shingles_a, shingles_b)
        j_title = token_jaccard_title(a.title_norm, b.title_norm)
        entry = {
            "cluster_id": cluster_id,
            "match_tier": match_tier,
            "jaccard_desc": round(j_desc, 6),
            "jaccard_title": round(j_title, 6),
            "same_board": (a.provider == b.provider and a.board_key == b.board_key),
            "same_board_collapse": bool(same_board_collapse),
            "left_summary": self._sighting_summary(a),
            "right_summary": self._sighting_summary(b),
        }
        # 100% of same-board collapses
        if same_board_collapse:
            self._audit_seen.add(sample_key)
            self.audit_samples.append(entry)
            return
        # deterministic sample for Tier 2/3: keep first N by hash
        if match_tier in {"tier2_minhash", "tier3_syndication"}:
            # deterministic score key
            digest = hashlib.sha256(sample_key.encode("utf-8")).hexdigest()
            entry["_sample_digest"] = digest
            self._audit_seen.add(sample_key)
            # keep all for now, trim deterministically at build
            self.audit_samples.append(entry)

    def _sighting_summary(self, s: SightingRecord) -> Dict[str, Any]:
        return {
            "sighting_id": s.sighting_id,
            "provider": s.provider,
            "board_key": s.board_key,
            "global_id": s.global_id,
            "ats_id": s.ats_id,
            "company": s.row.get("company"),
            "title": s.row.get("title"),
            "location": s.row.get("location"),
            "country_iso": s.country_iso,
            "url": s.url,
            "content_hash": s.content_hash,
        }

    def _project_cluster_row(self, cluster: ClusterRecord) -> Dict[str, Any]:
        primary = self.sightings[cluster.primary_sighting_id]
        # start from primary row, backfill from secondaries in authority order
        merged = json.loads(json.dumps(primary.row))
        _ensure_raw_meta(merged)
        _ensure_enrichment(merged)
        # collect secondaries
        secondaries = [self.sightings[sid] for sid in cluster.sighting_ids if sid != cluster.primary_sighting_id and sid in self.sightings]
        secondaries.sort(key=lambda s: (s.authority_rank, -(1 if _is_nonempty(s.row.get("description")) else 0), str(s.row.get("posted_at") or ""), str(s.global_id)))
        # merge backfill
        for sec in secondaries:
            _non_destructive_field_merge(merged, sec.row, src_authority=sec.authority_rank, dst_authority=primary.authority_rank)
        # enforce union clearance across all
        all_clearances = [_ensure_enrichment(self.sightings[sid].row).get("clearance") for sid in cluster.sighting_ids if sid in self.sightings]
        _ensure_enrichment(merged)["clearance"] = merge_clearance(*all_clearances)
        # refresh cluster metadata
        hmeta = _ensure_raw_meta(merged)
        cluster_meta = hmeta.setdefault("cluster", {})
        cluster_meta["canonical_cluster_id"] = cluster.canonical_cluster_id
        cluster_meta["primary_sighting_id"] = cluster.primary_sighting_id
        cluster_meta["sighting_count"] = len(cluster.sighting_ids)
        cluster_meta["match_tiers"] = list(cluster.match_tiers)
        # alternate_urls / seen_sources union
        urls: List[str] = []
        sources: List[str] = []
        for sid in cluster.sighting_ids:
            s = self.sightings.get(sid)
            if not s:
                continue
            if s.url: urls.append(s.url)
            if s.apply_url: urls.append(s.apply_url)
            sources.append(f"{s.provider}:{s.board_key}")
        cluster_meta["alternate_urls"] = _union_strings(cluster_meta.get("alternate_urls") if isinstance(cluster_meta.get("alternate_urls"), list) else [], urls)
        cluster_meta["seen_sources"] = _union_strings(cluster_meta.get("seen_sources") if isinstance(cluster_meta.get("seen_sources"), list) else [], sources)
        cluster_meta["content_hash"] = compute_content_hash(merged.get("title"), merged.get("description"), _row_location(merged), _row_country(merged), _ensure_enrichment(merged).get("clearance"))
        cluster_meta["repost_of_cluster_id"] = cluster.repost_of_cluster_id
        hmeta["content_hash"] = cluster_meta["content_hash"]

        return _canonical_45_project(merged)

    def finalize_audit_samples(self) -> List[Dict[str, Any]]:
        # keep 100% of same_board_collapse, plus up to audit_sample_size deterministic Tier2/3 non-collapse
        collapses = [s for s in self.audit_samples if s.get("same_board_collapse")]
        others = [s for s in self.audit_samples if not s.get("same_board_collapse") and s.get("match_tier") in {"tier2_minhash", "tier3_syndication"}]
        others.sort(key=lambda x: (x.get("_sample_digest") or "", x.get("cluster_id") or ""))
        selected = collapses + others[: self.audit_sample_size]
        # remove internal key
        for s in selected:
            s.pop("_sample_digest", None)
        return selected
