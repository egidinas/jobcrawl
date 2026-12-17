#!/usr/bin/env python3
"""
Incremental filtering & lifecycle state for the board crawler.

Offline, dependency-light (stdlib + optional PyYAML for roster files). This
module turns a config-driven board roster into idempotent incremental state:

  * **Board roster schema** (YAML/JSON): per-board sync interval, freshness
    cutoff window, missing-date fallback mode, and the `policy.mjs` flags
    (`enabled`, `search_allowed`, `max_concurrency`).
  * **Content-hash idempotent upserts**: an unchanged posting is `touch`ed
    (last_seen_at bumped), a changed posting is a `version_update` (version
    bumped, content_hash replaced), a new posting is an `insert`, and a
    previously-closed posting that reappears is a `reopen` (never a fresh id —
    the "sneaky returning job" lesson from the Levergreen audit).
  * **Conservative closure tracking**: a posting closes ONLY on an explicit
    signal (`404` / `410` / a past `validThrough`) or after `N` consecutive
    clean sweeps that all omit it. A single-run absence NEVER closes.
  * **3-stage run gate** (`execution_ok` -> `extraction_nonempty` ->
    `contract_accepted`) that fails fast on empty output, so a broken crawl
    can't silently poison state (the Levergreen confirm-active count-gate
    lesson).

Lifecycle patterns audited read-only from `adgramigna/job-board-scraper`
(Levergreen, MIT): `run_hash` per crawl, `created_at`/`updated_at`, the
`is_active` / `days_active` / `posting_length_category` mart, the
`check_sneaky_returning_job` dbt test (re-appearing jobs use the earliest
active date), and the `confirm_active_jobs_per_company_scraped` expected-vs-
actual count test. This module re-expresses those ideas as pure Python.

Nothing here touches the network or the main repo; it is pure state logic.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

# ---------------------------------------------------------------------------
# Timestamps (plain ISO-8601 UTC, no tz-object coercion downstream)
# ---------------------------------------------------------------------------


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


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


# ---------------------------------------------------------------------------
# Board roster schema (config-driven)
# ---------------------------------------------------------------------------

# policy.mjs flags default to the safe side: a board is enabled + search
# allowed only if the config says so, and concurrency defaults to 1 (serial,
# matching the crawler's polite default).
DEFAULT_SYNC_INTERVAL_MIN = 60
DEFAULT_FRESHNESS_CUTOFF_H = 24 * 30  # 30 days
DEFAULT_CLOSURE_MISS_THRESHOLD = 3
MISSING_DATE_MODES = ("keep", "drop", "quarantine")


@dataclass
class BoardConfig:
    """Per-board sync + policy configuration.

    `policy.mjs` flags: `enabled`, `search_allowed`, `max_concurrency`.
    Lifecycle: `sync_interval_minutes`, `freshness_cutoff_hours`,
    `missing_date_mode`, `closure_miss_threshold`.
    """

    provider: str
    board_slug: str
    # policy.mjs flags
    enabled: bool = True
    search_allowed: bool = True
    max_concurrency: int = 1
    # sync / freshness / lifecycle
    sync_interval_minutes: int = DEFAULT_SYNC_INTERVAL_MIN
    freshness_cutoff_hours: int = DEFAULT_FRESHNESS_CUTOFF_H
    missing_date_mode: str = "keep"  # keep | drop | quarantine
    closure_miss_threshold: int = DEFAULT_CLOSURE_MISS_THRESHOLD
    # optional metadata
    name: str = ""
    careers_url: str = ""

    def __post_init__(self) -> None:
        if self.missing_date_mode not in MISSING_DATE_MODES:
            raise ValueError(
                f"missing_date_mode must be one of {MISSING_DATE_MODES}, "
                f"got {self.missing_date_mode!r}"
            )
        if self.max_concurrency < 1:
            raise ValueError("max_concurrency must be >= 1")
        if self.closure_miss_threshold < 2:
            raise ValueError(
                "closure_miss_threshold must be >= 2 (conservative closure: "
                "never close on a single-run absence)"
            )

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.board_slug}"

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class RosterConfig:
    """A board roster: a list of BoardConfig plus roster-level defaults."""

    boards: List[BoardConfig] = field(default_factory=list)
    # Roster-level fallbacks used when a board omits a field.
    default_sync_interval_minutes: int = DEFAULT_SYNC_INTERVAL_MIN
    default_freshness_cutoff_hours: int = DEFAULT_FRESHNESS_CUTOFF_H
    default_closure_miss_threshold: int = DEFAULT_CLOSURE_MISS_THRESHOLD
    # Global policy gate: if False, no board may be crawled regardless of its
    # own `enabled` flag (kill-switch analogue of policy.mjs search_allowed).
    crawler_enabled: bool = True

    def get(self, provider: str, board_slug: str) -> Optional[BoardConfig]:
        for b in self.boards:
            if b.provider == provider and b.board_slug == board_slug:
                return b
        return None

    def crawlable(self, provider: str, board_slug: str) -> bool:
        """True iff the roster is on, the board is enabled, and search allowed."""
        if not self.crawler_enabled:
            return False
        b = self.get(provider, board_slug)
        return bool(b and b.enabled and b.search_allowed)

    def enabled_boards(self) -> List[BoardConfig]:
        return [b for b in self.boards if b.enabled and b.search_allowed]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "crawler_enabled": self.crawler_enabled,
            "default_sync_interval_minutes": self.default_sync_interval_minutes,
            "default_freshness_cutoff_hours": self.default_freshness_cutoff_hours,
            "default_closure_miss_threshold": self.default_closure_miss_threshold,
            "boards": [b.to_dict() for b in self.boards],
        }


def roster_from_dict(data: Dict[str, Any]) -> RosterConfig:
    """Build a RosterConfig from a parsed YAML/JSON dict."""
    boards: List[BoardConfig] = []
    for item in data.get("boards", []) or []:
        boards.append(
            BoardConfig(
                provider=str(item.get("provider", "")).strip(),
                board_slug=str(item.get("board_slug") or item.get("slug") or "").strip(),
                enabled=bool(item.get("enabled", True)),
                search_allowed=bool(item.get("search_allowed", True)),
                max_concurrency=int(item.get("max_concurrency", 1)),
                sync_interval_minutes=int(item.get("sync_interval_minutes", DEFAULT_SYNC_INTERVAL_MIN)),
                freshness_cutoff_hours=int(item.get("freshness_cutoff_hours", DEFAULT_FRESHNESS_CUTOFF_H)),
                missing_date_mode=str(item.get("missing_date_mode", "keep")),
                closure_miss_threshold=int(item.get("closure_miss_threshold", DEFAULT_CLOSURE_MISS_THRESHOLD)),
                name=str(item.get("name", "")),
                careers_url=str(item.get("careers_url", "")),
            )
        )
    return RosterConfig(
        boards=boards,
        default_sync_interval_minutes=int(data.get("default_sync_interval_minutes", DEFAULT_SYNC_INTERVAL_MIN)),
        default_freshness_cutoff_hours=int(data.get("default_freshness_cutoff_hours", DEFAULT_FRESHNESS_CUTOFF_H)),
        default_closure_miss_threshold=int(data.get("default_closure_miss_threshold", DEFAULT_CLOSURE_MISS_THRESHOLD)),
        crawler_enabled=bool(data.get("crawler_enabled", True)),
    )


def load_roster(path: str | Path) -> RosterConfig:
    """Load a roster from a YAML or JSON file (by extension / content)."""
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    data: Any
    if p.suffix.lower() in (".yaml", ".yml"):
        try:
            import yaml  # type: ignore
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError("PyYAML is required to load YAML rosters; use JSON or install pyyaml") from exc
        data = yaml.safe_load(text)
    else:
        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            import yaml  # type: ignore
            data = yaml.safe_load(text)
    if not isinstance(data, dict):
        raise ValueError(f"roster {p} must be a mapping at the top level")
    return roster_from_dict(data)


# ---------------------------------------------------------------------------
# Content hashing
# ---------------------------------------------------------------------------


def content_hash(fields: Dict[str, Any]) -> str:
    """Deterministic content hash over a posting's comparable fields.

    Only the fields that define "is this the same content" are hashed (order-
    independent, JSON-serialised). Volatile fields (observed_at, fetch ts) are
    the caller's responsibility to exclude.
    """
    payload = json.dumps(fields, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Per-posting lifecycle state
# ---------------------------------------------------------------------------

STATUS_ACTIVE = "active"
STATUS_CLOSED = "closed"

ACTION_INSERT = "insert"
ACTION_TOUCH = "touch"
ACTION_VERSION_UPDATE = "version_update"
ACTION_REOPEN = "reopen"


@dataclass
class PostingState:
    """Lifecycle state for one posting (keyed by its global_id)."""

    global_id: str
    content_hash: str
    first_seen_at: str
    last_seen_at: str
    version: int = 1
    status: str = STATUS_ACTIVE
    miss_count: int = 0
    reopen_count: int = 0
    closure_reason: Optional[str] = None
    closed_at: Optional[str] = None
    # provenance (which board/provider last saw it)
    provider: str = ""
    board_slug: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "PostingState":
        return cls(**{k: d[k] for k in cls.__dataclass_fields__ if k in d})


class StateStore:
    """In-memory posting-state store with optional JSON persistence.

    Keyed by global_id. Offline by default; `save`/`load` round-trip to a JSON
    file for incremental runs across process restarts.
    """

    def __init__(self) -> None:
        self._states: Dict[str, PostingState] = {}

    def get(self, global_id: str) -> Optional[PostingState]:
        return self._states.get(global_id)

    def put(self, state: PostingState) -> None:
        self._states[state.global_id] = state

    def __contains__(self, global_id: str) -> bool:
        return global_id in self._states

    def __len__(self) -> int:
        return len(self._states)

    def all(self) -> List[PostingState]:
        return list(self._states.values())

    def active(self) -> List[PostingState]:
        return [s for s in self._states.values() if s.status == STATUS_ACTIVE]

    def closed(self) -> List[PostingState]:
        return [s for s in self._states.values() if s.status == STATUS_CLOSED]

    def save(self, path: str | Path) -> None:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        payload = {"states": [s.to_dict() for s in self._states.values()]}
        p.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")

    @classmethod
    def load(cls, path: str | Path) -> "StateStore":
        store = cls()
        p = Path(path)
        if not p.exists():
            return store
        payload = json.loads(p.read_text(encoding="utf-8"))
        for d in payload.get("states", []):
            st = PostingState.from_dict(d)
            store.put(st)
        return store


# ---------------------------------------------------------------------------
# Idempotent upsert + conservative closure
# ---------------------------------------------------------------------------


def upsert(
    store: StateStore,
    global_id: str,
    c_hash: str,
    *,
    now: Optional[str] = None,
    provider: str = "",
    board_slug: str = "",
) -> str:
    """Idempotent content-hash upsert. Returns the action taken.

    * unseen global_id               -> `insert` (version 1, active)
    * seen, closed, reappears        -> `reopen` (sneaky-returning; keeps first_seen_at)
    * seen, active, hash unchanged   -> `touch` (bump last_seen_at, reset miss_count)
    * seen, active, hash changed     -> `version_update` (version += 1, new hash)
    """
    now = now or now_iso()
    st = store.get(global_id)
    if st is None:
        store.put(
            PostingState(
                global_id=global_id,
                content_hash=c_hash,
                first_seen_at=now,
                last_seen_at=now,
                version=1,
                status=STATUS_ACTIVE,
                provider=provider,
                board_slug=board_slug,
            )
        )
        return ACTION_INSERT

    if st.status == STATUS_CLOSED:
        # Sneaky returning job: reopen, do NOT reset first_seen_at (earliest
        # active date is preserved, per the Levergreen lifecycle lesson).
        st.status = STATUS_ACTIVE
        st.miss_count = 0
        st.reopen_count += 1
        st.closure_reason = None
        st.closed_at = None
        st.content_hash = c_hash
        st.last_seen_at = now
        # Owner is IMMUTABLE after insert (P0 #3): a sighting never reassigns a
        # listing already owned by a board; only an unowned listing is claimable.
        if provider and not st.provider:
            st.provider = provider
        if board_slug and not st.board_slug:
            st.board_slug = board_slug
        return ACTION_REOPEN

    if st.content_hash == c_hash:
        st.last_seen_at = now
        st.miss_count = 0
        # Claim an UNOWNED listing on sighting (owner still never reassigned).
        if provider and not st.provider:
            st.provider = provider
        if board_slug and not st.board_slug:
            st.board_slug = board_slug
        return ACTION_TOUCH

    st.version += 1
    st.content_hash = c_hash
    st.last_seen_at = now
    st.miss_count = 0
    # Owner is IMMUTABLE after insert (P0 #3): never reassign a listing owned by
    # a board; only claim an unowned one.
    if provider and not st.provider:
        st.provider = provider
    if board_slug and not st.board_slug:
        st.board_slug = board_slug
    return ACTION_VERSION_UPDATE


def record_absence(store: StateStore, global_id: str, threshold: int) -> bool:
    """Record one clean sweep that omitted `global_id`. Returns True if closed.

    Conservative closure: the posting closes only once `miss_count` reaches
    `threshold` (>= 2 recommended; a single-run absence never closes). An
    already-closed posting is left closed.
    """
    st = store.get(global_id)
    if st is None or st.status == STATUS_CLOSED:
        return False
    st.miss_count += 1
    if st.miss_count >= max(2, threshold):
        st.status = STATUS_CLOSED
        st.closure_reason = f"consecutive_absence>={max(2, threshold)}"
        st.closed_at = now_iso()
        return True
    return False


def close_explicit(store: StateStore, global_id: str, reason: str) -> bool:
    """Close on an explicit signal: `404`, `410`, or a past `validThrough`.

    Returns True if the state changed to closed.
    """
    st = store.get(global_id)
    if st is None:
        return False
    if reason not in ("404", "410") and not reason.startswith("validThrough"):
        raise ValueError(f"explicit closure reason must be 404/410/validThrough*, got {reason!r}")
    st.status = STATUS_CLOSED
    st.closure_reason = reason
    st.closed_at = now_iso()
    return True


def valid_through_expired(valid_through: Optional[str], now: Optional[datetime] = None) -> bool:
    """True if a `validThrough` date is in the past (an explicit closure signal)."""
    dt = _parse_iso(valid_through)
    if dt is None:
        return False  # missing/unparseable validThrough is NOT a closure signal
    now = now or datetime.now(timezone.utc)
    return dt < now


def apply_sweep(
    store: StateStore,
    seen: Dict[str, str],
    board_key: Tuple[str, str],
    *,
    sweep_complete: bool = False,
    threshold: int = DEFAULT_CLOSURE_MISS_THRESHOLD,
    now: Optional[str] = None,
) -> Dict[str, int]:
    """Apply one crawl sweep of a SINGLE board to the state store.

    `board_key` = (provider, board_slug) being swept. `seen` maps global_id ->
    content_hash for every posting observed ON THAT BOARD this run.

    Board-scoped, completion-gated (P0 #3, adversarial re-review):
      * `sweep_complete` DEFAULTS TO FALSE. Misses are applied ONLY after an
        explicit `sweep_complete=True` — a partial / failed / truncated /
        unmarked sweep proves nothing, so nothing drifts toward closure by
        default. (NEVER default to complete.)
      * Miss increments are scoped strictly to postings OWNED by `board_key`. A
        posting owned by a different board is never marked missed here.
      * Cross-board identity reassignment is FORBIDDEN: a `seen` global_id that
        is OWNED by a different board is SKIPPED entirely — this board's sweep
        never mutates (owner / content_hash / version) or reassigns another
        board's listing. Unowned listings remain claimable.

    Returns a dict of action counts.
    """
    now = now or now_iso()
    provider, board_slug = board_key
    counts = {ACTION_INSERT: 0, ACTION_TOUCH: 0, ACTION_VERSION_UPDATE: 0, ACTION_REOPEN: 0, "miss": 0, "closed": 0}

    # Upsert everything seen on this board — but SKIP any global_id OWNED by a
    # DIFFERENT board (a cross-board sighting: this sweep has no authority over
    # it, so it must not mutate or reassign that listing).
    for gid, c_hash in seen.items():
        existing = store.get(gid)
        if existing is not None and (existing.provider or existing.board_slug):
            if existing.provider != provider or existing.board_slug != board_slug:
                continue  # owned by another board -> never mutate / reassign
        action = upsert(store, gid, c_hash, now=now, provider=provider, board_slug=board_slug)
        counts[action] += 1

    # Miss increments: only this board's OWN postings, only after an EXPLICIT
    # complete sweep (sweep_complete defaults to False).
    if sweep_complete:
        for gid in list(store._states.keys()):
            if gid in seen:
                continue
            st = store.get(gid)
            if st is None:
                continue
            # Scope strictly to the board being swept.
            if st.provider != provider or st.board_slug != board_slug:
                continue
            counts["miss"] += 1
            if record_absence(store, gid, threshold):
                counts["closed"] += 1
    return counts


# ---------------------------------------------------------------------------
# Freshness cutoff window + missing-date fallback mode
# ---------------------------------------------------------------------------


def in_freshness_window(
    posted_at: Optional[str],
    cutoff_hours: int,
    missing_date_mode: str = "keep",
    *,
    now: Optional[datetime] = None,
) -> bool:
    """Whether a posting falls inside the sync's freshness cutoff window.

    `missing_date_mode` is the fallback when `posted_at` is absent/unparseable:
      * `keep`       -> treat as in-window (never drop undated postings)
      * `drop`       -> treat as out-of-window
      * `quarantine` -> treat as out-of-window (caller should quarantine, not drop)
    """
    dt = _parse_iso(posted_at)
    if dt is None:
        return missing_date_mode == "keep"
    now = now or datetime.now(timezone.utc)
    age_hours = (now - dt).total_seconds() / 3600.0
    return age_hours <= cutoff_hours


# ---------------------------------------------------------------------------
# 3-stage run gate (fails fast on empty output)
# ---------------------------------------------------------------------------


@dataclass
class GateStage:
    name: str
    ok: bool
    detail: str = ""
    skipped: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class RunGateResult:
    passed: bool
    stages: List[GateStage] = field(default_factory=list)
    failed_fast: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {"passed": self.passed, "failed_fast": self.failed_fast,
                "stages": [s.to_dict() for s in self.stages]}

    @property
    def first_failure(self) -> Optional[GateStage]:
        for s in self.stages:
            if not s.ok and not s.skipped:
                return s
        return None


class RunGate:
    """3-stage run gate: execution_ok -> extraction_nonempty -> contract_accepted.

    Fails fast: stages are evaluated in order; the first failure marks the
    remaining stages `skipped` and the whole gate failed. An empty extraction
    (stage 2) therefore never reaches contract evaluation or state mutation.
    """

    STAGE_EXECUTION = "execution_ok"
    STAGE_EXTRACTION = "extraction_nonempty"
    STAGE_CONTRACT = "contract_accepted"

    @staticmethod
    def stage_execution(no_fatal_errors: bool, detail: str = "") -> GateStage:
        return GateStage(RunGate.STAGE_EXECUTION, bool(no_fatal_errors), detail or ("crawl completed" if no_fatal_errors else "fatal crawl error"))

    @staticmethod
    def stage_extraction(n_records: int) -> GateStage:
        ok = n_records > 0
        return GateStage(RunGate.STAGE_EXTRACTION, ok, f"{n_records} records extracted" if ok else "EMPTY extraction — failing fast")

    @staticmethod
    def stage_contract(expected: Optional[int], actual: int, schema_ok: bool = True, tolerance: float = 0.0) -> GateStage:
        """Contract stage: schema valid AND (optionally) actual count close to
        the source's expected count (the Levergreen confirm-active gate).

        `expected=None` skips the count comparison (schema-only). `tolerance`
        is the allowed fraction shortfall (0.0 = exact).
        """
        problems: List[str] = []
        if not schema_ok:
            problems.append("schema invalid")
        if expected is not None and expected > 0:
            shortfall = (expected - actual) / expected
            if shortfall > tolerance:
                problems.append(f"count shortfall: {actual}/{expected} ({shortfall:.0%} missing)")
        ok = not problems
        return GateStage(RunGate.STAGE_CONTRACT, ok, "; ".join(problems) if problems else f"contract ok ({actual} records)")

    @staticmethod
    def evaluate(stages: List[GateStage]) -> RunGateResult:
        result_stages: List[GateStage] = []
        passed = True
        failed_fast = False
        for s in stages:
            if passed and s.ok:
                result_stages.append(s)
                continue
            if not passed:
                # Already failed: mark remaining as skipped.
                skipped = GateStage(s.name, False, "skipped (earlier stage failed)", skipped=True)
                result_stages.append(skipped)
                failed_fast = True
                continue
            # First failing stage.
            result_stages.append(s)
            passed = False
            # The extraction stage failing is the canonical "fail fast on empty".
            if s.name == RunGate.STAGE_EXTRACTION:
                failed_fast = True
        return RunGateResult(passed=passed, stages=result_stages, failed_fast=failed_fast)

    @classmethod
    def run(
        cls,
        *,
        no_fatal_errors: bool,
        n_records: int,
        expected: Optional[int] = None,
        schema_ok: bool = True,
        tolerance: float = 0.0,
    ) -> RunGateResult:
        """Build + evaluate the 3 stages in order (the common entry point)."""
        stages = [
            cls.stage_execution(no_fatal_errors),
            cls.stage_extraction(n_records),
            cls.stage_contract(expected, n_records, schema_ok, tolerance),
        ]
        return cls.evaluate(stages)