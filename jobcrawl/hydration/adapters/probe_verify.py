#!/usr/bin/env python3
"""
Probe + verify helper and the resilience layer (async fetch, retry/backoff,
per-host concurrency, circuit breaker).

Mirrors the main-repo patterns (read-only reference):
  * jobcrawl/crawler/ats-resolve.mjs -> probe+verify company-name check,
    tiered slug resolution, dry-run default
  * jobcrawl/crawler/resilience.mjs  -> circuit breakers (per-host / per-provider)
  * jobcrawl/crawler/hostbackoff.mjs -> per-host backoff escalation

This module is the network layer. It makes NO live requests in tests (see
test_adapters.py); the fetch function is injectable so the whole pipeline can
be exercised against fixtures or a mock transport.
"""

from __future__ import annotations
from .base import USER_AGENT

import asyncio
import json
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Probe result
# ---------------------------------------------------------------------------


@dataclass
class ProbeResult:
    """Outcome of probing a board URL before committing to a crawl."""

    ok: bool
    provider: str = ""
    board_name: str = ""          # company name observed on the board
    jobs: int = 0                 # number of jobs seen (0 = empty board)
    status_code: Optional[int] = None
    error: Optional[str] = None
    raw_excerpt: str = ""         # first N bytes of the response (for audit)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "ok": self.ok,
            "provider": self.provider,
            "board_name": self.board_name,
            "jobs": self.jobs,
            "status_code": self.status_code,
            "error": self.error,
        }


# ---------------------------------------------------------------------------
# Retry / backoff policy
# ---------------------------------------------------------------------------


@dataclass
class RetryPolicy:
    """Exponential backoff with jitter, honoring Retry-After when present."""

    max_attempts: int = 3
    base_delay_s: float = 1.0
    max_delay_s: float = 60.0
    jitter: float = 0.25           # +/- fraction of the computed delay

    def delay_for(self, attempt: int, retry_after: Optional[float] = None) -> float:
        """Delay before retry `attempt` (1-based). Honors Retry-After if given."""
        if retry_after is not None and retry_after > 0:
            return min(retry_after, self.max_delay_s)
        delay = self.base_delay_s * (2 ** (attempt - 1))
        delay = min(delay, self.max_delay_s)
        # Add jitter: delay * (1 +/- jitter * uniform(0,1))
        import random
        delay *= 1.0 + self.jitter * (random.random() * 2 - 1)
        return max(0.0, delay)


# ---------------------------------------------------------------------------
# Circuit breaker (per-host / per-provider)
# ---------------------------------------------------------------------------


@dataclass
class CircuitBreaker:
    """Simple consecutive-failure circuit breaker.

    Trips OPEN after `failure_threshold` consecutive failures; stays OPEN for
    `reset_timeout_s`; then allows a single HALF_OPEN probe. Mirrors the
    resilience.mjs pattern (per-host for carrier ATS, per-provider for shared).
    """

    failure_threshold: int = 5
    reset_timeout_s: float = 300.0
    _failures: int = 0
    _opened_at: Optional[float] = None

    @property
    def state(self) -> str:
        if self._opened_at is None:
            return "closed"
        if time.monotonic() - self._opened_at >= self.reset_timeout_s:
            return "half_open"
        return "open"

    def allow(self) -> bool:
        st = self.state
        if st == "closed":
            return True
        if st == "half_open":
            return True  # allow one probe
        return False

    def record_success(self) -> None:
        self._failures = 0
        self._opened_at = None

    def record_failure(self) -> None:
        self._failures += 1
        if self._failures >= self.failure_threshold and self._opened_at is None:
            self._opened_at = time.monotonic()


# Per-host and per-provider breaker registries.
_HOST_BREAKERS: Dict[str, CircuitBreaker] = {}
_PROVIDER_BREAKERS: Dict[str, CircuitBreaker] = {}

# Carrier ATS providers keyed per-host (each tenant is its own host); shared-API
# providers keyed per-provider. Mirrors resilience.mjs PER_HOST set.
_PER_HOST_PROVIDERS = {"successfactors", "workday", "oracle", "jibe", "phenom",
                       "career_site", "csod", "radancy", "jsonld_direct",
                       "paginated_list", "sitemap"}


def get_host_breaker(host: str) -> CircuitBreaker:
    return _HOST_BREAKERS.setdefault(host, CircuitBreaker())


def get_provider_breaker(provider: str) -> CircuitBreaker:
    return _PROVIDER_BREAKERS.setdefault(provider, CircuitBreaker())


def breaker_for(provider: str, host: str) -> CircuitBreaker:
    """Return the right breaker: per-host for carrier ATS, per-provider else."""
    if provider in _PER_HOST_PROVIDERS:
        return get_host_breaker(host)
    return get_provider_breaker(provider)


# ---------------------------------------------------------------------------
# Per-host concurrency semaphore
# ---------------------------------------------------------------------------


class HostConcurrencyLimiter:
    """Bounds concurrent in-flight requests per host (courtesy / anti-429)."""

    def __init__(self, per_host: int = 2):
        self.per_host = per_host
        self._sems: Dict[str, asyncio.Semaphore] = {}

    def sem(self, host: str) -> asyncio.Semaphore:
        if host not in self._sems:
            self._sems[host] = asyncio.Semaphore(self.per_host)
        return self._sems[host]


# ---------------------------------------------------------------------------
# Per-provider minimum-gap rate limiter
# ---------------------------------------------------------------------------


class MinGapRateLimiter:
    """Enforces a minimum wall-clock gap between requests to one provider.

    Each enterprise ATS carries its own minimum gap and every call is funnelled
    through one shared queue. europa.eu's robots.txt asks for a
    10 s Crawl-delay; enterprise ATSs (iCIMS / BambooHR / ADP) are
    treated more conservatively, at ~60 s. This limiter generalises both.

    ``sleeper`` is injectable so offline tests run with a no-op sleeper.
    """

    def __init__(self, min_gap_s: float, sleeper: Callable[[float], None] = time.sleep):
        self.min_gap_s = min_gap_s
        self._sleeper = sleeper
        self._last_ts: Optional[float] = None
        self.total_wait_s = 0.0

    def wait(self) -> None:
        """Block until the minimum gap since the previous request is met."""
        now = time.monotonic()
        if self._last_ts is not None:
            remaining = self.min_gap_s - (now - self._last_ts)
            if remaining > 0:
                self._sleeper(remaining)
                self.total_wait_s += remaining
        self._last_ts = time.monotonic()


# ---------------------------------------------------------------------------
# P1 #3 — parity with native policy.mjs / resilience.mjs / hostbackoff.mjs
# ---------------------------------------------------------------------------
# These mirror the main-repo crawler's resilience contracts (read-only
# reference: jobcrawl/crawler/{resilience,hostbackoff,policy}.mjs) so the
# reference impl does not diverge from production retry/policy semantics.

# Triage classes (resilience.mjs classifyError). EMPTY_OK (0 jobs) is not an
# error class — the caller counts it.
TRIAGE_DNS = "DNS"
TRIAGE_TIMEOUT_TLS = "TIMEOUT_TLS"
TRIAGE_WAF = "WAF"                # 403 / 429 / 503-with-Retry-After
TRIAGE_HTTP_4XX = "HTTP_4XX"
TRIAGE_MOVED = "MOVED"            # 404 / 410 / 3xx / redirect loop (dead/relocated)
TRIAGE_HTTP_5XX = "HTTP_5XX"
TRIAGE_PARSE = "PARSE"
TRIAGE_POLICY = "POLICY"          # opt-out / login / robots-strict / cooldown / ssrf
TRIAGE_CONFIG = "CONFIG"          # unusable entry (bad slug, no supported ATS)
TRIAGE_OTHER = "OTHER"

# Backoff / cooldown constants (parity).
BACKOFF_CYCLES = [1, 2, 4, 8]     # resilience.mjs BACKOFF (skip cycles by level)
MAX_FACTOR = 4                    # hostbackoff.mjs MAX_FACTOR
MAX_COOLDOWN_WAIT_S = 20.0        # policy.mjs MAX_COOLDOWN_WAIT_MS (fail at once > 20s left)
MAX_SLOT_WAIT_S = 60.0            # policy.mjs MAX_SLOT_WAIT_MS (crawl-delay slot)
WAF_BASE_429_S = 30.0             # policy.mjs default hold for 429
WAF_BASE_503_S = 10.0             # policy.mjs default hold for 503

# Breaker keying / exemptions (resilience.mjs).
PER_HOST_PROVIDERS = {"jsonld_direct", "paginated_list", "sitemap", "successfactors"}
PLATFORM_PROVIDERS = {"successfactors"}
PLATFORM_MIN_HOSTS = 6
EXEMPT_PROVIDERS = {"eures", "usajobs"}   # never trip the breaker


@dataclass
class Triage:
    """One triaged fetch failure: {cls, code, detail} (resilience.mjs shape)."""

    cls: str
    code: str = ""
    detail: str = ""

    def to_dict(self) -> Dict[str, str]:
        return {"cls": self.cls, "code": self.code, "detail": self.detail}


# Policy exception family (policy.mjs PolicyError / RobotsError / NoFetchError /
# CooldownError). POLICY refusals are NEVER retried.
class PolicyRefused(Exception):
    """Refused by crawl policy (opt-out, login page, robots-strict, egress guard)."""


class CooldownExceeded(PolicyRefused):
    """A host cooldown with more than MAX_COOLDOWN_WAIT_S left: fail at once."""


class ConfigError(Exception):
    """The board entry itself is unusable (bad slug, no supported ATS)."""


def _header_has_retry_after(headers: Optional[Dict[str, str]]) -> bool:
    if not headers:
        return False
    return any(k.lower() == "retry-after" for k in headers)


def classify_status(status: int, headers: Optional[Dict[str, str]] = None) -> Triage:
    """Triage an HTTP status into a resilience.mjs class.

    2xx -> empty cls (success). 403/429 (and 503 w/ Retry-After) -> WAF;
    404/410/3xx -> MOVED; >=500 -> HTTP_5XX; other 4xx -> HTTP_4XX.
    """
    n = int(status)
    if 200 <= n < 300:
        return Triage("", "", f"HTTP {n}")
    if n in (403, 429) or (n == 503 and _header_has_retry_after(headers)):
        return Triage(TRIAGE_WAF, str(n), f"HTTP {n}")
    if n == 404 or n == 410 or (300 <= n < 400):
        return Triage(TRIAGE_MOVED, str(n), f"HTTP {n}")
    if n >= 500:
        return Triage(TRIAGE_HTTP_5XX, str(n), f"HTTP {n}")
    if n >= 400:
        return Triage(TRIAGE_HTTP_4XX, str(n), f"HTTP {n}")
    return Triage(TRIAGE_OTHER, "", f"HTTP {n}")


def classify_error(exc: BaseException) -> Triage:
    """Triage an exception into a resilience.mjs class (DNS/TIMEOUT_TLS/POLICY/
    CONFIG/PARSE/OTHER)."""
    if isinstance(exc, CooldownExceeded) or isinstance(exc, PolicyRefused):
        return Triage(TRIAGE_POLICY, type(exc).__name__, str(exc))
    if isinstance(exc, ConfigError):
        return Triage(TRIAGE_CONFIG, "", str(exc))
    code = str(getattr(exc, "code", "") or "")
    msg = str(exc)
    low = msg.lower()
    if any(t in (code + low) for t in ("enotfound", "eai_again", "getaddrinfo")):
        return Triage(TRIAGE_DNS, code or "ENOTFOUND", msg)
    if any(t in low for t in ("timed out", "timeout", "aborted", "etimedout", "econnrefused",
                              "econnreset", "ehostunreach", "enetunreach", "certificate", "cert_",
                              "tls", "ssl", "socket", "epipe", "terminated", "fetch failed")):
        return Triage(TRIAGE_TIMEOUT_TLS, code or ("timeout" if ("timeout" in low or "timed out" in low) else ""), msg)
    if isinstance(exc, (ValueError, SyntaxError, TypeError)) or any(
        t in low for t in ("json", "parse", "schema", "no listing", "unexpected", "cannot read", "is not iterable")
    ):
        return Triage(TRIAGE_PARSE, "", msg)
    return Triage(TRIAGE_OTHER, "", msg)


class HostBackoff:
    """Escalating per-host hold after HTTP 429/503 (parity with hostbackoff.mjs).

    A refusal AFTER the previous hold ran out doubles the next default hold, up
    to MAX_FACTOR x base (30->60->120 for 429; 10->20->40 for 503). Refusals of
    one burst (while a hold is already set) count once. A served response resets
    the streak. A server Retry-After always wins when present.
    """

    def __init__(self, now: Optional[Callable[[], float]] = None):
        self._now = now or time.time
        self._until: Dict[str, float] = {}
        self._streak: Dict[str, int] = {}

    def refused(self, host: str, base_sec: float, hint_sec: Optional[float] = None) -> float:
        t = self._now()
        held = self._until.get(host, 0) > t
        if held:
            secs = hint_sec if hint_sec is not None else base_sec
        else:
            n = self._streak.get(host, 0)
            factor = min(2 ** n, MAX_FACTOR)
            self._streak[host] = n + 1
            secs = hint_sec if hint_sec is not None else base_sec * factor
        if secs > 0:
            self._until[host] = max(self._until.get(host, 0), t + secs)
        return secs

    def served(self, host: str) -> None:
        self._streak.pop(host, None)

    def remaining(self, host: str) -> float:
        return max(0.0, self._until.get(host, 0) - self._now())

    def sweep(self) -> None:
        t = self._now()
        for h in list(self._until):
            if self._until[h] <= t and h not in self._streak:
                del self._until[h]


class ProviderBreaker:
    """Cycle-level provider circuit breaker (parity with resilience.mjs makeBreaker).

    Trips when >=50% (min 3) of one provider's boards, among those tried in a
    cycle, fail with the SAME class; the rest are skipped for
    BACKOFF_CYCLES[level-1] cycles (a trip while still failing doubles; a clean
    cycle resets). Two-step confirm-retry: `record` returns a candidate key, the
    caller retries one board and `commit(key, still_failing)` decides. CONFIG /
    POLICY failures say nothing about the provider and are excluded. EXEMPT
    providers (eures/usajobs) never trip. Keyed per-provider, or provider@host
    for PER_HOST providers; PLATFORM providers also keep a broad key.
    """

    def __init__(self) -> None:
        self.cycle = 0
        self._run: Dict[str, Dict[str, Any]] = {}
        self._state: Dict[str, Dict[str, Any]] = {}

    def new_cycle(self) -> int:
        self.cycle += 1
        self._run = {}
        return self.cycle

    def key_of(self, provider: str, host: str) -> str:
        if provider in PER_HOST_PROVIDERS:
            return f"{provider}@{host or '?'}"
        return provider

    def _r(self, key: str) -> Dict[str, Any]:
        return self._run.setdefault(
            key, {"tried": 0, "ok": 0, "fails": {}, "hosts": {}, "skipped": 0, "tripped": None, "pending": None}
        )

    def is_open(self, key: str) -> bool:
        run = self._run.get(key)
        if run and run.get("tripped"):
            return True
        st = self._state.get(key)
        return bool(st and self.cycle <= st.get("open_until", 0))

    def should_skip(self, provider: str, host: str) -> bool:
        if provider in EXEMPT_PROVIDERS:
            return False
        if provider in PLATFORM_PROVIDERS and self.is_open(provider):
            self._r(provider)["skipped"] += 1
            return True
        k = self.key_of(provider, host)
        if self.is_open(k):
            self._r(k)["skipped"] += 1
            return True
        return False

    def record(self, provider: str, host: str, ok: bool, triage: Optional[Triage]) -> Optional[str]:
        if provider in EXEMPT_PROVIDERS:
            return None
        k = self.key_of(provider, host)
        x = self._r(k)
        if ok:
            x["tried"] += 1
            x["ok"] += 1
            return None
        cls = triage.cls if triage else TRIAGE_OTHER
        if cls in (TRIAGE_CONFIG, TRIAGE_POLICY):
            return None  # says nothing about the provider
        x["tried"] += 1
        x["fails"][cls] = x["fails"].get(cls, 0) + 1
        if provider in PLATFORM_PROVIDERS and k != provider:
            p = self._r(provider)
            p["tried"] += 1
            p["fails"][cls] = p["fails"].get(cls, 0) + 1
            p["hosts"].setdefault(cls, set()).add(host or "?")
        n = x["fails"][cls]
        if not x["tripped"] and not x["pending"] and n >= 3 and n / x["tried"] >= 0.5:
            x["pending"] = {"cls": cls, "n": n, "tried": x["tried"]}
            return k
        return None

    def commit(self, key: str, still_failing: bool) -> None:
        x = self._r(key)
        pend = x.get("pending")
        x["pending"] = None
        if not pend:
            return
        if not still_failing:
            x["fails"][pend["cls"]] = 0  # transient burst; reset that class count
            return
        level = min(4, self._state.get(key, {}).get("level", 0) + 1)
        wait = BACKOFF_CYCLES[level - 1]
        x["tripped"] = {"cls": pend["cls"], "level": level, "wait": wait}
        self._state[key] = {"level": level, "cls": pend["cls"], "open_until": self.cycle + wait}

    def finish_recovery(self) -> None:
        for k, x in self._run.items():
            st = self._state.get(k)
            if (st and not x.get("tripped") and x["tried"] >= 1
                    and x["ok"] / x["tried"] >= 0.5 and self.cycle > st.get("open_until", 0)):
                del self._state[k]


# Module-level default host cooldown (parity with policy.mjs's shared per-host
# cooldown). Injectable per-call via fetch_with_retry(host_backoff=...).
_DEFAULT_HOST_BACKOFF = HostBackoff()


# ---------------------------------------------------------------------------
# Async fetch with retry + backoff + breaker + concurrency
# ---------------------------------------------------------------------------

# Injectable transport:
#   async (url, headers, method, body_bytes) -> (status_code, body_bytes, headers)
# `method` is "GET"/"POST"/...; `body_bytes` is the serialized request body (or
# None for GET). POST support lets the EURES bulk-search lane call the
# POST /jv-search/search endpoint through the same retry/breaker/concurrency path.
Transport = Callable[
    [str, Dict[str, str], str, Optional[bytes]],
    Awaitable[Tuple[int, bytes, Dict[str, str]]],
]

# Default transport raises (no live network in this reference impl).
def _no_network_transport(
    url: str, headers: Dict[str, str], method: str, body_bytes: Optional[bytes]
) -> Awaitable[Tuple[int, bytes, Dict[str, str]]]:
    async def _impl() -> Tuple[int, bytes, Dict[str, str]]:
        raise RuntimeError(
            "probe_verify: no transport configured. Inject a transport via "
            "fetch_with_retry(transport=...) or set DEFAULT_TRANSPORT. "
            "This reference implementation makes no live network requests."
        )
    return _impl()


DEFAULT_TRANSPORT: Optional[Transport] = None


def _host_of(url: str) -> str:
    import re
    u = re.sub(r"^https?://", "", url, flags=re.I)
    return u.split("/", 1)[0].split("?", 1)[0].lower()


async def fetch_with_retry(
    url: str,
    *,
    provider: str = "",
    transport: Optional[Transport] = None,
    retry: Optional[RetryPolicy] = None,
    limiter: Optional[HostConcurrencyLimiter] = None,
    headers: Optional[Dict[str, str]] = None,
    method: str = "GET",
    json_body: Optional[Dict[str, Any]] = None,
    host_backoff: Optional[HostBackoff] = None,
) -> Tuple[int, bytes, Dict[str, str]]:
    """Fetch a URL with retry/backoff, circuit breaker, and per-host concurrency.

    Returns (status_code, body_bytes, response_headers). Raises RuntimeError if
    the circuit breaker is OPEN or all retries are exhausted.

    P1 #3 — resilience.mjs / policy.mjs / hostbackoff.mjs parity:
      * every outcome is triaged (classify_status / classify_error);
      * MOVED (404/410/3xx) is NOT retried (dead/relocated);
      * POLICY refusals (401/407 auth walls, PolicyRefused/CooldownExceeded) are
        NEVER retried;
      * 429/503 apply the escalating per-host HostBackoff cooldown and fail at
        once (CooldownExceeded) when more than MAX_COOLDOWN_WAIT_S is left;
      * other 4xx are permanent; 5xx / timeouts / DNS retry with backoff.

    `transport` is an async callable
    (url, headers, method, body_bytes) -> (status, body, headers). Inject a mock
    for tests; DEFAULT_TRANSPORT raises (no live network here).

    `method` ("GET"/"POST") and `json_body` (dict, serialized to JSON bytes)
    support POST endpoints such as the EURES bulk search. Default GET/None keeps
    every existing caller unchanged. `host_backoff` is the per-host cooldown
    state (defaults to a module-level shared instance).
    """
    transport = transport or DEFAULT_TRANSPORT
    if transport is None:
        transport = _no_network_transport
    retry = retry or RetryPolicy()
    limiter = limiter or HostConcurrencyLimiter()
    host_backoff = host_backoff or _DEFAULT_HOST_BACKOFF
    headers = headers or {"User-Agent": USER_AGENT}
    if json_body is not None:
        import json as _json
        headers = {**headers, "Content-Type": "application/json"}
        body_bytes: Optional[bytes] = _json.dumps(json_body).encode("utf-8")
    else:
        body_bytes = None

    host = _host_of(url)
    # P1-3 : BLOCK DISPATCH while the host is in an ACTIVE cooldown.
    # policy.mjs holds every request to a host that has just refused one; a
    # cooldown with more than MAX_COOLDOWN_WAIT_S left fails at once
    # (CooldownExceeded) BEFORE anything is sent.
    _pre_remaining = host_backoff.remaining(host)
    if _pre_remaining > MAX_COOLDOWN_WAIT_S:
        raise CooldownExceeded(
            f"host {host} in active cooldown ({_pre_remaining:.0f}s > "
            f"{MAX_COOLDOWN_WAIT_S:.0f}s); not dispatching {url}"
        )
    breaker = breaker_for(provider, host)
    if not breaker.allow():
        raise RuntimeError(f"circuit breaker OPEN for {provider or host}; skipping {url}")

    last_exc: Optional[Exception] = None
    for attempt in range(1, retry.max_attempts + 1):
        # Honor any remaining host cooldown before each dispatch (a 0 < remaining
        # <= MAX cooldown waits it out; the > MAX case already failed above).
        _rem = host_backoff.remaining(host)
        if _rem > 0:
            await asyncio.sleep(min(_rem, MAX_COOLDOWN_WAIT_S))
        async with limiter.sem(host):
            try:
                status, body, resp_headers = await transport(url, headers, method, body_bytes)
            except Exception as exc:  # transport/exception -> triage
                triage = classify_error(exc)
                if triage.cls == TRIAGE_POLICY:
                    raise  # P1 #3: POLICY refusals are never retried
                last_exc = exc
                breaker.record_failure()
                delay = retry.delay_for(attempt)
                if attempt < retry.max_attempts:
                    await asyncio.sleep(delay)
                continue

        triage = classify_status(status, resp_headers)

        # Success.
        if 200 <= status < 300:
            breaker.record_success()
            host_backoff.served(host)
            return status, body, resp_headers

        # P1 #3: auth walls (401/407) are policy refusals — never retried.
        if status in (401, 407):
            raise PolicyRefused(f"auth wall HTTP {status} for {url}")

        # P1 #3: MOVED (404/410/3xx) — dead/relocated, not retried.
        if triage.cls == TRIAGE_MOVED:
            breaker.record_failure()
            return status, body, resp_headers

        # P1 #3: 429/503 — escalating per-host cooldown (hostbackoff.mjs). Fail
        # at once when more than MAX_COOLDOWN_WAIT_S is left (policy.mjs).
        if status == 429 or status == 503:
            base = WAF_BASE_429_S if status == 429 else WAF_BASE_503_S
            retry_after = _parse_retry_after(resp_headers)
            hold = host_backoff.refused(host, base, retry_after)
            if hold > MAX_COOLDOWN_WAIT_S:
                raise CooldownExceeded(
                    f"host {host} cooldown {hold:.0f}s > {MAX_COOLDOWN_WAIT_S:.0f}s for {url}"
                )
            breaker.record_failure()
            last_exc = RuntimeError(f"HTTP {status} for {url}")
            if attempt < retry.max_attempts and breaker.allow():
                await asyncio.sleep(min(hold, MAX_COOLDOWN_WAIT_S))
                continue
            return status, body, resp_headers

        # P1 #3: other 4xx (HTTP_4XX) — permanent client error, not retried.
        if triage.cls == TRIAGE_HTTP_4XX:
            breaker.record_failure()
            return status, body, resp_headers

        # Retryable (HTTP_5XX and any other non-terminal status): backoff.
        breaker.record_failure()
        retry_after = _parse_retry_after(resp_headers)
        last_exc = RuntimeError(f"HTTP {status} for {url}")
        delay = retry.delay_for(attempt, retry_after)
        if attempt < retry.max_attempts and breaker.allow():
            await asyncio.sleep(delay)
            continue
        return status, body, resp_headers

    # All retries exhausted.
    if last_exc:
        raise last_exc
    raise RuntimeError(f"fetch failed for {url}")


def _parse_retry_after(headers: Dict[str, str]) -> Optional[float]:
    """Parse Retry-After header (seconds or HTTP-date). Returns seconds or None."""
    if not headers:
        return None
    val = None
    for k, v in headers.items():
        if k.lower() == "retry-after":
            val = v
            break
    if val is None:
        return None
    try:
        return float(val)
    except ValueError:
        pass
    # Try HTTP-date format.
    try:
        from email.utils import parsedate_to_datetime
        dt = parsedate_to_datetime(val)
        delta = (dt - datetime.now(dt.tzinfo)).total_seconds()
        return max(0.0, delta)
    except Exception:
        return None


# Import datetime for _parse_retry_after (kept local to avoid top-level clash).
from datetime import datetime  # noqa: E402


# ---------------------------------------------------------------------------
# Probe + verify
# ---------------------------------------------------------------------------


async def probe_and_verify(
    entry_provider: str,
    slug: str,
    expected_company: str,
    *,
    transport: Optional[Transport] = None,
    retry: Optional[RetryPolicy] = None,
    limiter: Optional[HostConcurrencyLimiter] = None,
) -> ProbeResult:
    """Probe a board and verify the company name matches.

    Steps:
      1. Resolve the adapter for (provider, slug).
      2. Fetch the board's job list (via adapter.fetch_jobs or a light probe).
      3. Extract the board's company name.
      4. Verify via adapter.verify_company(probed, expected).

    Returns a ProbeResult. On any failure, ok=False with the error recorded.
    This is the gate before committing a board to a full crawl (ats-resolve.mjs
    probe+verify pattern). Dry-run default: with no transport, this returns
    ok=False (no live network), which is the safe default.
    """
    from . import registry

    adapter_cls = registry.resolve(registry.BoardEntry(provider=entry_provider, slug=slug))
    if adapter_cls is None:
        return ProbeResult(ok=False, provider=entry_provider,
                           error=f"no adapter for provider '{entry_provider}'")

    adapter = adapter_cls()
    # P1-3 : the adapters' fetch_jobs is SYNCHRONOUS and wraps
    # asyncio.run() internally. probe_and_verify is async (runs inside an event
    # loop), so calling fetch_jobs directly would nest asyncio.run ->
    # "cannot be called from a running event loop", failing BEFORE the injected
    # transport is ever reached. Run fetch_jobs in a worker thread so its
    # asyncio.run() gets its own loop and cleanly reaches the transport.
    def _call(with_transport: bool):
        if with_transport:
            return adapter.fetch_jobs(slug, limit=5, transport=transport,
                                      retry=retry, limiter=limiter)
        return adapter.fetch_jobs(slug, limit=5)

    try:
        jobs = await asyncio.to_thread(_call, True)
    except TypeError:
        # Adapter.fetch_jobs doesn't accept these kwargs; call without.
        try:
            jobs = await asyncio.to_thread(_call, False)
        except Exception as exc:
            return ProbeResult(ok=False, provider=entry_provider, error=str(exc))
    except Exception as exc:
        return ProbeResult(ok=False, provider=entry_provider, error=str(exc))

    if not jobs:
        return ProbeResult(ok=True, provider=entry_provider, board_name="",
                           jobs=0, error="empty board (0 jobs)")

    # Company name from the first job's `company` field (adapters populate it).
    probed_name = getattr(jobs[0], "company", "") or ""
    verified = adapter.verify_company(probed_name, expected_company)
    return ProbeResult(
        ok=verified,
        provider=entry_provider,
        board_name=probed_name,
        jobs=len(jobs),
        error=None if verified else f"company mismatch: probed='{probed_name}' expected='{expected_company}'",
    )