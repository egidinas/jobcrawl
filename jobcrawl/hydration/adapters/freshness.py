#!/usr/bin/env python3
"""
Freshness / sync-window helpers: reusable, offline, dependency-free helpers for
the adapters.

  * A freshness window (default 24 h): a dated posting older than the window is
    dropped. **Missing-date handling: undated postings are KEPT, never dropped**
    (an absent date is unknown, not stale). Matches the explicit-only /
    NULL-vs-not_stated rule.
  * first_seen / last_seen epochs: seen-tracking for delta/dedup across crawl
    cycles.
  * An enabled-ATS filter: only enabled ATS families are synced.
  * Serial request queue (concurrency 1; pairs with the per-provider
    MinGapRateLimiter in probe_verify).
  * A company blocklist keyed on a NORMALIZED name (the Content-Signal / policy
    blocklist).
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set


# ---------------------------------------------------------------------------
# Company-name normalization (blocklist / alias keys)
# ---------------------------------------------------------------------------

_LEGAL_SUFFIXES = re.compile(
    r"\b(gmbh|ag|se|kg|ohg|mbh|s\.a\.r\.l\.|sarl|ltd|limited|llc|inc|incorporated|"
    r"nv|bv|oy|ab|as|a/s|plc|corp|corporation|co|company|holding|holdings|group)\b",
    re.I,
)
_NOISE = re.compile(r"[^a-z0-9äöüß&\s]", re.I)


def normalize_company_name(name: str) -> str:
    """Normalize a company name for blocklist / alias / dedup keys.

    Lowercase, strip legal suffixes and punctuation, collapse whitespace.
    Keyed on the normalized company name.
    """
    n = (name or "").strip().lower()
    n = _LEGAL_SUFFIXES.sub(" ", n)
    n = _NOISE.sub(" ", n)
    n = re.sub(r"\s+", " ", n).strip()
    # Strip leading/trailing standalone separators (e.g. a trailing "&" left
    # after removing "GmbH & Co. KG" legal suffixes).
    n = n.strip(" &.,-")
    return n


# ---------------------------------------------------------------------------
# Freshness window (posting_freshness_hours)
# ---------------------------------------------------------------------------


@dataclass
class FreshnessWindow:
    """Aging rule for dated postings; undated postings are always kept.

    `hours` mirrors `posting_freshness_hours` (default 24). A posting whose
    `posted_at` parses and is older than `hours` is stale (drop); a posting
    with no/ unparseable date is NEVER stale (keep) — missing date is unknown,
    not old.
    """

    hours: float = 24.0

    def is_stale(self, posted_at: Optional[str], now: Optional[datetime] = None) -> bool:
        """True if a dated posting is older than the window. Undated -> False."""
        if not posted_at:
            return False  # missing-date handling: keep undated postings
        dt = _parse_iso(posted_at)
        if dt is None:
            return False  # unparseable date -> treat as unknown, keep
        now = now or datetime.now(timezone.utc)
        age_hours = (now - dt).total_seconds() / 3600.0
        return age_hours > self.hours

    def keep(self, posted_at: Optional[str], now: Optional[datetime] = None) -> bool:
        return not self.is_stale(posted_at, now)


def _parse_iso(value: str) -> Optional[datetime]:
    """Parse a plain ISO-8601 string to an aware UTC datetime, or None."""
    if not value:
        return None
    v = value.strip()
    try:
        if v.endswith("Z"):
            v = v[:-1] + "+00:00"
        dt = datetime.fromisoformat(v)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# Seen-tracking (first_seen_epoch / last_seen_epoch)
# ---------------------------------------------------------------------------


@dataclass
class SeenRecord:
    first_seen_epoch: int
    last_seen_epoch: int
    seen_count: int = 1


class SeenTracker:
    """Tracks first/last-seen epochs per posting key for delta/dedup.

    Seen-tracking: first_seen / last_seen epochs.
    `is_new(key)` is True the first time a key is seen; `touch(key)` records
    the current epoch on every subsequent sighting.
    """

    def __init__(self, clock: Optional[callable] = None):
        self._records: Dict[str, SeenRecord] = {}
        self._clock = clock or (lambda: int(time.time()))

    def is_new(self, key: str) -> bool:
        return key not in self._records

    def touch(self, key: str) -> SeenRecord:
        now = self._clock()
        rec = self._records.get(key)
        if rec is None:
            rec = SeenRecord(first_seen_epoch=now, last_seen_epoch=now)
            self._records[key] = rec
        else:
            rec.last_seen_epoch = now
            rec.seen_count += 1
        return rec

    def age_hours(self, key: str, now: Optional[float] = None) -> Optional[float]:
        rec = self._records.get(key)
        if rec is None:
            return None
        now = now if now is not None else self._clock()
        return (now - rec.first_seen_epoch) / 3600.0

    def __len__(self) -> int:
        return len(self._records)


# ---------------------------------------------------------------------------
# Backend sync ATS filtering (sync_enabled_ats)
# ---------------------------------------------------------------------------


class AtsFilter:
    """Backend sync ATS filtering — only enabled ATS families are synced.

    Mirrors `SyncServiceSettings.sync_enabled_ats` (a JSON list). An empty
    enabled-set means "allow all" (no filter configured).
    """

    def __init__(self, enabled_ats: Optional[List[str]] = None):
        self._enabled = {a.strip().lower() for a in (enabled_ats or []) if a and a.strip()}

    def is_enabled(self, ats: str) -> bool:
        if not self._enabled:
            return True  # no filter configured -> allow all
        return (ats or "").strip().lower() in self._enabled

    def filter_ats(self, ats_list: List[str]) -> List[str]:
        return [a for a in ats_list if self.is_enabled(a)]


# ---------------------------------------------------------------------------
# Company blocklist (blocked_companies)
# ---------------------------------------------------------------------------


class CompanyBlocklist:
    """Company blocklist keyed on normalized names.

    A blocklist table plus our own Content-Signal
    / policy blocklist rule: a blocked company is never crawled.
    """

    def __init__(self, names: Optional[List[str]] = None):
        self._blocked: Set[str] = set()
        for n in (names or []):
            nn = normalize_company_name(n)
            if nn:
                self._blocked.add(nn)

    def add(self, name: str) -> None:
        nn = normalize_company_name(name)
        if nn:
            self._blocked.add(nn)

    def is_blocked(self, name: str) -> bool:
        return normalize_company_name(name) in self._blocked

    def __len__(self) -> int:
        return len(self._blocked)