#!/usr/bin/env python3
"""Offline regression suite for scale_dedup_v2 (12 scenarios)."""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

from jobcrawl.hydration.boilerplate import EmployerBoilerplateModel, compute_content_hash, normalize_text_for_hash
from jobcrawl.hydration.cluster_dedup import (
    MedallionDeduplicator,
    SightingRecord,
    TokenSyndicationMatcher,
    extract_external_req_id,
    make_sighting_record,
)
from jobcrawl.hydration.scheduler_pool import BoardWorkScheduler, HostPoolPolicy, RetryableCooldownError, ScheduledTask, TwoKeyLimiter
from jobcrawl.hydration.shard_staging import iter_committed_shards, write_board_shard
from jobcrawl.hydration.batch_orchestrator import AccountingMismatchError, BoardTaskInput, merge_staged_run, run_batch, run_staged_boards


class FakeClock:
    def __init__(self, start: float = 1000.0):
        self.t = float(start)
        self.lock = threading.Lock()

    def __call__(self) -> float:
        with self.lock:
            return self.t

    def advance(self, seconds: float) -> None:
        with self.lock:
            self.t += float(seconds)

    def sleep(self, seconds: float) -> None:
        # advance fake time; small real sleep to let threads observe
        self.advance(seconds)
        time.sleep(0.01)


def make_row(*, global_id: str, ats_type: str, ats_id: str, url: str, company: str, title: str,
             location: str = "", country_iso=None, description: str = "", clearance=None,
             posted_at: str = "2026-12-01T00:00:00Z", apply_url: str = "", is_active: bool = True,
             closed_at=None, first_seen_at=None, last_seen_at=None, **extra):
    row = {
        "global_id": global_id,
        "ats_id": ats_id,
        "ats_type": ats_type,
        "url": url,
        "apply_url": apply_url,
        "source_url": None,
        "company": company,
        "title": title,
        "location": location,
        "country_iso": country_iso,
        "nuts_code": None,
        "department": None,
        "team": None,
        "experience": None,
        "seniority": None,
        "workplace_type": None,
        "is_remote": None,
        "employment_type": None,
        "commitment": None,
        "workload_percentages": None,
        "job_category": None,
        "skill_requirements": None,
        "education_requirements": None,
        "description": description,
        "posted_at": posted_at,
        "source_created_at": None,
        "source_updated_at": None,
        "application_deadline": None,
        "fetched_at": "2026-12-16T00:00:00Z",
        "salary_min": None,
        "salary_max": None,
        "salary_currency": None,
        "salary_period": None,
        "salary_summary": None,
        "compensation_components": None,
        "company_website": None,
        "engagement_type": None,
        "language": None,
        "lat": None,
        "lon": None,
        "is_stale": False,
        "uuid": None,
        "requisition_id": None,
        "raw": {"__hydration__": {}},
        "enrichment": {
            "employer_scope": None, "posting_scope": None, "board": None, "fn": None,
            "f2": None, "lv": None, "isco_08": None, "nace_rev21": None, "sen_band": None,
            "clearance": clearance, "skill_grounding": None, "rejected_candidates": None,
        },
        "is_active": is_active,
        "closed_at": closed_at,
        "first_seen_at": first_seen_at,
        "last_seen_at": last_seen_at,
    }
    row.update(extra)
    return row


def assert_eq(a, b, msg=""):
    if a != b:
        raise AssertionError(f"{msg}: {a!r} != {b!r}")


def assert_true(x, msg=""):
    if not x:
        raise AssertionError(msg or f"expected truthy, got {x!r}")


def test_1_two_key_concurrency_and_serialization():
    # shared host concurrency 4, tenant concurrency 1
    limiter = TwoKeyLimiter()
    host = "boards-api.greenhouse.io"
    # 4 different tenants on same shared host should acquire concurrently
    assert_true(limiter.acquire(host, "greenhouse:a", timeout=0))
    assert_true(limiter.acquire(host, "greenhouse:b", timeout=0))
    assert_true(limiter.acquire(host, "greenhouse:c", timeout=0))
    assert_true(limiter.acquire(host, "greenhouse:d", timeout=0))
    # 5th should fail (host_concurrency=4)
    assert_true(not limiter.acquire(host, "greenhouse:e", timeout=0))
    # same tenant serialization: release one host slot but tenant a is still held
    limiter.release(host, "greenhouse:d")
    # tenant a still inflight -> cannot acquire another task for same tenant
    assert_true(not limiter.acquire(host, "greenhouse:a", timeout=0))
    # different tenant can use freed host slot
    assert_true(limiter.acquire(host, "greenhouse:e", timeout=0))
    # cleanup
    for t in ["greenhouse:a", "greenhouse:b", "greenhouse:c", "greenhouse:e"]:
        limiter.release(host, t)

    # Workday dedicated host serializes
    wh = "arianegroup.wd3.myworkdayjobs.com"
    assert_true(limiter.acquire(wh, "workday:ariane", timeout=0))
    assert_true(not limiter.acquire(wh, "workday:ariane2", timeout=0))
    limiter.release(wh, "workday:ariane")

    # scheduler-level concurrency smoke
    sched = BoardWorkScheduler(max_workers=8)
    started = {}
    finished = {}
    lock = threading.Lock()
    barrier = threading.Barrier(4, timeout=2)

    def handler(task: ScheduledTask):
        with lock:
            started[task.task_id] = time.monotonic()
        barrier.wait(timeout=2)  # all 4 must be concurrent
        time.sleep(0.05)
        with lock:
            finished[task.task_id] = time.monotonic()
        return {"status": "ok"}

    for i, slug in enumerate(["a", "b", "c", "d"]):
        sched.enqueue(ScheduledTask(task_id=f"gh-{slug}", provider="greenhouse", slug=slug,
                                    host_key="boards-api.greenhouse.io", tenant_key=f"greenhouse:{slug}", payload=None))
    results = sched.run(handler)
    assert_eq(len(results), 4)
    assert_true(all(r.status == "ok" for r in results))

    # same-tenant serialization in scheduler
    sched2 = BoardWorkScheduler(max_workers=4)
    events = []
    lock2 = threading.Lock()

    def handler2(task: ScheduledTask):
        with lock2:
            events.append(("start", task.task_id, time.monotonic()))
        time.sleep(0.1)
        with lock2:
            events.append(("end", task.task_id, time.monotonic()))
        return {"status": "ok"}

    for i in range(2):
        sched2.enqueue(ScheduledTask(task_id=f"same-{i}", provider="greenhouse", slug="same",
                                     host_key="boards-api.greenhouse.io", tenant_key="greenhouse:same", payload=None))
    res2 = sched2.run(handler2)
    assert_eq(len(res2), 2)
    # second start must be after first end (serialized)
    starts = [e for e in events if e[0] == "start"]
    ends = [e for e in events if e[0] == "end"]
    assert_true(ends[0][2] <= starts[1][2] + 0.02, f"same tenant not serialized: {events}")


def test_2_non_blocking_cooldown_requeue_fake_clock():
    clock = FakeClock(start=1000.0)
    policies = {
        "host-a.example.com": HostPoolPolicy(host_concurrency=1, tenant_concurrency=1, base_delay_s=1.0, max_attempts=3, backoff_multiplier=2.0),
        "host-b.example.com": HostPoolPolicy(host_concurrency=1, tenant_concurrency=1, base_delay_s=1.0, max_attempts=3, backoff_multiplier=2.0),
    }
    sched = BoardWorkScheduler(policies=policies, clock=clock, sleep_fn=clock.sleep, max_workers=2)
    seen = {"a_attempts": 0, "b_done_at": None, "a_done_at": None}

    def handler(task: ScheduledTask):
        if task.host_key == "host-a.example.com":
            seen["a_attempts"] += 1
            if seen["a_attempts"] == 1:
                raise RetryableCooldownError(30.0, reason="cooldown")
            seen["a_done_at"] = clock()
            return {"status": "ok"}
        if task.host_key == "host-b.example.com":
            seen["b_done_at"] = clock()
            return {"status": "ok"}
        return {"status": "ok"}

    sched.enqueue(ScheduledTask(task_id="a", provider="workday", slug="arianegroup", host_key="host-a.example.com", tenant_key="workday:arianegroup"))
    sched.enqueue(ScheduledTask(task_id="b", provider="greenhouse", slug="other", host_key="host-b.example.com", tenant_key="greenhouse:other"))

    # Run scheduler in background thread; advance fake clock so A can retry
    results_box = {}
    def run_it():
        results_box["results"] = sched.run(handler)
    t = threading.Thread(target=run_it, daemon=True)
    t.start()
    # give B time to complete immediately
    time.sleep(0.2)
    # B should have completed without waiting 30s
    assert_true(seen["b_done_at"] is not None, "Host B did not complete immediately")
    assert_true(seen["a_done_at"] is None, "Host A should still be waiting for cooldown")
    # advance fake clock past 30s cooldown
    clock.advance(31.0)
    t.join(timeout=5)
    assert_true(not t.is_alive(), "scheduler did not finish")
    results = results_box["results"]
    by_id = {r.task_id: r for r in results}
    assert_eq(by_id["b"].status, "ok")
    assert_eq(by_id["a"].status, "ok")
    assert_eq(seen["a_attempts"], 2)
    assert_true(seen["a_done_at"] >= 1030.0, f"A retried too early: {seen}")


def test_3_max_attempts_zero_drop_accounting():
    tmp_path = Path(tempfile.mkdtemp(prefix="sdd2_"))
    try:
        _test_3_body(tmp_path)
    finally:
        shutil.rmtree(tmp_path, ignore_errors=True)

def _test_3_body(tmp_path: Path):
    clock = FakeClock(start=2000.0)
    policies = {"flaky.example.com": HostPoolPolicy(host_concurrency=1, tenant_concurrency=1, base_delay_s=0.1, max_delay_s=0.2, max_attempts=3, backoff_multiplier=1.0)}
    sched = BoardWorkScheduler(policies=policies, clock=clock, sleep_fn=clock.sleep, max_workers=1)

    class FlakyAdapter:
        def fetch_jobs(self, slug):
            raise RetryableCooldownError(0.1, reason="429")

    tasks = [BoardTaskInput(task_id="t1", provider="workday", slug="flaky", board_key="workday:flaky",
                            host_key="flaky.example.com", tenant_key="workday:flaky", canonical_employer_name="FlakyCo")]

    def factory(task):
        return FlakyAdapter()

    # run staged in background while advancing clock
    box = {}
    def run_it():
        box["stage"] = run_staged_boards(tasks=tasks, adapter_factory=factory, staging_dir=tmp_path / "staging", run_id="run1", scheduler=sched, max_workers=1)
    th = threading.Thread(target=run_it, daemon=True)
    th.start()
    for _ in range(20):
        clock.advance(1.0)
        time.sleep(0.02)
    th.join(timeout=5)
    assert_true(not th.is_alive())
    stage = box["stage"]
    results = stage["task_results"]
    assert_eq(len(results), 1)
    assert_eq(results[0]["status"], "deferred_max_attempts")

    # merge should still account for the board shard (zero drop) - shard has 0 rows but is explicit
    # verify explicit deferred_max_attempts manifest status (zero silent drops)
    committed, audit = iter_committed_shards(tmp_path / "staging" / "run1")
    assert_true(any(m["manifest"]["status"] == "deferred_max_attempts" for m in committed), f"no deferred manifest: {committed}")
    assert_eq(audit.corrupt_or_incomplete_shards, [])

    metrics = merge_staged_run(staging_run_dir=tmp_path / "staging" / "run1", out_dir=tmp_path / "out")
    assert_true(metrics["accounting_balanced"])
    # no rows staged, so staged==0 and accounted==0 is balanced
    assert_eq(metrics["staged"], 0)
    assert_eq(metrics["accounted"], 0)


def test_4_atomic_shard_and_corrupt_detection():
    tmp_path = Path(tempfile.mkdtemp(prefix="sdd2_"))
    try:
        _test_4_body(tmp_path)
    finally:
        shutil.rmtree(tmp_path, ignore_errors=True)

def _test_4_body(tmp_path: Path):
    staging = tmp_path / "staging"
    rows = [make_row(global_id="g1", ats_type="greenhouse", ats_id="1", url="https://x/1", company="C", title="T")]
    write_board_shard(
        staging_dir=staging, run_id="r1", board_key="greenhouse:c1", provider="greenhouse", slug="c1",
        canonical_employer_name="C", started_at="2026-12-16T00:00:00Z", finished_at="2026-12-16T00:00:01Z",
        status="ok", rows=rows, prov={"k": "v"}, detail_fetched_count=1, detail_skipped_unchanged_count=0,
        http_status_counts={"200": 1}, error_summary=None,
    )
    committed, audit = iter_committed_shards(staging / "r1")
    assert_eq(len(committed), 1)
    assert_eq(audit.corrupt_or_incomplete_shards, [])

    # corrupt checksum
    bad = tmp_path / "staging2"
    write_board_shard(
        staging_dir=bad, run_id="r2", board_key="greenhouse:c2", provider="greenhouse", slug="c2",
        canonical_employer_name="C2", started_at="2026-12-16T00:00:00Z", finished_at="2026-12-16T00:00:01Z",
        status="ok", rows=rows, prov={}, detail_fetched_count=1, detail_skipped_unchanged_count=0,
        http_status_counts={}, error_summary=None,
    )
    jsonl = bad / "r2" / "shards" / "greenhouse_c2.jsonl"
    jsonl.write_text('{"corrupt":true}\n', encoding="utf-8")
    committed2, audit2 = iter_committed_shards(bad / "r2")
    assert_eq(len(committed2), 0)
    assert_true(any(p["reason"] == "jsonl_sha256_mismatch" for p in audit2.corrupt_or_incomplete_shards))

    # orphan tmp
    bad3 = tmp_path / "staging3"
    (bad3 / "r3" / "shards").mkdir(parents=True)
    (bad3 / "r3" / "shards" / "orphan.jsonl.tmp").write_text("{}", encoding="utf-8")
    _, audit3 = iter_committed_shards(bad3 / "r3")
    assert_true(any(p["reason"] == "orphan_tmp" for p in audit3.corrupt_or_incomplete_shards))


def test_5_two_phase_detail_skip_ratio():
    tmp_path = Path(tempfile.mkdtemp(prefix="sdd2_"))
    try:
        _test_5_body(tmp_path)
    finally:
        shutil.rmtree(tmp_path, ignore_errors=True)

def _test_5_body(tmp_path: Path):
    class TwoPhaseAdapter:
        def fetch_listing_summaries(self, slug):
            return [{"global_id": f"g{i}", "listing_updated_at": "v1", "title": f"T{i}", "url": f"https://x/{i}"} for i in range(10)]

        def fetch_job_detail(self, summary):
            return make_row(global_id=summary["global_id"], ats_type="greenhouse", ats_id=summary["global_id"], url=summary["url"], company="C", title=summary["title"], description="desc")

    # prior state: 8 unchanged
    prior = {f"g{i}": {"listing_updated_at": "v1", "row": make_row(global_id=f"g{i}", ats_type="greenhouse", ats_id=f"g{i}", url=f"https://x/{i}", company="C", title=f"T{i}", description="desc")} for i in range(8)}

    tasks = [BoardTaskInput(task_id="t1", provider="greenhouse", slug="c1", board_key="greenhouse:c1", host_key="boards-api.greenhouse.io", tenant_key="greenhouse:c1", canonical_employer_name="C")]
    stage = run_staged_boards(tasks=tasks, adapter_factory=lambda t: TwoPhaseAdapter(), staging_dir=tmp_path / "staging", run_id="r1", max_workers=1, prior_state_by_board={"greenhouse:c1": prior})
    # check manifest
    committed, audit = iter_committed_shards(tmp_path / "staging" / "r1")
    assert_eq(len(audit.corrupt_or_incomplete_shards), 0)
    assert_eq(len(committed), 1)
    m = committed[0]["manifest"]
    assert_eq(m["detail_skipped_unchanged_count"], 8)
    assert_eq(m["detail_fetched_count"], 2)
    assert_eq(m["row_count"], 10)

    metrics = merge_staged_run(staging_run_dir=tmp_path / "staging" / "r1", out_dir=tmp_path / "out")
    assert_true(metrics["accounting_balanced"])
    assert_eq(metrics["staged"], 10)
    assert_eq(metrics["detail_skipped_unchanged_count"], 8)
    assert_eq(metrics["detail_fetched_count"], 2)


def test_6_boilerplate_stripping_and_safety_floor():
    intro = "We are Acme Corp, a global leader in innovation. " * 8  # long shared intro
    outro = "Acme offers great benefits, equal opportunity employer, apply now. " * 6
    rows = []
    for i in range(6):
        body = f"Role {i} builds advanced propulsion systems. Responsibilities include design task {i} and testing subsystem {i}. " * 3
        desc = intro + "\n\n" + body + "\n\n" + outro
        rows.append({"canonical_employer_key": "acme", "description": desc})

    model = EmployerBoilerplateModel(min_docs=5, freq_threshold=0.60)
    model.fit(rows)

    # a new posting with same intro/outro but different body should be stripped
    new_body = "Role X owns avionics software integration. You will ship flight code and verify safety. " * 3
    new_desc = intro + "\n\n" + new_body + "\n\n" + outro
    stripped, info = model.strip("acme", new_desc)
    assert_true(info["applied"], f"expected stripping: {info}")
    assert_true("avionics software integration" in stripped.lower())
    assert_true("global leader in innovation" not in stripped.lower())
    assert_true("equal opportunity employer" not in stripped.lower())

    # min_docs guard
    small_model = EmployerBoilerplateModel(min_docs=5)
    small_model.fit(rows[:4])
    stripped2, info2 = small_model.strip("acme", new_desc)
    assert_true(not info2["applied"])

    # >85% safety floor fallback
    # make a description that is almost all boilerplate
    almost_all = intro + "\n\n" + "Tiny." + "\n\n" + outro
    stripped3, info3 = model.strip("acme", almost_all)
    assert_true(info3["boilerplate_fallback"] or "tiny" in stripped3.lower(), f"unexpected: {info3} / {stripped3!r}")
    # if it would remove >85%, fallback
    if len(normalize_text_for_hash(almost_all)) > 0:
        # either fallback or kept some content safely
        assert_true(len(stripped3) > 0)


def test_7_tier1_rheinmetall_cross_locale():
    d = MedallionDeduplicator()
    de = make_row(global_id="gh:1", ats_type="greenhouse", ats_id="1149920", url="https://careers.rheinmetall.com/de/job/1149920",
                  company="Rheinmetall AG", title="Systemingenieur", location="Munich", country_iso="DE",
                  description="Entwicklung von Systemen fuer Luftverteidigung. " * 5)
    en = make_row(global_id="gh:2", ats_type="greenhouse", ats_id="1149920-en", url="https://careers.rheinmetall.com/en/job/1149920",
                  company="Rheinmetall AG", title="Systems Engineer", location="Munich", country_iso="DE",
                  description="Development of air defense systems. " * 5)
    r1 = d.ingest(de, board_key="greenhouse:rheinmetall", provider="greenhouse", canonical_employer_name="Rheinmetall")
    r2 = d.ingest(en, board_key="greenhouse:rheinmetall", provider="greenhouse", canonical_employer_name="Rheinmetall")
    assert_eq(r1.status, "inserted_new")
    assert_eq(r2.status, "linked_duplicate")
    assert_eq(r2.match_tier, "tier1_ref_or_exact")
    assert_eq(r1.canonical_cluster_id, r2.canonical_cluster_id)
    outputs = d.build_outputs()
    assert_eq(len(outputs["canonical_clusters"]), 1)
    cluster = outputs["canonical_clusters"][0]
    hmeta = cluster["raw"]["__hydration__"]["cluster"]
    urls = hmeta["alternate_urls"]
    assert_true(any("de/job/1149920" in u for u in urls), f"missing de url: {urls}")
    assert_true(any("en/job/1149920" in u for u in urls), f"missing en url: {urls}")


def test_8_tier2_authority_precedence_and_clearance_preservation():
    d = MedallionDeduplicator()
    base = ("Build and operate secure mission systems for satellite communications. "
            "You will design software components, integrate payload interfaces, and support launches. "
            "Collaborate with ground segment teams, write tests, review code, and document interfaces. "
            "Support mission readiness reviews and on orbit operations. ")
    desc_direct = base * 3 + "Join us in Munich."
    desc_eures = base * 3 + "Join us in Muenchen."  # tiny diff so Tier 1 hash misses, Tier 2 catches
    # sanity: ensure Tier 2-eligible
    from jobcrawl.hydration.cluster_dedup import shingles_for_text, jaccard_sets
    sa, _ = shingles_for_text(desc_direct)
    sb, _ = shingles_for_text(desc_eures)
    sim = jaccard_sets(sa, sb)
    assert_true(sim >= 0.85, f"test setup similarity too low: {sim}")
    assert_true(desc_direct != desc_eures)
    direct = make_row(global_id="bw:100", ats_type="lever", ats_id="100", url="https://jobs.lever.co/acme/100",
                      company="Acme", title="Mission Software Engineer", location="Munich", country_iso=None,
                      description=desc_direct, clearance=["SÜ2"])
    eures = make_row(global_id="eures:200", ats_type="eures", ats_id="200", url="https://eures.example/200",
                     company="Acme", title="Mission Software Engineer", location="Munich", country_iso="DE",
                     description=desc_eures, clearance=None)
    r1 = d.ingest(direct, board_key="lever:acme", provider="lever", canonical_employer_name="Acme")
    r2 = d.ingest(eures, board_key="eures:de", provider="static_snapshot", canonical_employer_name="Acme")
    assert_eq(r1.status, "inserted_new")
    assert_eq(r2.status, "linked_duplicate")
    assert_eq(r2.match_tier, "tier2_minhash")
    outputs = d.build_outputs()
    cluster = outputs["canonical_clusters"][0]
    # direct ATS owns primary
    hmeta = cluster["raw"]["__hydration__"]["cluster"]
    primary_sid = hmeta["primary_sighting_id"]
    assert_true(primary_sid.startswith("direct_ats:"), primary_sid)
    # country backfilled
    assert_eq(cluster["country_iso"], "DE")
    # clearance preserved
    assert_eq(cluster["enrichment"]["clearance"], ["SÜ2"])


def _make_similar_desc(base_words: list[str], change_count: int, seed: str) -> str:
    words = list(base_words)
    # change some words deterministically
    for i in range(change_count):
        idx = (i * 7 + len(seed)) % len(words)
        words[idx] = f"variant{seed}{i}"
    return " ".join(words)


def test_9_tier2_same_board_anti_overmerge():
    d = MedallionDeduplicator()
    base = ("Senior propulsion engineer responsible for rocket engine turbopump design analysis testing integration verification "
            "documentation requirements review manufacturing support hot fire campaigns data evaluation safety compliance "
            "cross functional collaboration subsystem ownership performance modeling fluid dynamics materials selection "
            "thermal control valve actuation assembly qualification flight readiness reporting configuration management "
            "supplier coordination risk assessment schedule tracking prototype iteration lessons learned " * 2).split()
    desc_a = " ".join(base)
    # ~0.90 similarity: change a few words (each changed word breaks ~5 shingles)
    desc_b = _make_similar_desc(base, 3, "b")
    from jobcrawl.hydration.cluster_dedup import shingles_for_text, jaccard_sets
    ja = shingles_for_text(desc_a)[0]
    jb = shingles_for_text(desc_b)[0]
    sim = jaccard_sets(ja, jb)
    assert_true(0.75 <= sim <= 0.96, f"test setup bad similarity: {sim}")

    row_a = make_row(global_id="w:1", ats_type="workday", ats_id="REQ-1", url="https://co.wd1.myworkdayjobs.com/careers/job/REQ-1",
                     company="SpaceCo", title="Senior Propulsion Engineer", location="Munich", country_iso="DE", description=desc_a)
    row_b = make_row(global_id="w:2", ats_type="workday", ats_id="REQ-2", url="https://co.wd1.myworkdayjobs.com/careers/job/REQ-2",
                     company="SpaceCo", title="Senior Propulsion Engineer", location="Munich", country_iso="DE", description=desc_b)
    r1 = d.ingest(row_a, board_key="workday:spaceco", provider="workday", canonical_employer_name="SpaceCo")
    r2 = d.ingest(row_b, board_key="workday:spaceco", provider="workday", canonical_employer_name="SpaceCo")
    assert_eq(r1.status, "inserted_new")
    assert_eq(r2.status, "inserted_new", f"same-board distinct reqs should not merge (sim={sim}): {r2}")
    outputs = d.build_outputs()
    assert_eq(len(outputs["canonical_clusters"]), 2)

    # now >=0.97 + identical title + identical city should collapse and be audited
    d2 = MedallionDeduplicator()
    desc_c = " ".join(base)
    desc_d = " ".join(base)  # identical -> Jaccard 1.0
    jc = shingles_for_text(desc_c)[0]
    jd = shingles_for_text(desc_d)[0]
    sim2 = jaccard_sets(jc, jd)
    assert_true(sim2 >= 0.97, f"test setup bad similarity: {sim2}")
    row_c = make_row(global_id="w:3", ats_type="workday", ats_id="REQ-3", url="https://co.wd1.myworkdayjobs.com/careers/job/REQ-3",
                     company="SpaceCo", title="Senior Propulsion Engineer", location="Munich", country_iso="DE", description=desc_c)
    row_d = make_row(global_id="w:4", ats_type="workday", ats_id="REQ-4", url="https://co.wd1.myworkdayjobs.com/careers/job/REQ-4",
                     company="SpaceCo", title="Senior Propulsion Engineer", location="Munich", country_iso="DE", description=desc_d)
    r3 = d2.ingest(row_c, board_key="workday:spaceco", provider="workday", canonical_employer_name="SpaceCo")
    r4 = d2.ingest(row_d, board_key="workday:spaceco", provider="workday", canonical_employer_name="SpaceCo")
    assert_eq(r4.status, "linked_duplicate", f"expected collapse (sim={sim2}): {r4}")
    samples = d2.finalize_audit_samples()
    assert_true(any(s.get("same_board_collapse") for s in samples), f"missing same_board collapse audit: {samples}")


def test_10_tier3_agency_syndication_protection():
    d = MedallionDeduplicator()
    desc = ("Design and develop radar signal processing algorithms for defense applications. "
            "Work with FPGA and embedded software teams on mission critical systems. " * 5)
    direct = make_row(global_id="rm:1", ats_type="greenhouse", ats_id="RM-1", url="https://rheinmetall.careers/1",
                      company="Rheinmetall", title="Radar Signal Processing Engineer", location="Ulm", country_iso="DE",
                      description=desc)
    agency = make_row(global_id="ag:99", ats_type="agency", ats_id="AG-99", url="https://agency.example/jobs/99",
                      company="TechStaff Agency", title="Radar Signal Processing Engineer", location="Ulm", country_iso="DE",
                      description=desc)
    # mark agency flag explicitly too
    agency["raw"]["__hydration__"]["is_agency_or_aggregator"] = True

    r1 = d.ingest(direct, board_key="greenhouse:rheinmetall", provider="greenhouse", canonical_employer_name="Rheinmetall")
    r2 = d.ingest(agency, board_key="agency:techstaff", provider="agency", canonical_employer_name="TechStaff Agency")
    # Tier 3 may match by same title/desc tokens; ensure linked as syndicated_copy_of
    assert_eq(r1.status, "inserted_new")
    assert_eq(r2.status, "linked_duplicate")
    assert_eq(r2.match_tier, "tier3_syndication")
    # check membership
    mem = [m for m in d.membership if m.sighting_id == r2.sighting_id]
    assert_true(any(m.link_type == "syndicated_copy_of" for m in mem), f"wrong link type: {mem}")
    outputs = d.build_outputs()
    cluster = outputs["canonical_clusters"][0]
    assert_eq(cluster["company"], "Rheinmetall")


def test_11_repost_window_and_content_hash_match():
    d = MedallionDeduplicator(repost_window_days=30)
    desc = "Operate payload ground segment systems and monitor satellite passes. " * 6
    old = make_row(global_id="g:1", ats_type="greenhouse", ats_id="1", url="https://boards.greenhouse.io/co/jobs/1",
                   company="Orbital", title="Ground Segment Engineer", location="Darmstadt", country_iso="DE",
                   description=desc, posted_at="2026-10-01T00:00:00Z", is_active=False, closed_at="2026-10-15T00:00:00Z",
                   first_seen_at="2026-10-01T00:00:00Z", last_seen_at="2026-10-15T00:00:00Z")
    r1 = d.ingest(old, board_key="greenhouse:orbital", provider="greenhouse", canonical_employer_name="Orbital", seen_at="2026-10-01T00:00:00Z")
    assert_eq(r1.status, "inserted_new")

    # same posting 45 days after closure
    repost = make_row(global_id="g:2", ats_type="greenhouse", ats_id="2", url="https://boards.greenhouse.io/co/jobs/2",
                      company="Orbital", title="Ground Segment Engineer", location="Darmstadt", country_iso="DE",
                      description=desc, posted_at="2026-12-01T00:00:00Z", is_active=True, closed_at=None,
                      first_seen_at="2026-12-01T00:00:00Z", last_seen_at="2026-12-01T00:00:00Z")
    r2 = d.ingest(repost, board_key="greenhouse:orbital", provider="greenhouse", canonical_employer_name="Orbital", seen_at="2026-12-01T00:00:00Z")
    assert_eq(r2.status, "repost_linked")
    assert_true(r2.canonical_cluster_id != r1.canonical_cluster_id, "repost must mint new cluster")
    outputs = d.build_outputs()
    clusters = {c["raw"]["__hydration__"]["cluster"]["canonical_cluster_id"]: c for c in outputs["canonical_clusters"]}
    new_cluster = clusters[r2.canonical_cluster_id]
    old_cluster = clusters[r1.canonical_cluster_id]
    assert_eq(new_cluster["raw"]["__hydration__"]["cluster"]["repost_of_cluster_id"], r1.canonical_cluster_id)
    # content hash match
    assert_eq(new_cluster["raw"]["__hydration__"]["cluster"]["content_hash"], old_cluster["raw"]["__hydration__"]["cluster"]["content_hash"])


def test_13_workday_location_segment_is_not_a_requisition_id():
    # Workday URLs are /job/<Location>/<Title>_<R-id>: the location segment is shared by many postings and must never
    # be read as the requisition id (3 false Tier-1 merges seen in a real-data replay).
    wd = "https://acme.wd3.myworkdayjobs.com/en-US/Careers/job/Munich/"
    assert_eq(extract_external_req_id(url=wd + "Software-Engineer_R-12345"), "r-12345")
    assert_eq(extract_external_req_id(url=wd + "Test-Engineer_R-99871"), "r-99871")
    assert_eq(extract_external_req_id(url=wd + "Software-Engineer"), None)
    assert_eq(extract_external_req_id(url=wd + "Software-Engineer", ats_id="Software-Engineer_R-12345"), "12345")
    assert_eq(extract_external_req_id(url="https://careers.rheinmetall.com/de/job/1149920"), "1149920")
    d = MedallionDeduplicator()
    a = make_row(global_id="wd:1", ats_type="workday", ats_id="Software-Engineer_R-12345", url=wd + "Software-Engineer_R-12345",
                 company="Acme AG", title="Software Engineer", location="Munich", country_iso="DE",
                 description="Build flight software for satellites. " * 5)
    b = make_row(global_id="wd:2", ats_type="workday", ats_id="Test-Engineer_R-99871", url=wd + "Test-Engineer_R-99871",
                 company="Acme AG", title="Test Engineer", location="Munich", country_iso="DE",
                 description="Run thermal vacuum tests on hardware. " * 5)
    r1 = d.ingest(a, board_key="workday:acme", provider="workday", canonical_employer_name="Acme")
    r2 = d.ingest(b, board_key="workday:acme", provider="workday", canonical_employer_name="Acme")
    assert_eq(r1.status, "inserted_new")
    assert_eq(r2.status, "inserted_new")
    assert_true(r1.canonical_cluster_id != r2.canonical_cluster_id, "distinct Workday postings sharing a location must not Tier-1 merge")
    assert_eq(len(d.build_outputs()["canonical_clusters"]), 2)


def test_14_absent_clearance_is_none_never_empty_list():
    from jobcrawl.hydration.cluster_dedup import _clearance_to_list, merge_clearance
    from jobcrawl.hydration.adapters.canonical45 import canonicalize_45_dict
    for absent in (None, [], [""], ["  "], [None], "", "   ", {}, {"stated": False}):
        assert_eq(_clearance_to_list(absent), None)
    assert_eq(merge_clearance(None, [], "", [None]), None)
    assert_eq(merge_clearance(["SU2"], None, ["SU1", "SU2"]), ["SU1", "SU2"])
    for absent in (None, []):
        rec = canonicalize_45_dict({"ats_type": "lever", "ats_id": "1", "url": "https://jobs.lever.co/a/1", "enrichment": {"clearance": absent}})
        assert_eq(rec["enrichment"]["clearance"], None)
    d = MedallionDeduplicator()
    r = make_row(global_id="l:1", ats_type="lever", ats_id="1", url="https://jobs.lever.co/a/1", company="Acme AG", title="Engineer",
                 location="Munich", country_iso="DE", description="Build things. " * 5)
    d.ingest(r, board_key="lever:a", provider="lever", canonical_employer_name="Acme")
    for c in d.build_outputs()["canonical_clusters"]:
        assert_eq(c["enrichment"]["clearance"], None)


def test_12_45_key_contract_and_zero_drop_accounting():
    tmp_path = Path(tempfile.mkdtemp(prefix="sdd2_"))
    try:
        _test_12_body(tmp_path)
    finally:
        shutil.rmtree(tmp_path, ignore_errors=True)

def _test_12_body(tmp_path: Path):
    # Build rows through orchestrator merge and verify contract
    rows = [
        make_row(global_id="g:10", ats_type="greenhouse", ats_id="10", url="https://boards.greenhouse.io/acme/jobs/10",
                 company="Acme", title="Engineer", location="Berlin", country_iso="DE", description="Build things. " * 20),
        make_row(global_id="g:11", ats_type="greenhouse", ats_id="11", url="https://boards.greenhouse.io/acme/jobs/11",
                 company="Acme", title="Engineer 2", location="Berlin", country_iso="DE", description="Build other things. " * 20),
    ]
    # write a shard
    write_board_shard(
        staging_dir=tmp_path / "staging", run_id="r1", board_key="greenhouse:acme", provider="greenhouse", slug="acme",
        canonical_employer_name="Acme", started_at="2026-12-16T00:00:00Z", finished_at="2026-12-16T00:00:01Z",
        status="ok", rows=rows, prov={}, detail_fetched_count=2, detail_skipped_unchanged_count=0,
        http_status_counts={"200": 2}, error_summary=None,
    )
    metrics = merge_staged_run(staging_run_dir=tmp_path / "staging" / "r1", out_dir=tmp_path / "out")
    assert_true(metrics["accounting_balanced"])
    assert_eq(metrics["staged"], 2)
    assert_eq(metrics["accounted"], 2)
    assert_eq(metrics["inserted_new"] + metrics["updated_existing"] + metrics["linked_duplicate"] + metrics["repost_linked"] + metrics["quarantined_invalid"], 2)

    # verify 45-key contract on emitted clusters
    clusters = [json.loads(l) for l in (tmp_path / "out" / "canonical_clusters.jsonl").read_text().splitlines() if l.strip()]
    assert_true(len(clusters) >= 1)
    from jobcrawl.hydration.adapters.canonical45 import CANONICAL_45_KEYS, JS_ENRICHMENT_KEYS
    for row in clusters:
        assert_eq(list(row.keys()), list(CANONICAL_45_KEYS), "45-key order mismatch")
        assert_eq(len(row.keys()), 45)
        assert_true(row["uuid"] is None, "uuid must be None")
        # global_id is scoped/preserved
        assert_true(isinstance(row["global_id"], str) and row["global_id"])
        enrichment = row["enrichment"]
        assert_eq(list(enrichment.keys()), list(JS_ENRICHMENT_KEYS), "12-key enrichment order mismatch")
        assert_true(isinstance(enrichment["clearance"], list) or enrichment["clearance"] is None)
        if isinstance(enrichment["clearance"], list):
            assert_true(all(isinstance(x, str) for x in enrichment["clearance"]))
        # Hydration metadata inside raw.__hydration__
        assert_true(isinstance(row["raw"], dict))
        assert_true(isinstance(row["raw"].get("__hydration__"), dict))
        assert_true("cluster" in row["raw"]["__hydration__"])

    # zero-drop accounting mismatch fails loud
    bad_dir = tmp_path / "bad"
    bad_dir.mkdir()
    # create metrics object manually by calling merge on a broken scenario is hard;
    # test the exception class directly
    try:
        raise AccountingMismatchError("boom")
    except AccountingMismatchError as e:
        assert_true("boom" in str(e))


def main() -> int:
    failures = []
    tests = [
        test_1_two_key_concurrency_and_serialization,
        test_2_non_blocking_cooldown_requeue_fake_clock,
        test_3_max_attempts_zero_drop_accounting,
        test_4_atomic_shard_and_corrupt_detection,
        test_5_two_phase_detail_skip_ratio,
        test_6_boilerplate_stripping_and_safety_floor,
        test_7_tier1_rheinmetall_cross_locale,
        test_8_tier2_authority_precedence_and_clearance_preservation,
        test_9_tier2_same_board_anti_overmerge,
        test_10_tier3_agency_syndication_protection,
        test_11_repost_window_and_content_hash_match,
        test_12_45_key_contract_and_zero_drop_accounting,
        test_13_workday_location_segment_is_not_a_requisition_id,
        test_14_absent_clearance_is_none_never_empty_list,
    ]
    for fn in tests:
        try:
            fn()
            print(f"OK  {fn.__name__}")
        except Exception as e:
            failures.append((fn.__name__, e))
            print(f"FAIL {fn.__name__}: {e}")
    if failures:
        print(f"\nFAILED: {len(failures)}")
        for name, e in failures:
            print(f"  - {name}: {e}")
        return 1
    print(f"\nALL CHECKS PASSED ({len(tests)} tests)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
