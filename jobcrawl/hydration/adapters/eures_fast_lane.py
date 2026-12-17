#!/usr/bin/env python3
"""
Fast EURES lane — bulk/regional/delta replacement for the serial per-employer
``eures-lane.mjs`` polling behind its oneshot service.

---------------------------------------------------------------------------
Why the current lane is slow (read-only audit)
---------------------------------------------------------------------------
the EURES lane service (oneshot) runs
``eures_lane_run.sh`` -> ``jobcrawl/crawler/eures-lane.mjs`` every 30 min.
europa.eu's robots.txt asks for ``Crawl-delay: 10`` which policy.mjs honours,
so the lane reads EURES boards ONE AT A TIME, oldest-answer-first, serially.
Each "board" is an employer query (slug ``employer:<NAME>|<cc>``). With ~140+
employers due per run, each costing >=10 s crawl-delay plus response latency
(9–53 s observed), a pass runs ~70 min. The serial per-employer design is the
bottleneck, not europa.eu.

---------------------------------------------------------------------------
What the fast lane changes
---------------------------------------------------------------------------
1. BULK regional fetch — POST /jv-search/search with ``keywords: []``
   (unfiltered) + ``locationCodes: [NUTS country codes]`` + ``sortSearch:
   MOST_RECENT``. One paginated sweep (50/page) returns ALL recent vacancies in
   a region, covering every employer at once — including employers we have no
   slug for (discovery). Request count becomes O(pages-for-the-delta),
   independent of employer count, instead of O(employers).
2. DELTA sync — ``publicationPeriod`` (LAST_DAY / LAST_THREE_DAYS / LAST_WEEK /
   LAST_MONTH) restricts to recently-published vacancies; ``creationDate`` /
   ``lastModificationDate`` (epoch ms) give a client-side watermark for dedup.
3. LOCAL employer/alias matching — after the bulk fetch, each vacancy's
   ``employer`` field is matched against our employer/alias table via the
   ``employer_matcher_fn`` hook (NO extra HTTP). This is where our full
   scope/employer matching machinery plugs in during peer review.

Still honours ``Crawl-delay: 10`` (injectable rate limiter); the win is far
fewer requests + discovery + delta, not removing the robots courtesy.

---------------------------------------------------------------------------
Schema / licensing
---------------------------------------------------------------------------
Request/response follow ``rorar/EURES-API-Documentation`` (OpenAPI 3.1.0, MIT,
read-only reference). Vacancy fields map via ``eures.parse_jobvacancy`` (NUTS
from ``locationMap``, ESCO/ISCO, CEFR). Vacancies are (c) ELA — every record
carries ``ats_type='eures'`` so attribution is preserved.

Status: bulk/delta fetch + local employer matching + lane-answer writing are
COMPLETE and offline-testable (injectable transport + sleeper). A live read is
still a release gate. This module makes NO live network requests by default.
"""

from __future__ import annotations

import gzip
import json
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Set, Tuple

from .base import JobRecord
from .eures import (
    _PAGE_SIZE,
    _SEARCH_URL,
    PUBLICATION_PERIODS,
    build_search_body,
    epoch_ms_to_iso,
    parse_jobvacancy,
)
from .probe_verify import (
    HostConcurrencyLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)

# europa.eu robots.txt Crawl-delay (honoured by policy.mjs in the main repo).
DEFAULT_CRAWL_DELAY_S = 10.0

# EURES pagination ceiling (plan review): a regional bulk partition
# cannot be paginated past ~2,000 jobs. Hitting that ceiling means the partition
# is CAPPED/incomplete. Mirrors resilience.mjs CAPPED_COUNTS (which lists 2000).
#
# adversarial re-review (2026-12-16): a capped partition (or ANY walk that
# cannot prove completeness) is NEVER "resolved" by narrowing the date window
# (LAST_MONTH -> LAST_DAY). That subdivision cannot prove completeness — a
# narrower window silently drops the rows outside it (a 3,000-vacancy parent
# collapsed to 1 recent row and advanced the watermark). Instead a capped /
# unprovable partition is flagged UNRESOLVED, the watermark is withheld, and it
# is routed to the SERIAL per-employer fallback (each employer board is small
# enough to page exhaustively). See _resolve_region + report.serial_fallback_regions.
EURES_PAGINATION_CAP = 2000

# DACH + broad-EU NUTS country codes (ISO 3166-1 alpha-2, lowercase for EURES
# locationCodes). Extend via the regions argument to run().
DACH_REGION = ["de", "at", "ch"]
EU_REGION = [
    "de", "at", "ch", "be", "nl", "lu", "fr", "it", "es", "pt", "dk", "se", "no",
    "fi", "ie", "pl", "cz", "sk", "hu", "ro", "bg", "gr", "hr", "si", "ee", "lv",
    "lt", "is", "li",
]


# ---------------------------------------------------------------------------
# Rate limiter (Crawl-delay)
# ---------------------------------------------------------------------------


class EuresRateLimiter:
    """Enforces a minimum gap between EURES requests (robots Crawl-delay).

    ``sleeper`` is injectable so offline tests can run with a no-op sleeper.
    """

    def __init__(self, crawl_delay_s: float = DEFAULT_CRAWL_DELAY_S, sleeper: Callable[[float], None] = time.sleep):
        self.crawl_delay_s = crawl_delay_s
        self._sleeper = sleeper
        self._last_request_ts: Optional[float] = None
        self.total_waits_s = 0.0

    def wait(self) -> None:
        """Block until the crawl-delay gap since the last request is satisfied."""
        if self._last_request_ts is None:
            self._last_request_ts = time.monotonic()
            return
        elapsed = time.monotonic() - self._last_request_ts
        remaining = self.crawl_delay_s - elapsed
        if remaining > 0:
            self._sleeper(remaining)
            self.total_waits_s += remaining
        self._last_request_ts = time.monotonic()


# ---------------------------------------------------------------------------
# Local employer/alias matching (no HTTP)
# ---------------------------------------------------------------------------


def _norm_name(name: str) -> str:
    """Normalize an employer name for alias matching (lowercase, strip suffixes)."""
    n = (name or "").lower().strip()
    # Drop common legal suffixes / noise.
    n = re.sub(r"\b(gmbh|ag|se|kg|ohg|mbh|s\.a\.r\.l\.|ltd|llc|inc|nv|bv|oy|ab|as)\b", " ", n)
    n = re.sub(r"\b(via eures)\b", " ", n)  # the lane appends "(via EURES)"
    n = re.sub(r"[^a-z0-9äöüß\s]", " ", n)
    n = re.sub(r"\s+", " ", n).strip()
    return n


class EmployerAliasMatcher:
    """Local employer/alias matcher (the ``employer_matcher_fn`` plug-in).

    Builds a normalized-token index from an alias table mapping canonical
    employer keys -> list of known name variants. ``match(employer_name)``
    returns the canonical key when the name matches a known variant (exact
    normalized match or high token overlap), else None.

    This is a deliberately simple stand-in for the full scope/employer matching
    machinery; during peer review swap in the production matcher via the same
    ``match(name) -> Optional[str]`` contract .
    """

    def __init__(self, alias_table: Optional[Dict[str, List[str]]] = None):
        # canonical_key -> set of normalized variants
        self._index: Dict[str, Set[str]] = {}
        if alias_table:
            for canon, variants in alias_table.items():
                self.add(canon, variants)

    def add(self, canonical_key: str, variants: List[str]) -> None:
        self._index.setdefault(canonical_key, set())
        for v in variants:
            nv = _norm_name(v)
            if nv:
                self._index[canonical_key].add(nv)

    def match(self, employer_name: str) -> Optional[str]:
        """Return the canonical employer key for a name, or None if unknown."""
        nv = _norm_name(employer_name)
        if not nv:
            return None
        # Exact normalized match.
        for canon, variants in self._index.items():
            if nv in variants:
                return canon
        # Token-subset match (normalized name is a subset of a variant's tokens
        # or vice-versa) for "BWI GmbH (via EURES)" style suffixed names.
        nv_tokens = set(nv.split())
        best: Optional[str] = None
        best_overlap = 0
        for canon, variants in self._index.items():
            for v in variants:
                vt = set(v.split())
                if not vt or not nv_tokens:
                    continue
                inter = nv_tokens & vt
                if len(inter) >= max(1, min(len(nv_tokens), len(vt))):
                    # one is a subset of the other
                    if len(inter) > best_overlap:
                        best_overlap = len(inter)
                        best = canon
        return best


# ---------------------------------------------------------------------------
# Delta watermark / dedup
# ---------------------------------------------------------------------------


class DeltaWatermark:
    """Tracks the newest creationDate seen per region for client-side dedup."""

    def __init__(self):
        self._max_by_region: Dict[str, int] = {}

    def get(self, region_key: str) -> int:
        return self._max_by_region.get(region_key, 0)

    def update(self, region_key: str, creation_ms: int) -> None:
        if creation_ms > self._max_by_region.get(region_key, 0):
            self._max_by_region[region_key] = creation_ms

    def is_new(self, region_key: str, creation_ms: Optional[int]) -> bool:
        if creation_ms is None:
            return True  # no date -> treat as new (never drop undated postings)
        return creation_ms > self.get(region_key)


# ---------------------------------------------------------------------------
# Region sweep result (P0 #2: explicit partial-pagination detection)
# ---------------------------------------------------------------------------


@dataclass
class RegionSweep:
    """Outcome of one paginated regional sweep.

    A pagination walk is only ``complete`` when it reached a natural end (a
    short or empty page). Hitting ``max_pages`` with a FULL last page means the
    walk was ``truncated`` (more pages may exist). An HTTP/JSON failure sets
    ``error``. A sweep is ``ok`` only when complete and error-free and not
    truncated — that is the condition under which the delta watermark may be
    committed and the lane answer marked ``incomplete: False`` (P0 #1 / #2).
    """

    records: List[Tuple[JobRecord, Dict[str, Any]]] = field(default_factory=list)
    pages: int = 0
    complete: bool = False
    truncated: bool = False
    error: Optional[str] = None
    # EURES 2,000-job pagination ceiling (review): when the partition's
    # numberRecords exceeds EURES_PAGINATION_CAP the walk is `capped` — more
    # jobs exist than this query can return, so it is UNRESOLVED (serial
    # per-employer fallback), never sub-partitioned via a date window.
    capped: bool = False
    number_records: Optional[int] = None
    # P0-2 (adversarial re-review): a prematurely short page (1 of 80
    # expected) or repeated pages (2 x 50 non-distinct rows vs 100 expected
    # unique) must NOT be accepted as complete. When numberRecords is known,
    # the walk collects the UNIQUE vacancy ids; if fewer unique ids than
    # numberRecords were returned, `count_mismatch` is set and the walk is
    # incomplete even though the last page was short.
    count_mismatch: bool = False
    unique_ids_seen: int = 0

    @property
    def ok(self) -> bool:
        return (
            self.error is None
            and self.complete
            and not self.truncated
            and not self.capped
            and not self.count_mismatch
        )

    @property
    def incomplete(self) -> bool:
        """True when the walk was truncated, failed, capped, or count-mismatched."""
        return (
            self.truncated
            or self.error is not None
            or self.capped
            or self.count_mismatch
        )


# ---------------------------------------------------------------------------
# The fast lane
# ---------------------------------------------------------------------------


@dataclass
class FastLaneReport:
    """Summary of one fast-lane run."""

    regions: List[str] = field(default_factory=list)
    publication_period: Optional[str] = None
    pages_fetched: int = 0
    records_seen: int = 0
    records_new: int = 0
    records_deduped: int = 0
    matched_employers: int = 0
    unmatched_employers: int = 0
    requests_made: int = 0
    crawl_delay_wait_s: float = 0.0
    errors: List[str] = field(default_factory=list)
    # EURES 2,000-job cap / unprovable completeness: partitions flagged
    # UNRESOLVED (never silently truncated, never date-window-subdivided).
    capped_partitions: List[str] = field(default_factory=list)
    # review: partitions routed to the SERIAL per-employer fallback. A
    # capped partition (numberRecords > cap) or one that cannot prove
    # completeness (truncated / count-mismatch / errored) is listed here so the
    # caller re-fetches it employer-by-employer (each employer board pages
    # exhaustively) instead of trusting a lossy bulk window.
    serial_fallback_regions: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "regions": self.regions,
            "publication_period": self.publication_period,
            "pages_fetched": self.pages_fetched,
            "records_seen": self.records_seen,
            "records_new": self.records_new,
            "records_deduped": self.records_deduped,
            "matched_employers": self.matched_employers,
            "unmatched_employers": self.unmatched_employers,
            "requests_made": self.requests_made,
            "crawl_delay_wait_s": round(self.crawl_delay_wait_s, 1),
            "errors": self.errors,
            "capped_partitions": self.capped_partitions,
            "serial_fallback_regions": self.serial_fallback_regions,
        }


class EuresFastLane:
    """Bulk/regional/delta EURES fetch with local employer matching.

    Usage (offline, injectable transport + sleeper)::

        lane = EuresFastLane(
            transport=my_mock_transport,
            rate_limiter=EuresRateLimiter(sleeper=lambda s: None),
            employer_matcher=EmployerAliasMatcher(alias_table),
            out_dir=Path("eures-lane-out"),
        )
        report = lane.run(regions=[["de", "at", "ch"]], publication_period="LAST_WEEK")
    """

    def __init__(
        self,
        *,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        rate_limiter: Optional[EuresRateLimiter] = None,
        employer_matcher: Optional[EmployerAliasMatcher] = None,
        out_dir: Optional[Path] = None,
        watermark: Optional[DeltaWatermark] = None,
        max_pages_per_region: int = 40,
        session_id: str = "jobcrawl",
    ):
        self.transport = transport
        self.retry = retry or RetryPolicy()
        self.rate_limiter = rate_limiter or EuresRateLimiter()
        self.employer_matcher = employer_matcher
        self.out_dir = out_dir
        self.watermark = watermark or DeltaWatermark()
        self.max_pages_per_region = max_pages_per_region
        self.session_id = session_id
        self._seen_ids: Set[str] = set()  # cross-region vacancy-id dedup

    # --- bulk fetch (P0 #2: explicit partial-pagination detection) ---------

    def _sweep_region(
        self,
        location_codes: List[str],
        publication_period: Optional[str] = None,
        max_pages: Optional[int] = None,
    ) -> RegionSweep:
        """Sweep one region's bulk feed, returning a RegionSweep with walk status.

        POSTs unfiltered searches (keywords=[]) scoped to `location_codes`
        (NUTS), newest-first, optionally restricted to a `publication_period`
        delta window. Honours the crawl-delay rate limiter between pages.

        The walk status is reported explicitly (P0 #2 + re-review):
          * `complete`       — a natural end (short/empty page) AND the unique
                              vacancy-id count matches numberRecords.
          * `truncated`      — `max_pages` was hit with a FULL last page.
          * `error`          — an HTTP non-200 or JSON decode failure.
          * `count_mismatch` — a premature short page (1 of 80 expected) or
                              repeated pages (2 x 50 non-distinct vs 100 unique)
                              returned FEWER unique vacancies than numberRecords
                              claims. Never accepted as complete (P0-2).
        A failed/truncated/count-mismatched walk is NEVER reported as complete,
        so callers mark the lane answer `incomplete: True` and withhold the
        watermark.
        """
        max_pages = max_pages if max_pages is not None else self.max_pages_per_region
        sweep = RegionSweep()
        seen_jv_ids: Set[str] = set()  # unique vacancy ids collected (P0-2)
        termination = "max_pages"  # default: exhausted pages without a natural end

        for page in range(1, max_pages + 1):
            body = build_search_body(
                keywords=[],  # unfiltered bulk
                location_codes=location_codes,
                publication_period=publication_period,
                page=page,
                sort_search="MOST_RECENT",
                session_id=self.session_id,
            )
            self.rate_limiter.wait()
            status, raw_bytes, _ = _post_search(body, self.transport, self.retry)
            sweep.pages += 1
            if status != 200:
                sweep.error = f"HTTP {status} on page {page}"
                termination = "error"
                break
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                sweep.error = f"JSON decode error on page {page}"
                termination = "error"
                break
            # EURES 2,000-job cap detection: numberRecords is the partition
            # total (same across pages). If it exceeds the pagination ceiling,
            # this query cannot return everything -> the partition is capped
            # (UNRESOLVED -> serial per-employer fallback, never date-subdivided).
            nr = data.get("numberRecords")
            if nr is not None:
                try:
                    sweep.number_records = int(nr)
                    sweep.capped = sweep.number_records > EURES_PAGINATION_CAP
                except (ValueError, TypeError):
                    pass
            jvs = data.get("jvs") or []
            if not jvs:
                termination = "empty_page"  # natural end
                break
            for jv in jvs:
                if not isinstance(jv, dict):
                    continue
                jid = jv.get("id")
                if jid is not None:
                    seen_jv_ids.add(str(jid))
                rec = parse_jobvacancy(jv, json.dumps(jv, ensure_ascii=False))
                if rec is not None:
                    sweep.records.append((rec, jv))
            if len(jvs) < _PAGE_SIZE:
                termination = "short_page"  # natural end
                break
            # Page was full; continue to the next page.

        # Classify the termination (single place, so the count check always runs).
        sweep.unique_ids_seen = len(seen_jv_ids)
        if termination == "error":
            pass  # sweep.error already set; incomplete via `error`
        elif termination in ("empty_page", "short_page"):
            # Natural end. Accept as complete ONLY if the unique-vacancy count
            # is consistent with numberRecords. Fewer unique ids than claimed =
            # a premature short page or repeated pages -> count_mismatch (P0-2).
            if (
                sweep.number_records is not None
                and len(seen_jv_ids) < sweep.number_records
            ):
                sweep.count_mismatch = True
                sweep.complete = False
            else:
                sweep.complete = True
        else:  # "max_pages": exhausted without a short/empty page.
            sweep.truncated = True
        return sweep

    # --- EURES 2,000-job cap: unresolved -> serial per-employer fallback ------

    def _resolve_region(
        self,
        location_codes: List[str],
        publication_period: Optional[str],
        max_pages: Optional[int],
        report: "FastLaneReport",
    ) -> Tuple[List[Tuple[JobRecord, Dict[str, Any]]], bool]:
        """Sweep one region and decide COMPLETE vs UNRESOLVED.

        Returns (records, region_complete). The adversarial re-review
        (2026-12-16) is strict here: a partition that hits the 2,000-job
        pagination cap (numberRecords > EURES_PAGINATION_CAP) — or one that
        cannot prove completeness (truncated / count-mismatch / error) — is
        NEVER "resolved" by narrowing the publicationPeriod date window. That
        subdivision cannot prove completeness and silently drops the rows
        outside the narrower window (a 3,000-vacancy parent collapsed to 1
        recent row and advanced the watermark). Instead:

          * a capped partition is flagged UNRESOLVED in
            report.capped_partitions;
          * every unresolved partition is routed to
            report.serial_fallback_regions (the SERIAL per-employer fallback —
            each employer board is small enough to page exhaustively);
          * region_complete=False, so the watermark is NOT advanced.

        region_complete is True only when the sweep is genuinely ok (complete,
        no error, not truncated, not capped, no count mismatch).
        """
        region_key = ",".join(location_codes)
        try:
            sweep = self._sweep_region(location_codes, publication_period, max_pages)
        except Exception as exc:  # per-region failure must not kill the run
            report.errors.append(f"region {region_key}: {exc}")
            report.serial_fallback_regions.append(region_key)
            return [], False
        report.pages_fetched += sweep.pages
        report.requests_made += sweep.pages
        if sweep.error:
            report.errors.append(f"region {region_key}: {sweep.error}")

        # Completeness cannot be proven (capped / truncated / count-mismatch /
        # error) -> UNRESOLVED. Never date-window-subdivide. Flag + route to the
        # serial per-employer fallback + withhold the watermark.
        if not sweep.ok:
            if sweep.capped:
                report.capped_partitions.append(region_key)
            report.serial_fallback_regions.append(region_key)
            return list(sweep.records), False

        return list(sweep.records), True

    # Backwards-compatible streaming wrapper (yields records; ignores walk
    # status). Prefer `_sweep_region` when the completion status matters.
    def bulk_fetch_region(
        self,
        location_codes: List[str],
        publication_period: Optional[str] = None,
        max_pages: Optional[int] = None,
    ) -> Iterator[Tuple[JobRecord, Dict[str, Any]]]:
        sweep = self._sweep_region(location_codes, publication_period, max_pages)
        return iter(sweep.records)

    # --- employer matching (local, no HTTP) --------------------------------

    def match_record(self, rec: JobRecord) -> Optional[str]:
        """Locally match a fetched record's employer to a canonical key."""
        if self.employer_matcher is None:
            return None
        return self.employer_matcher.match(rec.company)

    # --- lane-answer writing (P0 #2: atomic, reader-compatible, per-employer) --

    def _atomic_write_gzip(self, slug: str, payload: Dict[str, Any], report: "FastLaneReport") -> Optional[Path]:
        """Write one lane-answer json.gz ATOMICALLY (temp file + os.replace).

        The existing crawl-cycle reader (crawl.eures_lane) reads
        `<data>/eures-lane/<hash>.json.gz` files of shape
        {name, slug, at, n, incomplete, jobs:[...]}. Writing via a temp file and
        `os.replace` guarantees a reader never observes a partially-written
        snapshot (either the old or the new full file is visible).
        """
        if self.out_dir is None:
            return None
        import hashlib
        import os

        self.out_dir.mkdir(parents=True, exist_ok=True)
        h = hashlib.sha1(slug.encode("utf-8")).hexdigest()[:16]
        final = self.out_dir / f"{h}.json.gz"
        tmp = self.out_dir / f"{h}.json.gz.{os.getpid()}.tmp"
        try:
            with gzip.open(tmp, "wt", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            os.replace(tmp, final)  # atomic publish
            return final
        except Exception as exc:  # pragma: no cover - defensive
            report.errors.append(f"snapshot {slug}: {exc}")
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return None

    def write_lane_answer(
        self, region_key: str, records: List[JobRecord], incomplete: bool = False
    ) -> Optional[Path]:
        """Write a single region lane-answer (atomic), mirroring eures-lane's format.

        `incomplete` MUST reflect the actual walk status (P0 #2): a truncated or
        failed sweep is written with `incomplete: True`, never False.
        """
        slug = f"bulk:{region_key}"
        payload = {
            "name": f"EURES fast-lane bulk: {region_key}",
            "slug": slug,
            "at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z",
            "n": len(records),
            "incomplete": bool(incomplete),
            "jobs": [r.to_dict() for r in records],
        }
        report = FastLaneReport()
        return self._atomic_write_gzip(slug, payload, report)

    def _write_employer_snapshots(
        self,
        region_key: str,
        matched_pairs: List[Tuple[JobRecord, Optional[str]]],
        incomplete: bool,
        report: "FastLaneReport",
    ) -> bool:
        """Publish reader-compatible PER-EMPLOYER snapshots, atomically.

        The fast lane fetches in bulk but the existing reader expects one answer
        per employer board. Group the fetched records by canonical employer
        (matched) — falling back to provider for unmatched discovery rows — and
        write one atomic snapshot per group. Every snapshot carries the region's
        real `incomplete` status (P0 #2 + release cap: a truncated / failed /
        capped region is never marked complete). Returns True if all wrote ok.
        """
        groups: Dict[str, List[JobRecord]] = {}
        for rec, canon in matched_pairs:
            slug = f"employer:{canon}" if canon else f"bulk:{region_key}:{rec.ats_type or 'unknown'}"
            groups.setdefault(slug, []).append(rec)
        all_ok = True
        now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "000Z"
        for slug, recs in groups.items():
            payload = {
                "name": f"EURES fast-lane: {slug}",
                "slug": slug,
                "at": now_ts,
                "n": len(recs),
                "incomplete": bool(incomplete),  # never mark an incomplete region complete
                "jobs": [r.to_dict() for r in recs],
            }
            if self._atomic_write_gzip(slug, payload, report) is None:
                all_ok = False
        return all_ok

    # --- main run ---------------------------------------------------------

    def run(
        self,
        regions: List[List[str]],
        publication_period: Optional[str] = "LAST_WEEK",
        max_pages_per_region: Optional[int] = None,
    ) -> FastLaneReport:
        """Run the fast lane over one or more regions.

        For each region: FREEZE the previous watermark, sweep the bulk delta
        window, dedup by vacancy id + the frozen watermark, locally match
        employers, publish atomic per-employer lane answers, and commit the new
        watermark ONLY after a fully-validated sweep (P0 #1). Returns a
        FastLaneReport.
        """
        if publication_period is not None and publication_period not in PUBLICATION_PERIODS:
            raise ValueError(f"publication_period must be one of {PUBLICATION_PERIODS}, got {publication_period!r}")

        report = FastLaneReport(publication_period=publication_period)
        for region_codes in regions:
            region_key = ",".join(region_codes)
            report.regions.append(region_key)

            # P0 #1: freeze the previous watermark for the whole sweep. The live
            # watermark is not mutated until the sweep is fully validated.
            frozen_wm = self.watermark.get(region_key)
            max_seen_ms = frozen_wm

            # Resolve the region. A capped / unprovable partition is UNRESOLVED
            # (routed to serial per-employer fallback), never date-subdivided.
            records, region_complete = self._resolve_region(
                region_codes, publication_period, max_pages_per_region, report
            )

            matched_pairs: List[Tuple[JobRecord, Optional[str]]] = []
            for rec, jv in records:
                report.records_seen += 1

                # Vacancy-id dedup (cross-region).
                if rec.ats_id in self._seen_ids:
                    report.records_deduped += 1
                    continue
                self._seen_ids.add(rec.ats_id)

                # P0-1 watermark dedup against the FROZEN value. Effective
                # recency = max(creationDate, lastModificationDate), so an EDITED
                # vacancy (old creation, recent modification) is re-fetched.
                # Timestamp TIES (== frozen_wm) are PRESERVED, not dropped: they
                # may be new vacancies (different id) — the id-dedup above catches
                # true re-runs. Only STRICTLY-older vacancies (no newer
                # modification) are dropped as re-scans. Undated -> kept.
                effective_ms = _effective_ms(jv)
                if effective_ms is not None and effective_ms < frozen_wm:
                    report.records_deduped += 1
                    continue
                if effective_ms is not None and effective_ms > max_seen_ms:
                    max_seen_ms = effective_ms

                # Local employer matching (no HTTP).
                canon = self.match_record(rec)
                matched_pairs.append((rec, canon))
                if canon:
                    report.matched_employers += 1
                else:
                    report.unmatched_employers += 1

            report.records_new += len(matched_pairs)

            # P0 #2 + release: publish atomic, reader-compatible per-employer
            # snapshots. incomplete = the region did not fully resolve.
            writes_ok = True
            if self.out_dir is not None and matched_pairs:
                writes_ok = self._write_employer_snapshots(
                    region_key, matched_pairs, not region_complete, report
                )

            # P0 #1 + P0-1: commit the new watermark ONLY after a fully-validated
            # region (complete, no error, not truncated, not capped, no count
            # mismatch) AND successful snapshot publish. A FAILED publication or
            # an incomplete region leaves the watermark at its previous value so
            # the next run re-attempts the same delta window — never advance (or
            # retry-corrupt) the watermark after a failed snapshot publication.
            if region_complete and writes_ok:
                self.watermark.update(region_key, max_seen_ms)

        report.crawl_delay_wait_s = self.rate_limiter.total_waits_s
        return report


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _creation_ms(jv: Dict[str, Any]) -> Optional[int]:
    """Extract creationDate (epoch ms) from a raw JobVacancy dict."""
    v = jv.get("creationDate")
    try:
        return int(v) if v is not None else None
    except (ValueError, TypeError):
        return None


def _modification_ms(jv: Dict[str, Any]) -> Optional[int]:
    """Extract lastModificationDate (epoch ms) from a raw JobVacancy dict."""
    v = jv.get("lastModificationDate")
    try:
        return int(v) if v is not None else None
    except (ValueError, TypeError):
        return None


def _effective_ms(jv: Dict[str, Any]) -> Optional[int]:
    """Effective recency = max(creationDate, lastModificationDate).

    P0-1 : using the modification date too means an EDITED vacancy (old
    creation, recent modification) is treated as recent and re-fetched. Returns
    None only when neither date is present/parseable (undated -> callers treat
    it as new, never dropping it).
    """
    c = _creation_ms(jv)
    m = _modification_ms(jv)
    if c is None:
        return m
    if m is None:
        return c
    return max(c, m)


def _post_search(
    body: Dict[str, Any],
    transport: Optional[Transport],
    retry: Optional[RetryPolicy],
) -> Tuple[int, bytes, Dict[str, str]]:
    """POST the EURES search body through the shared retry/breaker path."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            _SEARCH_URL,
            provider="eures",
            transport=transport,
            retry=retry,
            method="POST",
            json_body=body,
        )

    return asyncio.run(_go())