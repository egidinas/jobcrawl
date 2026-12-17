#!/usr/bin/env python3
"""End-to-end scalable batch pipeline.

Wires scheduler_pool + optional two-phase detail-skip + shard_staging + single-writer
cluster_dedup. Additive module for scale_dedup_v2. Stdlib only.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from jobcrawl.hydration.boilerplate import EmployerBoilerplateModel
from jobcrawl.hydration.cluster_dedup import MedallionDeduplicator, _ensure_enrichment, _ensure_raw_meta
from jobcrawl.hydration.scheduler_pool import BoardWorkScheduler, CooldownExceeded, RetryableCooldownError, ScheduledTask
from jobcrawl.hydration.shard_staging import StagingAuditResult, iter_committed_shards, write_board_shard


class AccountingMismatchError(RuntimeError):
    pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _atomic_write_jsonl(path: Path, rows: Sequence[Dict[str, Any]]) -> None:
    data = "".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows)
    _atomic_write_text(path, data)


def _json_default(obj: Any) -> Any:
    if isinstance(obj, set):
        return sorted(obj)
    if isinstance(obj, Path):
        return str(obj)
    return str(obj)


def _atomic_write_json(path: Path, obj: Any) -> None:
    _atomic_write_text(path, json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=False, default=_json_default) + "\n")


@dataclass
class BoardTaskInput:
    task_id: str
    provider: str
    slug: str
    board_key: str
    host_key: str
    tenant_key: str
    canonical_employer_name: str = ""
    payload: Any = None
    priority: int = 0


def _board_key_for(task: BoardTaskInput) -> str:
    return task.board_key or f"{task.provider}:{task.slug}"


def _supports_two_phase(adapter: Any) -> bool:
    return callable(getattr(adapter, "fetch_listing_summaries", None)) and callable(getattr(adapter, "fetch_job_detail", None))


def _normalize_rows(value: Any) -> List[Dict[str, Any]]:
    if value is None:
        return []
    if isinstance(value, list):
        return [dict(r) for r in value if isinstance(r, dict)]
    if isinstance(value, dict):
        # maybe {"rows":[...]} or single row
        if "rows" in value and isinstance(value["rows"], list):
            return [dict(r) for r in value["rows"] if isinstance(r, dict)]
        return [dict(value)]
    return []


def _listing_key(summary: Dict[str, Any]) -> str:
    for k in ("global_id", "ats_id", "id", "url"):
        v = summary.get(k)
        if v:
            return str(v)
    return json.dumps(summary, sort_keys=True, ensure_ascii=False)


def _listing_updated_at(summary: Dict[str, Any]) -> str:
    for k in ("listing_updated_at", "source_updated_at", "updated_at", "posted_at"):
        v = summary.get(k)
        if v:
            return str(v)
    return ""


def run_board_fetch(
    *,
    adapter: Any,
    task: BoardTaskInput,
    prior_state: Optional[Dict[str, Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Fetch one board, using two-phase detail skip when supported.

    Returns dict with rows/prov/counts/status.
    """
    prior_state = prior_state or {}
    http_status_counts: Dict[str, int] = {}
    detail_fetched_count = 0
    detail_skipped_unchanged_count = 0
    rows: List[Dict[str, Any]] = []

    if _supports_two_phase(adapter):
        summaries = adapter.fetch_listing_summaries(task.slug) or []
        for summary in summaries:
            key = _listing_key(summary)
            updated = _listing_updated_at(summary)
            prev = prior_state.get(key)
            if prev and prev.get("listing_updated_at") == updated and prev.get("row"):
                row = dict(prev["row"])
                row["last_seen_at"] = _now_iso()
                rows.append(row)
                detail_skipped_unchanged_count += 1
                continue
            detail = adapter.fetch_job_detail(summary)
            if isinstance(detail, dict) and detail.get("__http_status__"):
                code = str(detail["__http_status__"])
                http_status_counts[code] = http_status_counts.get(code, 0) + 1
            detail_rows = _normalize_rows(detail)
            if not detail_rows:
                # fallback: use summary as row
                detail_rows = [dict(summary)]
            for r in detail_rows:
                rows.append(r)
            detail_fetched_count += 1
    else:
        value = adapter.fetch_jobs(task.slug)
        rows = _normalize_rows(value)
        detail_fetched_count = len(rows)

    status = "empty_board" if len(rows) == 0 else "ok"
    prov = {
        "board_key": task.board_key,
        "provider": task.provider,
        "slug": task.slug,
        "row_count": len(rows),
        "detail_fetched_count": detail_fetched_count,
        "detail_skipped_unchanged_count": detail_skipped_unchanged_count,
        "http_status_counts": http_status_counts,
    }
    return {
        "status": status,
        "rows": rows,
        "prov": prov,
        "detail_fetched_count": detail_fetched_count,
        "detail_skipped_unchanged_count": detail_skipped_unchanged_count,
        "http_status_counts": http_status_counts,
    }


def run_staged_boards(
    *,
    tasks: Sequence[BoardTaskInput],
    adapter_factory: Callable[[BoardTaskInput], Any],
    staging_dir: str | Path,
    run_id: str,
    scheduler: Optional[BoardWorkScheduler] = None,
    prior_state_by_board: Optional[Dict[str, Dict[str, Dict[str, Any]]]] = None,
    max_workers: int = 8,
) -> Dict[str, Any]:
    """Run boards through scheduler and write one atomic shard per board outcome."""
    scheduler = scheduler or BoardWorkScheduler(max_workers=max_workers)
    prior_state_by_board = prior_state_by_board or {}
    results: List[Dict[str, Any]] = []

    def handler(sched_task: ScheduledTask) -> Dict[str, Any]:
        task: BoardTaskInput = sched_task.payload["task_input"]
        started_at = _now_iso()
        board_key = _board_key_for(task)
        try:
            adapter = adapter_factory(task)
            prior_state = prior_state_by_board.get(board_key, {})
            out = run_board_fetch(adapter=adapter, task=task, prior_state=prior_state)
            finished_at = _now_iso()
            manifest_path = write_board_shard(
                staging_dir=staging_dir,
                run_id=run_id,
                board_key=board_key,
                provider=task.provider,
                slug=task.slug,
                canonical_employer_name=task.canonical_employer_name,
                started_at=started_at,
                finished_at=finished_at,
                status=out["status"],
                rows=out["rows"],
                prov=out["prov"],
                detail_fetched_count=out["detail_fetched_count"],
                detail_skipped_unchanged_count=out["detail_skipped_unchanged_count"],
                http_status_counts=out["http_status_counts"],
                error_summary=None,
            )
            return {"status": out["status"], "manifest_path": str(manifest_path), "board_key": board_key}
        except (RetryableCooldownError, CooldownExceeded):
            raise
        except Exception as e:
            finished_at = _now_iso()
            manifest_path = write_board_shard(
                staging_dir=staging_dir,
                run_id=run_id,
                board_key=board_key,
                provider=task.provider,
                slug=task.slug,
                canonical_employer_name=task.canonical_employer_name,
                started_at=started_at,
                finished_at=finished_at,
                status="error",
                rows=[],
                prov={"board_key": board_key, "provider": task.provider, "slug": task.slug, "error": f"{type(e).__name__}: {e}"},
                detail_fetched_count=0,
                detail_skipped_unchanged_count=0,
                http_status_counts={},
                error_summary=f"{type(e).__name__}: {e}",
            )
            return {"status": "error", "manifest_path": str(manifest_path), "board_key": board_key, "error": f"{type(e).__name__}: {e}"}

    for t in tasks:
        scheduler.enqueue(ScheduledTask(
            task_id=t.task_id,
            provider=t.provider,
            slug=t.slug,
            host_key=t.host_key,
            tenant_key=t.tenant_key,
            payload={"task_input": t},
            priority=t.priority,
        ))

    task_results = scheduler.run(handler)

    # For deferred_max_attempts, ensure we have an explicit shard (zero silent drop)
    deferred = [r for r in task_results if r.status == "deferred_max_attempts"]
    for r in deferred:
        t = next((x for x in tasks if x.task_id == r.task_id), None)
        if t is None:
            continue
        board_key = _board_key_for(t)
        write_board_shard(
            staging_dir=staging_dir,
            run_id=run_id,
            board_key=board_key,
            provider=t.provider,
            slug=t.slug,
            canonical_employer_name=t.canonical_employer_name,
            started_at=_now_iso(),
            finished_at=_now_iso(),
            status="deferred_max_attempts",
            rows=[],
            prov={"board_key": board_key, "provider": t.provider, "slug": t.slug, "error": r.error, "wait_s": r.wait_s, "attempts": r.attempts},
            detail_fetched_count=0,
            detail_skipped_unchanged_count=0,
            http_status_counts={},
            error_summary=r.error or "deferred_max_attempts",
        )

    return {
        "run_id": run_id,
        "staging_dir": str(staging_dir),
        "task_results": [r.__dict__ for r in task_results],
    }


def merge_staged_run(
    *,
    staging_run_dir: str | Path,
    out_dir: str | Path,
    repost_window_days: int = 30,
    audit_sample_size: int = 25,
    stage_summary: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Single-writer merge of committed shards into deduped outputs."""
    staging_run_dir = Path(staging_run_dir)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    committed, audit = iter_committed_shards(staging_run_dir)
    if audit.corrupt_or_incomplete_shards:
        # fail loud
        raise RuntimeError(f"corrupt_or_incomplete_shards: {json.dumps(audit.corrupt_or_incomplete_shards[:10], ensure_ascii=False)}")

    # Fit boilerplate model on all rows
    all_rows: List[Dict[str, Any]] = []
    for item in committed:
        for row in item["rows"]:
            # attach employer key for boilerplate fitting
            r = dict(row)
            r.setdefault("canonical_employer_key", item["manifest"].get("canonical_employer_name") or r.get("company") or "")
            all_rows.append(r)
    boiler = EmployerBoilerplateModel()
    boiler.fit(all_rows, employer_key_field="canonical_employer_key", text_field="description")

    deduper = MedallionDeduplicator(boilerplate_model=boiler, repost_window_days=repost_window_days, audit_sample_size=audit_sample_size)

    # Accounting
    staged = 0
    inserted_new = 0
    updated_existing = 0
    linked_duplicate = 0
    repost_linked = 0
    quarantined_invalid = 0
    detail_fetched_count = 0
    detail_skipped_unchanged_count = 0
    content_cache_hits = 0
    seen_content_hashes: set[str] = set()
    per_tier_merge_counts: Dict[str, int] = {}

    # deterministic order
    for item in sorted(committed, key=lambda x: (x["manifest"].get("board_key", ""), x["manifest"].get("provider", ""))):
        manifest = item["manifest"]
        detail_fetched_count += int(manifest.get("detail_fetched_count") or 0)
        detail_skipped_unchanged_count += int(manifest.get("detail_skipped_unchanged_count") or 0)
        for row in item["rows"]:
            staged += 1
            row = dict(row)
            # ensure raw.__hydration__ exists
            _ensure_raw_meta(row)
            _ensure_enrichment(row)
            res = deduper.ingest(row, board_key=manifest.get("board_key") or f"{manifest.get('provider')}:{manifest.get('slug')}", provider=manifest.get("provider"), canonical_employer_name=manifest.get("canonical_employer_name"))
            if res.status == "inserted_new":
                inserted_new += 1
            elif res.status == "updated_existing":
                updated_existing += 1
            elif res.status == "linked_duplicate":
                linked_duplicate += 1
                tier = res.match_tier or "unknown"
                per_tier_merge_counts[tier] = per_tier_merge_counts.get(tier, 0) + 1
            elif res.status == "repost_linked":
                repost_linked += 1
            elif res.status == "quarantined_invalid":
                quarantined_invalid += 1
            else:
                quarantined_invalid += 1
            # Content-hash cache-hit count: same content hash seen before
            sid = res.sighting_id
            if sid and sid in deduper.sightings:
                p15 = deduper.sightings[sid].content_hash
                if p15 in seen_content_hashes:
                    content_cache_hits += 1
                else:
                    seen_content_hashes.add(p15)

    outputs = deduper.build_outputs()
    outputs["dedup_audit_sample"] = deduper.finalize_audit_samples()

    # Write outputs atomically
    _atomic_write_jsonl(out_dir / "sightings.jsonl", outputs["sightings"])
    _atomic_write_jsonl(out_dir / "canonical_clusters.jsonl", outputs["canonical_clusters"])
    _atomic_write_jsonl(out_dir / "cluster_membership.jsonl", outputs["cluster_membership"])
    _atomic_write_jsonl(out_dir / "dedup_audit_sample.jsonl", outputs["dedup_audit_sample"])

    accounted = inserted_new + updated_existing + linked_duplicate + repost_linked + quarantined_invalid
    metrics = {
        "run_dir": str(staging_run_dir),
        "staged": staged,
        "inserted_new": inserted_new,
        "updated_existing": updated_existing,
        "linked_duplicate": linked_duplicate,
        "repost_linked": repost_linked,
        "quarantined_invalid": quarantined_invalid,
        "accounted": accounted,
        "accounting_balanced": accounted == staged,
        "detail_fetched_count": detail_fetched_count,
        "detail_skipped_unchanged_count": detail_skipped_unchanged_count,
        "detail_skip_ratio": (detail_skipped_unchanged_count / max(1, detail_fetched_count + detail_skipped_unchanged_count)),
        "content_cache_hit_count": content_cache_hits,
        "per_tier_merge_counts": per_tier_merge_counts,
        "committed_shards": len(committed),
        "corrupt_or_incomplete_shards": audit.corrupt_or_incomplete_shards,
        "stage_summary": stage_summary or {},
    }

    # Fail-loud invariant
    if not metrics["accounting_balanced"]:
        _atomic_write_json(out_dir / "run_metrics.json", metrics)
        raise AccountingMismatchError(
            f"zero-drop accounting mismatch: staged={staged} accounted={accounted} "
            f"(inserted_new={inserted_new} updated_existing={updated_existing} linked_duplicate={linked_duplicate} "
            f"repost_linked={repost_linked} quarantined_invalid={quarantined_invalid})"
        )

    _atomic_write_json(out_dir / "run_metrics.json", metrics)
    return metrics


def run_batch(
    *,
    tasks: Sequence[BoardTaskInput],
    adapter_factory: Callable[[BoardTaskInput], Any],
    staging_dir: str | Path,
    run_id: str,
    out_dir: str | Path,
    scheduler: Optional[BoardWorkScheduler] = None,
    prior_state_by_board: Optional[Dict[str, Dict[str, Dict[str, Any]]]] = None,
    max_workers: int = 8,
    repost_window_days: int = 30,
    audit_sample_size: int = 25,
) -> Dict[str, Any]:
    stage = run_staged_boards(tasks=tasks, adapter_factory=adapter_factory, staging_dir=staging_dir, run_id=run_id,
                              scheduler=scheduler, prior_state_by_board=prior_state_by_board, max_workers=max_workers)
    task_results = stage.get("task_results", [])
    stage_summary = {
        "total_tasks": len(task_results),
        "ok": sum(1 for r in task_results if r.get("status") == "ok"),
        "empty_board": sum(1 for r in task_results if r.get("status") == "empty_board"),
        "deferred_max_attempts": sum(1 for r in task_results if r.get("status") == "deferred_max_attempts"),
        "error": sum(1 for r in task_results if r.get("status") == "error"),
    }
    metrics = merge_staged_run(staging_run_dir=Path(staging_dir) / run_id, out_dir=out_dir,
                               repost_window_days=repost_window_days, audit_sample_size=audit_sample_size,
                               stage_summary=stage_summary)
    return {"stage": stage, "metrics": metrics}
