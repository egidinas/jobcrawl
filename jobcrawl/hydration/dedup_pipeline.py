#!/usr/bin/env python3
"""
3-layer, source-preserving deduplication.

Design principle: **observations are never deleted or merged away.** Every raw
crawl observation is kept intact as a `SourceListing`. Dedup builds a SEPARATE
linker structure — `VacancyCluster`s — that group the listings believed to be
the same real-world vacancy. A human (or a downstream gate) can always reopen
any cluster back to its underlying source rows.

The three layers are progressively looser matching stages over a union-find:

  * **Layer 1 — deterministic:** same `(provider, board_slug, global_id)` OR
    the same canonical URL. High-confidence, auto-merged.
  * **Layer 2 — DACH/EU-aware normalization + blocking:** strip legal suffixes
    (GmbH/AG/SE/...), extract-then-strip title gender tags (`(m/w/d)`), then
    block on `(company, title, location/NUTS)`. Exact normalized-block matches
    auto-merge (this is what clusters a listing seen on EURES with the same
    vacancy on a direct ATS).
  * **Layer 3 — token-shingle similarity in a bounded posting-date window:**
    for pairs sharing `(company, location/NUTS)` but not yet merged, compare
    normalized-title token shingles (Jaccard). Merge above a similarity
    threshold only when the postings fall inside a date window. Every merge
    records match evidence (score + date delta).

Levergreen (adgramigna/job-board-scraper, MIT) informed the canonical-URL
dedup key (`full_opening_link`) and the cross-board union pattern; the layered
normalization/shingle logic here is original to this module.

Pure Python, offline, no network.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set, Tuple

# ---------------------------------------------------------------------------
# DACH/EU-aware normalization
# ---------------------------------------------------------------------------

# Legal-form suffixes to strip from company names (DACH + EU + EN).
_LEGAL_SUFFIX_RE = re.compile(
    r"\b(gmbh|ag|se|kg|ohg|mbh|gmbh\s*&\s*co\.?\s*kg|co\.?\s*kg|s\.a\.r\.l\.|sarl|gmbh\s*&\s*co\.?\s*kg|"
    r"ltd|limited|llc|inc|nv|bv|oy|ab|as|a/s|plc|corp|corporation|holding|holdings|group|the)\b",
    re.I,
)

# Title gender tags used in DACH job ads: (m/w/d), (m/w), (w/m/d), (mwf), (f/m/d),
# (all genders), (divers), etc. Extracted as metadata, then stripped for matching.
_GENDER_TAG_RE = re.compile(
    r"\(\s*(?:m|w|d|x|f|divers|diverse|all|m/w/d|w/m/d|m/w|x/d|f/m/d|mf|dm|md|wd|dw)\s*"
    r"(?:/\s*(?:m|w|d|x|f|divers|diverse|all|m/w/d|w/m/d))*\s*\)",
    re.I,
)

_PUNCT_RE = re.compile(r"[^\w\s]", re.UNICODE)
_WS_RE = re.compile(r"\s+")


def extract_gender_tag(title: str) -> Optional[str]:
    """Extract a DACH gender tag like '(m/w/d)' from a title, or None."""
    m = _GENDER_TAG_RE.search(title or "")
    return m.group(0).strip() if m else None


def strip_gender_tag(title: str) -> str:
    """Remove gender tags from a title (metadata extracted separately)."""
    return _GENDER_TAG_RE.sub(" ", title or "").strip()


def normalize_company(name: str) -> str:
    """Lowercase, strip legal suffixes + punctuation, collapse whitespace."""
    n = (name or "").lower()
    n = _LEGAL_SUFFIX_RE.sub(" ", n)
    n = _PUNCT_RE.sub(" ", n)
    n = _WS_RE.sub(" ", n).strip(" &.,-")
    return n


def normalize_title(title: str) -> str:
    """Strip gender tags, lowercase, strip punctuation, collapse whitespace."""
    t = strip_gender_tag(title or "")
    t = t.lower()
    t = _PUNCT_RE.sub(" ", t)
    t = _WS_RE.sub(" ", t).strip()
    return t


def normalize_location(location: str, nuts_code: Optional[str] = None) -> str:
    """Location/NUTS blocking key. Prefers an explicit NUTS code; else the
    normalized location string."""
    if nuts_code:
        return f"nuts:{nuts_code.strip().upper()}"
    loc = (location or "").lower()
    loc = _PUNCT_RE.sub(" ", loc)
    loc = _WS_RE.sub(" ", loc).strip()
    return f"loc:{loc}" if loc else ""


# ---------------------------------------------------------------------------
# Canonical URL (Layer 1)
# ---------------------------------------------------------------------------


def canonical_url(url: str) -> str:
    """Canonicalize a job URL for deterministic matching.

    Lowercase, strip scheme + leading 'www.', strip trailing slash and
    fragment. Query strings are kept (some ATS encode the job id there).
    """
    u = (url or "").strip().lower()
    u = re.sub(r"^https?://", "", u)
    u = re.sub(r"^www\.", "", u)
    u = u.split("#", 1)[0]
    u = u.rstrip("/")
    return u


# ---------------------------------------------------------------------------
# Token shingles + date window (Layer 3)
# ---------------------------------------------------------------------------


def token_shingles(text: str, n: int = 2) -> Set[str]:
    """Word-level n-gram shingles of a normalized string."""
    tokens = re.findall(r"\w+", (text or "").lower(), flags=re.UNICODE)
    if not tokens:
        return set()
    if len(tokens) < n:
        return {t for t in tokens}
    return {" ".join(tokens[i : i + n]) for i in range(len(tokens) - n + 1)}


def jaccard(a: Set[str], b: Set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _parse_iso(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    v = str(value).strip()
    if v.endswith("Z"):
        v = v[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(v)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def within_date_window(
    a: Optional[str], b: Optional[str], max_days: int
) -> Tuple[bool, Optional[float]]:
    """Whether two posting dates fall within `max_days` of each other.

    Returns (in_window, delta_days). A missing/unparseable date on either side
    is treated as IN-window (we cannot bound it, and undated postings are kept
    rather than dropped) with delta_days=None.
    """
    da, db = _parse_iso(a), _parse_iso(b)
    if da is None or db is None:
        return True, None
    delta = abs((da - db).total_seconds()) / 86400.0
    return delta <= max_days, delta


def _merge_allowed(a: "SourceListing", b: "SourceListing") -> bool:
    """P1 #1 hard guard: reject a merge on conflicting identity signals.

    Returns False (never merge) when:
      * both carry a `requisition_id` and they conflict (different), or
      * both carry a `nuts_code` and they differ, or
      * both carry a free-text `location` with no token overlap (distinct places).

    These are data-integrity guards: two observations that disagree on a strong
    identity signal are not the same vacancy, even if titles look similar.
    """
    ra = (a.requisition_id or "").strip()
    rb = (b.requisition_id or "").strip()
    if ra and rb and ra != rb:
        return False
    na = (a.nuts_code or "").strip().upper()
    nb = (b.nuts_code or "").strip().upper()
    if na and nb and na != nb:
        return False
    la = set(re.findall(r"\w+", (a.location or "").lower()))
    lb = set(re.findall(r"\w+", (b.location or "").lower()))
    if la and lb and not (la & lb):
        return False
    return True


def _has_corroboration(a: "SourceListing", b: "SourceListing") -> bool:
    """P1 #1 corroborating signal for a fuzzy (Layer 3) merge.

    True when the two observations share a strong identity signal beyond title
    similarity: a matching `requisition_id` (both present, equal) or a matching
    `content_hash` (both present, equal). Used to allow an otherwise-undated
    fuzzy merge to proceed.
    """
    ra = (a.requisition_id or "").strip()
    rb = (b.requisition_id or "").strip()
    if ra and rb and ra == rb:
        return True
    if a.content_hash and b.content_hash and a.content_hash == b.content_hash:
        return True
    return False


# ---------------------------------------------------------------------------
# Source listings (immutable observations)
# ---------------------------------------------------------------------------


@dataclass
class SourceListing:
    """One raw crawl observation. NEVER deleted or mutated by the linker."""

    listing_id: str
    provider: str
    board_slug: str
    global_id: str = ""
    url: str = ""
    company: str = ""
    title: str = ""
    location: str = ""
    nuts_code: Optional[str] = None
    requisition_id: Optional[str] = None  # source's requisition id (P1 #1 conflict guard)
    posted_at: Optional[str] = None
    content_hash: str = ""
    gender_tag: Optional[str] = None  # extracted metadata (e.g. "(m/w/d)")
    observed_at: str = ""
    raw: str = ""

    def __post_init__(self) -> None:
        # Extract gender-tag metadata once, at ingest (then it is stripped for
        # matching so "(m/w/d)" noise does not split clusters).
        if self.gender_tag is None and self.title:
            self.gender_tag = extract_gender_tag(self.title)


# ---------------------------------------------------------------------------
# Vacancy clusters + match evidence (the separate linker)
# ---------------------------------------------------------------------------


@dataclass
class MatchEvidence:
    layer: int  # 1 | 2 | 3
    kind: str   # deterministic_key | canonical_url | normalized_block | token_shingle
    detail: str = ""
    score: Optional[float] = None
    date_delta_days: Optional[float] = None

    def to_dict(self) -> dict:
        return {"layer": self.layer, "kind": self.kind, "detail": self.detail,
                "score": self.score, "date_delta_days": self.date_delta_days}


@dataclass
class VacancyCluster:
    """A group of SourceListings believed to be the same real-world vacancy."""

    cluster_id: str
    listing_ids: List[str] = field(default_factory=list)
    evidence: List[MatchEvidence] = field(default_factory=list)

    @property
    def size(self) -> int:
        return len(self.listing_ids)

    def to_dict(self) -> dict:
        return {"cluster_id": self.cluster_id, "size": self.size,
                "listing_ids": list(self.listing_ids),
                "evidence": [e.to_dict() for e in self.evidence]}


# ---------------------------------------------------------------------------
# Union-Find
# ---------------------------------------------------------------------------


class _UnionFind:
    def __init__(self, items: List[str]):
        self._parent = {i: i for i in items}

    def find(self, x: str) -> str:
        root = x
        while self._parent[root] != root:
            root = self._parent[root]
        # path compression
        while self._parent[x] != root:
            self._parent[x], x = root, self._parent[x]
        return root

    def union(self, a: str, b: str) -> bool:
        ra, rb = self.find(a), self.find(b)
        if ra == rb:
            return False
        self._parent[rb] = ra
        return True


# ---------------------------------------------------------------------------
# The dedup pipeline
# ---------------------------------------------------------------------------

DEFAULT_SIM_THRESHOLD = 0.5
DEFAULT_DATE_WINDOW_DAYS = 90


class DedupPipeline:
    """Builds VacancyClusters across the three layers without touching sources.

    Usage::

        pipe = DedupPipeline(sim_threshold=0.5, date_window_days=90)
        pipe.add_listing(listing_a)
        pipe.add_listing(listing_b)
        clusters = pipe.link()
    """

    def __init__(
        self,
        sim_threshold: float = DEFAULT_SIM_THRESHOLD,
        date_window_days: int = DEFAULT_DATE_WINDOW_DAYS,
        shingle_n: int = 2,
    ):
        self.sim_threshold = sim_threshold
        self.date_window_days = date_window_days
        self.shingle_n = shingle_n
        self._listings: Dict[str, SourceListing] = {}

    # --- ingest ------------------------------------------------------------

    def add_listing(self, listing: SourceListing) -> None:
        if listing.listing_id in self._listings:
            raise ValueError(f"duplicate listing_id {listing.listing_id}")
        self._listings[listing.listing_id] = listing

    def add_listings(self, listings: List[SourceListing]) -> None:
        for l in listings:
            self.add_listing(l)

    @property
    def listings(self) -> Dict[str, SourceListing]:
        return dict(self._listings)

    # --- blocking keys -----------------------------------------------------

    def _layer1_keys(self, l: SourceListing) -> List[str]:
        keys: List[str] = []
        if l.global_id:
            keys.append(f"det:{l.provider}:{l.board_slug}:{l.global_id}")
        cu = canonical_url(l.url)
        if cu:
            keys.append(f"url:{cu}")
        return keys

    def _layer2_block_key(self, l: SourceListing) -> str:
        return "|".join([
            normalize_company(l.company),
            normalize_title(l.title),
            normalize_location(l.location, l.nuts_code),
        ])

    def _layer3_loose_key(self, l: SourceListing) -> str:
        # company + location, title dropped (Layer 3 compares titles).
        return "|".join([normalize_company(l.company), normalize_location(l.location, l.nuts_code)])

    # --- linking -----------------------------------------------------------

    def link(self) -> List[VacancyCluster]:
        ids = list(self._listings.keys())
        uf = _UnionFind(ids)
        evidence_by_root: Dict[str, List[MatchEvidence]] = {i: [] for i in ids}

        # P1-1 (adversarial re-review): CLUSTER-LEVEL identity invariant.
        # Track each component's members so a union is REJECTED when ANY
        # cross-pair carries a conflicting identity signal (conflicting
        # requisition_id / distinct NUTS / distinct location). This blocks
        # TRANSITIVE merges such as A(req=R1) - B(no req) - C(req=R2): A and C
        # can never end up in the same cluster even though B bridges them
        # without a requisition. It also stops a bare Layer-1 URL match from
        # overriding incompatible requisitions, because every union — Layer 1,
        # 2, or 3 — goes through this one guarded path.
        members: Dict[str, Set[str]] = {i: {i} for i in ids}

        def _try_union(a_id: str, b_id: str) -> bool:
            ra, rb = uf.find(a_id), uf.find(b_id)
            if ra == rb:
                return False
            ma, mb = members[ra], members[rb]
            # Cluster-level invariant: EVERY cross-pair must be compatible.
            for x in ma:
                lx = self._listings[x]
                for y in mb:
                    if not _merge_allowed(lx, self._listings[y]):
                        return False
            uf.union(a_id, b_id)  # parent[rb] = ra
            ma.update(mb)
            members.pop(rb, None)
            return True

        # ---- Layer 1: deterministic key / canonical URL ----
        by_key: Dict[str, List[str]] = {}
        for lid in ids:
            for k in self._layer1_keys(self._listings[lid]):
                by_key.setdefault(k, []).append(lid)
        for k, group in by_key.items():
            if len(group) < 2:
                continue
            first = group[0]
            for other in group[1:]:
                # P1-1: the cluster-level invariant guards URL/deterministic
                # matches too — a bare URL match never overrides a conflicting
                # requisition_id / NUTS / location.
                if _try_union(first, other):
                    kind = "deterministic_key" if k.startswith("det:") else "canonical_url"
                    ev = MatchEvidence(layer=1, kind=kind, detail=f"matched on {k}")
                    evidence_by_root[uf.find(first)].append(ev)

        # ---- Layer 2: normalized blocking (exact company+title+location) ----
        by_block: Dict[str, List[str]] = {}
        for lid in ids:
            by_block.setdefault(self._layer2_block_key(self._listings[lid]), []).append(lid)
        for block_key, group in by_block.items():
            # Only merge listings not already unified by Layer 1, and only when
            # the block is non-trivial (all three components present).
            if len(group) < 2 or block_key.startswith("|") or block_key.endswith("|"):
                continue
            first = group[0]
            for other in group[1:]:
                # P1-1: cluster-level invariant (blocks transitive merges).
                if _try_union(first, other):
                    ev = MatchEvidence(layer=2, kind="normalized_block", detail=f"block={block_key}")
                    evidence_by_root[uf.find(first)].append(ev)

        # ---- Layer 3: token-shingle similarity in a date window ----
        # Candidates: pairs sharing (company, location) but in different clusters.
        by_loose: Dict[str, List[str]] = {}
        for lid in ids:
            loose = self._layer3_loose_key(self._listings[lid])
            if loose.strip("|"):
                by_loose.setdefault(loose, []).append(lid)
        for loose, group in by_loose.items():
            if len(group) < 2:
                continue
            for i in range(len(group)):
                for j in range(i + 1, len(group)):
                    a_id, b_id = group[i], group[j]
                    if uf.find(a_id) == uf.find(b_id):
                        continue  # already merged
                    a = self._listings[a_id]
                    b = self._listings[b_id]
                    in_window, delta = within_date_window(a.posted_at, b.posted_at, self.date_window_days)
                    if not in_window:
                        continue
                    # P1 #1: pairwise hard identity guard (conflicting
                    # requisition_id / distinct NUTS or location) before any
                    # fuzzy merge.
                    if not _merge_allowed(a, b):
                        continue
                    sim = jaccard(
                        token_shingles(normalize_title(a.title), self.shingle_n),
                        token_shingles(normalize_title(b.title), self.shingle_n),
                    )
                    if sim >= self.sim_threshold:
                        # P1 #1: a fuzzy merge needs a dated within-window match
                        # OR a corroborating signal (matching requisition_id /
                        # content_hash). No automatic merge on an undated fuzzy
                        # match alone.
                        dated = delta is not None
                        if not dated and not _has_corroboration(a, b):
                            continue
                        # P1-1: cluster-level invariant on the union itself.
                        if _try_union(a_id, b_id):
                            detail = f"sim={sim:.2f} loose={loose}"
                            if not dated:
                                detail += " undated+corroborated"
                            ev = MatchEvidence(
                                layer=3, kind="token_shingle",
                                detail=detail,
                                score=round(sim, 4), date_delta_days=delta,
                            )
                            evidence_by_root[uf.find(a_id)].append(ev)

        # ---- materialise clusters ----
        groups: Dict[str, List[str]] = {}
        for lid in ids:
            groups.setdefault(uf.find(lid), []).append(lid)
        clusters: List[VacancyCluster] = []
        for root, members in groups.items():
            cid = f"cl:{root}"
            clusters.append(
                VacancyCluster(
                    cluster_id=cid,
                    listing_ids=sorted(members),
                    evidence=evidence_by_root.get(root, []),
                )
            )
        clusters.sort(key=lambda c: (-c.size, c.cluster_id))
        return clusters

    # --- convenience -------------------------------------------------------

    def cluster_of(self, listing_id: str, clusters: List[VacancyCluster]) -> Optional[VacancyCluster]:
        for c in clusters:
            if listing_id in c.listing_ids:
                return c
        return None

    def multi_listing_clusters(self, clusters: List[VacancyCluster]) -> List[VacancyCluster]:
        """Clusters that group >1 source listing (the actual dedup wins)."""
        return [c for c in clusters if c.size > 1]