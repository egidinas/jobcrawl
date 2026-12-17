"""
Board/provider adapters (offline-testable; the fetch transport is injectable).

Modules:
  base           — BoardAdapter base class + canonical JobRecord schema
  registry       — provider registry, detect(url), resolve(entry), entry_for
  probe_verify   — probe+verify, async fetch, retry/backoff, circuit breaker,
                   MinGapRateLimiter (per-provider minimum-gap rate limiting)
  typed_client   — typed client stub pattern for custom/reverse-engineered endpoints
  freshness      — freshness window / seen-tracking / ATS filter / company blocklist
  personio       — Personio adapter
  softgarden     — Softgarden adapter
  teamtailor     — Teamtailor adapter (+ Content-Signal search=no blocklist)
  join_com       — join.com adapter
  eures          — EURES adapter (+ NUTS code)
  bundesagentur  — Bundesagentur für Arbeit adapter
  company_pages  — ATS-direct employer-watchlist pattern (Greenhouse/Lever/
                   SmartRecruiters/Oracle HCM)
  sap_hr_cloud   — SAP HR Cloud / SuccessFactors (DACH enterprise)
  bamboohr       — BambooHR adapter (long-tail)
  adp            — ADP Workforce Now adapter (cid/ccId, long-tail)
  icims          — iCIMS adapter (iframe pagination, long-tail)
  eures_fast_lane — bulk/regional/delta EURES replacement for eures-lane.mjs

The package makes no live network requests by itself; the fetch transport is injectable.
"""

from .base import BoardAdapter, JobRecord
from .registry import BoardEntry, detect, resolve, entry_for, registered_providers, get_adapter
from .probe_verify import (
    ProbeResult,
    RetryPolicy,
    CircuitBreaker,
    MinGapRateLimiter,
    probe_and_verify,
)
from .freshness import (
    FreshnessWindow,
    SeenTracker,
    AtsFilter,
    CompanyBlocklist,
    normalize_company_name,
)
from .eures_fast_lane import (
    EuresFastLane,
    EuresRateLimiter,
    EmployerAliasMatcher,
    DeltaWatermark,
    FastLaneReport,
)

__all__ = [
    "BoardAdapter",
    "JobRecord",
    "BoardEntry",
    "detect",
    "resolve",
    "entry_for",
    "registered_providers",
    "get_adapter",
    "ProbeResult",
    "RetryPolicy",
    "CircuitBreaker",
    "MinGapRateLimiter",
    "probe_and_verify",
    "FreshnessWindow",
    "SeenTracker",
    "AtsFilter",
    "CompanyBlocklist",
    "normalize_company_name",
    "EuresFastLane",
    "EuresRateLimiter",
    "EmployerAliasMatcher",
    "DeltaWatermark",
    "FastLaneReport",
]