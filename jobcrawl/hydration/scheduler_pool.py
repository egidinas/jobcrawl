#!/usr/bin/env python3
"""Two-key (tenant_key, host_key) rate limiter and non-blocking delay queue.

Additive module for scale_dedup_v2. Stdlib only, no live HTTP.
"""
from __future__ import annotations

import heapq
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple


@dataclass(frozen=True)
class HostPoolPolicy:
    host_concurrency: int = 1
    tenant_concurrency: int = 1
    base_delay_s: float = 0.5
    max_delay_s: float = 60.0
    max_attempts: int = 3
    backoff_multiplier: float = 2.0
    additive_recovery_s: float = 0.25  # AIMD recovery per clean success


DEFAULT_HOST_POLICIES: Dict[str, HostPoolPolicy] = {
    # Shared public JSON APIs
    "boards-api.greenhouse.io": HostPoolPolicy(host_concurrency=4, tenant_concurrency=1, base_delay_s=0.25),
    "api.ashbyhq.com": HostPoolPolicy(host_concurrency=4, tenant_concurrency=1, base_delay_s=0.25),
    "api.lever.co": HostPoolPolicy(host_concurrency=4, tenant_concurrency=1, base_delay_s=0.25),
    "api.smartrecruiters.com": HostPoolPolicy(host_concurrency=4, tenant_concurrency=1, base_delay_s=0.25),
}


def default_policy_for_host(host_key: str) -> HostPoolPolicy:
    return DEFAULT_HOST_POLICIES.get((host_key or "").lower(), HostPoolPolicy())


class RetryableCooldownError(Exception):
    def __init__(self, wait_s: float, reason: str = "retryable_cooldown"):
        super().__init__(reason)
        self.wait_s = float(wait_s)
        self.reason = reason


class CooldownExceeded(Exception):
    def __init__(self, reason: str = "cooldown_exceeded"):
        super().__init__(reason)
        self.reason = reason


@dataclass(order=True)
class _HeapItem:
    next_eligible_at: float
    priority: int
    seq: int
    task: "ScheduledTask" = field(compare=False)


@dataclass
class ScheduledTask:
    task_id: str
    provider: str
    slug: str
    host_key: str
    tenant_key: str
    payload: Any = None
    attempt: int = 0
    next_eligible_at: float = 0.0
    priority: int = 0
    meta: Dict[str, Any] = field(default_factory=dict)


@dataclass
class TaskResult:
    task_id: str
    provider: str
    slug: str
    status: str  # ok|empty_board|deferred_max_attempts|error
    attempts: int
    value: Any = None
    error: Optional[str] = None
    wait_s: Optional[float] = None


class _HostState:
    def __init__(self, policy: HostPoolPolicy):
        self.policy = policy
        self.current_delay_s = policy.base_delay_s
        self.cooldown_until = 0.0
        self.inflight = 0


class _TenantState:
    def __init__(self, policy: HostPoolPolicy):
        self.policy = policy
        self.inflight = 0


class TwoKeyLimiter:
    """Thread-safe two-key limiter with AIMD host backoff.

    Acquisition is atomic: both host and tenant slots are reserved under one lock,
    so we never hold a host slot while blocking on tenant (and vice versa).
    """

    def __init__(self, policies: Optional[Dict[str, HostPoolPolicy]] = None,
                 clock: Callable[[], float] = time.monotonic):
        self._policies = {k.lower(): v for k, v in (policies or DEFAULT_HOST_POLICIES).items()}
        self._clock = clock
        self._lock = threading.Condition(threading.Lock())
        self._hosts: Dict[str, _HostState] = {}
        self._tenants: Dict[str, _TenantState] = {}

    def policy_for(self, host_key: str) -> HostPoolPolicy:
        return self._policies.get((host_key or "").lower(), HostPoolPolicy())

    def _host(self, host_key: str) -> _HostState:
        hk = (host_key or "").lower()
        st = self._hosts.get(hk)
        if st is None:
            st = _HostState(self.policy_for(hk))
            self._hosts[hk] = st
        return st

    def _tenant(self, tenant_key: str, host_key: str) -> _TenantState:
        tk = tenant_key
        st = self._tenants.get(tk)
        if st is None:
            st = _TenantState(self.policy_for(host_key))
            self._tenants[tk] = st
        return st

    def can_acquire(self, host_key: str, tenant_key: str, now: Optional[float] = None) -> Tuple[bool, float]:
        now = self._clock() if now is None else now
        with self._lock:
            hs = self._host(host_key)
            ts = self._tenant(tenant_key, host_key)
            if now < hs.cooldown_until:
                return False, hs.cooldown_until
            if hs.inflight >= hs.policy.host_concurrency:
                return False, now
            if ts.inflight >= ts.policy.tenant_concurrency:
                return False, now
            return True, now

    def acquire(self, host_key: str, tenant_key: str, timeout: Optional[float] = None) -> bool:
        deadline = None if timeout is None else self._clock() + timeout
        with self._lock:
            while True:
                now = self._clock()
                hs = self._host(host_key)
                ts = self._tenant(tenant_key, host_key)
                host_ok = now >= hs.cooldown_until and hs.inflight < hs.policy.host_concurrency
                tenant_ok = ts.inflight < ts.policy.tenant_concurrency
                if host_ok and tenant_ok:
                    hs.inflight += 1
                    ts.inflight += 1
                    return True
                # compute wait
                waits: List[float] = []
                if now < hs.cooldown_until:
                    waits.append(hs.cooldown_until - now)
                waits.append(0.05)  # poll for slot release
                wait_s = min(waits) if waits else 0.05
                if deadline is not None:
                    remaining = deadline - now
                    if remaining <= 0:
                        return False
                    wait_s = min(wait_s, remaining)
                self._lock.wait(timeout=max(0.0, wait_s))

    def release(self, host_key: str, tenant_key: str) -> None:
        with self._lock:
            hs = self._host(host_key)
            ts = self._tenant(tenant_key, host_key)
            hs.inflight = max(0, hs.inflight - 1)
            ts.inflight = max(0, ts.inflight - 1)
            self._lock.notify_all()

    def record_success(self, host_key: str) -> None:
        with self._lock:
            hs = self._host(host_key)
            p = hs.policy
            hs.current_delay_s = max(p.base_delay_s, hs.current_delay_s - p.additive_recovery_s)
            # don't clear cooldown_until if still in future; success means this request worked
            self._lock.notify_all()

    def record_throttle(self, host_key: str, retry_after_s: Optional[float] = None, now: Optional[float] = None) -> float:
        now = self._clock() if now is None else now
        with self._lock:
            hs = self._host(host_key)
            p = hs.policy
            base = max(hs.current_delay_s * p.backoff_multiplier, float(retry_after_s or 0.0), p.base_delay_s)
            hs.current_delay_s = min(p.max_delay_s, base)
            hs.cooldown_until = max(hs.cooldown_until, now + hs.current_delay_s)
            self._lock.notify_all()
            return hs.current_delay_s

    def cooldown_remaining(self, host_key: str, now: Optional[float] = None) -> float:
        now = self._clock() if now is None else now
        with self._lock:
            hs = self._host(host_key)
            return max(0.0, hs.cooldown_until - now)

    def snapshot(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            return {
                "hosts": {k: {"inflight": v.inflight, "current_delay_s": v.current_delay_s, "cooldown_until": v.cooldown_until} for k, v in self._hosts.items()},
                "tenants": {k: {"inflight": v.inflight} for k, v in self._tenants.items()},
            }


class BoardWorkScheduler:
    """Min-heap scheduler with two-key limiter and non-blocking cooldown requeue.

    Workers never sleep on retryable cooldowns: they release leases, requeue the task
    with next_eligible_at=now+wait_s, and immediately continue to other eligible work.
    """

    def __init__(
        self,
        *,
        policies: Optional[Dict[str, HostPoolPolicy]] = None,
        clock: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] = time.sleep,
        max_workers: int = 8,
    ):
        self.clock = clock
        self.sleep_fn = sleep_fn
        self.max_workers = max(1, int(max_workers))
        self.limiter = TwoKeyLimiter(policies=policies, clock=clock)
        self._lock = threading.Condition(threading.Lock())
        self._heap: List[_HeapItem] = []
        self._seq = 0
        self._inflight = 0
        self._closed = False
        self._results: List[TaskResult] = []

    def _policy_for(self, host_key: str) -> HostPoolPolicy:
        return self.limiter.policy_for(host_key)

    def enqueue(self, task: ScheduledTask) -> None:
        with self._lock:
            self._seq += 1
            if task.next_eligible_at <= 0:
                task.next_eligible_at = self.clock()
            heapq.heappush(self._heap, _HeapItem(task.next_eligible_at, task.priority, self._seq, task))
            self._lock.notify_all()

    def enqueue_subtask(self, *, parent: ScheduledTask, task_id: str, payload: Any = None,
                        priority: Optional[int] = None, meta: Optional[Dict[str, Any]] = None) -> ScheduledTask:
        """Dynamic facet/partition fan-out sharing parent's tenant_key + host_key."""
        t = ScheduledTask(
            task_id=task_id,
            provider=parent.provider,
            slug=parent.slug,
            host_key=parent.host_key,
            tenant_key=parent.tenant_key,
            payload=payload,
            attempt=0,
            next_eligible_at=self.clock(),
            priority=parent.priority if priority is None else priority,
            meta=dict(meta or {}),
        )
        self.enqueue(t)
        return t

    def _pop_eligible_locked(self) -> Optional[ScheduledTask]:
        # Find earliest eligible task (respects cooldown and key concurrency).
        # Heap is ordered by next_eligible_at; we may need to skip not-yet-eligible or lease-blocked tasks.
        if not self._heap:
            return None
        now = self.clock()
        deferred: List[_HeapItem] = []
        chosen: Optional[ScheduledTask] = None
        while self._heap:
            item = heapq.heappop(self._heap)
            task = item.task
            if task.next_eligible_at > now:
                # earliest not-yet-eligible; put back and stop scanning
                heapq.heappush(self._heap, item)
                break
            ok, _ = self.limiter.can_acquire(task.host_key, task.tenant_key, now=now)
            if ok:
                # reserve atomically
                acquired = self.limiter.acquire(task.host_key, task.tenant_key, timeout=0)
                if acquired:
                    chosen = task
                    break
                # race; defer and continue
                deferred.append(item)
                continue
            else:
                # blocked by cooldown/concurrency; requeue for later
                # if cooldown in future, bump next_eligible_at
                wait = self.limiter.cooldown_remaining(task.host_key, now=now)
                if wait > 0:
                    task.next_eligible_at = max(task.next_eligible_at, now + wait)
                    item = _HeapItem(task.next_eligible_at, item.priority, item.seq, task)
                else:
                    # concurrency-blocked; try again soon
                    task.next_eligible_at = max(task.next_eligible_at, now + 0.01)
                    item = _HeapItem(task.next_eligible_at, item.priority, item.seq, task)
                deferred.append(item)
        for it in deferred:
            heapq.heappush(self._heap, it)
        return chosen

    def _next_wake_locked(self) -> Optional[float]:
        if not self._heap:
            return None
        return self._heap[0].next_eligible_at

    def run(self, handler: Callable[[ScheduledTask], Any]) -> List[TaskResult]:
        """Run until queue drained and no inflight tasks remain."""
        results: List[TaskResult] = []
        results_lock = threading.Lock()
        stop = False

        def worker() -> None:
            nonlocal stop
            while True:
                task: Optional[ScheduledTask] = None
                with self._lock:
                    while True:
                        if stop:
                            return
                        task = self._pop_eligible_locked()
                        if task is not None:
                            self._inflight += 1
                            break
                        if self._inflight == 0 and not self._heap:
                            stop = True
                            self._lock.notify_all()
                            return
                        # wait until next eligible or change
                        wake = self._next_wake_locked()
                        now = self.clock()
                        timeout = 0.05 if wake is None else min(0.5, max(0.0, wake - now))
                        self._lock.wait(timeout=timeout)
                # execute outside lock, but holding leases
                try:
                    try:
                        value = handler(task)
                        status = "ok"
                        # allow handler to return dict with status/empty_board
                        if isinstance(value, dict) and value.get("status") in {"ok", "empty_board"}:
                            status = value["status"]
                        self.limiter.record_success(task.host_key)
                        with results_lock:
                            results.append(TaskResult(task.task_id, task.provider, task.slug, status, task.attempt + 1, value=value))
                    except (RetryableCooldownError, CooldownExceeded) as e:
                        wait_s = float(getattr(e, "wait_s", 0.0) or self._policy_for(task.host_key).base_delay_s)
                        reason = getattr(e, "reason", str(e))
                        now = self.clock()
                        self.limiter.record_throttle(task.host_key, retry_after_s=wait_s, now=now)
                        task.attempt += 1
                        policy = self._policy_for(task.host_key)
                        if task.attempt >= policy.max_attempts:
                            with results_lock:
                                results.append(TaskResult(task.task_id, task.provider, task.slug, "deferred_max_attempts", task.attempt, error=reason, wait_s=wait_s))
                        else:
                            task.next_eligible_at = now + max(wait_s, self.limiter.cooldown_remaining(task.host_key, now=now), policy.base_delay_s)
                            task.meta["last_error"] = reason
                            task.meta["last_wait_s"] = wait_s
                            # requeue WITHOUT sleeping
                            self.enqueue(task)
                    except Exception as e:
                        with results_lock:
                            results.append(TaskResult(task.task_id, task.provider, task.slug, "error", task.attempt + 1, error=f"{type(e).__name__}: {e}"))
                finally:
                    self.limiter.release(task.host_key, task.tenant_key)
                    with self._lock:
                        self._inflight -= 1
                        self._lock.notify_all()

        workers = [threading.Thread(target=worker, name=f"bw-sched-{i}", daemon=True) for i in range(self.max_workers)]
        for w in workers:
            w.start()
        for w in workers:
            w.join()
        with results_lock:
            return list(results)
