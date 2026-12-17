#!/usr/bin/env python3
"""Atomic per-board shard writer and single-writer committed-shard reader.

Additive module for scale_dedup_v2. Stdlib only.
"""
from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional, Tuple


@dataclass
class ShardManifest:
    schema_version: str
    run_id: str
    board_key: str
    provider: str
    slug: str
    canonical_employer_name: str
    started_at: str
    finished_at: str
    status: str  # ok|empty_board|deferred_max_attempts|error
    row_count: int
    jsonl_sha256: str
    detail_fetched_count: int
    detail_skipped_unchanged_count: int
    http_status_counts: Dict[str, int]
    error_summary: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class StagingAuditResult:
    committed: List[Dict[str, Any]]
    corrupt_or_incomplete_shards: List[Dict[str, Any]]


def _safe_name(s: str) -> str:
    out = []
    for ch in str(s):
        if ch.isalnum() or ch in "._-":
            out.append(ch)
        else:
            out.append("_")
    name = "".join(out).strip("._")
    return name or "board"


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _atomic_write_bytes(path: Path, data: bytes, fsync: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        if fsync:
            os.fsync(f.fileno())
    os.replace(tmp, path)


def _jsonl_bytes(rows: List[Dict[str, Any]]) -> bytes:
    # UTF-8, LF
    if not rows:
        return b""
    return ("\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in rows) + "\n").encode("utf-8")


def write_board_shard(
    *,
    staging_dir: str | Path,
    run_id: str,
    board_key: str,
    provider: str,
    slug: str,
    canonical_employer_name: str,
    started_at: str,
    finished_at: str,
    status: str,
    rows: List[Dict[str, Any]],
    prov: Optional[Dict[str, Any]] = None,
    detail_fetched_count: int = 0,
    detail_skipped_unchanged_count: int = 0,
    http_status_counts: Optional[Dict[str, int]] = None,
    error_summary: Optional[str] = None,
    fsync: bool = False,
) -> Path:
    """Atomically write shard jsonl + prov + manifest (manifest last)."""
    base = Path(staging_dir) / _safe_name(run_id) / "shards"
    base.mkdir(parents=True, exist_ok=True)
    name = _safe_name(board_key)
    jsonl_path = base / f"{name}.jsonl"
    prov_path = base / f"{name}.prov.json"
    manifest_path = base / f"{name}.manifest.json"

    jsonl_data = _jsonl_bytes(rows)
    prov_obj = prov or {}
    prov_data = (json.dumps(prov_obj, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
    row_count = len(rows)
    digest = _sha256_bytes(jsonl_data)

    # write data files first
    _atomic_write_bytes(jsonl_path, jsonl_data, fsync=fsync)
    _atomic_write_bytes(prov_path, prov_data, fsync=fsync)

    manifest = ShardManifest(
        schema_version="shard_v1",
        run_id=run_id,
        board_key=board_key,
        provider=provider,
        slug=slug,
        canonical_employer_name=canonical_employer_name,
        started_at=started_at,
        finished_at=finished_at,
        status=status,
        row_count=row_count,
        jsonl_sha256=digest,
        detail_fetched_count=int(detail_fetched_count),
        detail_skipped_unchanged_count=int(detail_skipped_unchanged_count),
        http_status_counts=dict(http_status_counts or {}),
        error_summary=error_summary,
    )
    manifest_data = (json.dumps(manifest.to_dict(), ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
    _atomic_write_bytes(manifest_path, manifest_data, fsync=fsync)
    return manifest_path


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def iter_committed_shards(staging_run_dir: str | Path) -> Tuple[List[Dict[str, Any]], StagingAuditResult]:
    """Return (committed_manifests_with_rows, audit_result).

    Only consumes boards with a valid .manifest.json whose jsonl_sha256 and row_count
    match the .jsonl file. Orphan .tmp files or checksum mismatches are never silently
    skipped—they are reported in StagingAuditResult.corrupt_or_incomplete_shards.
    """
    run_dir = Path(staging_run_dir)
    shards_dir = run_dir / "shards"
    committed: List[Dict[str, Any]] = []
    problems: List[Dict[str, Any]] = []
    if not shards_dir.exists():
        return committed, StagingAuditResult(committed=[], corrupt_or_incomplete_shards=[{"path": str(shards_dir), "reason": "missing_shards_dir"}])

    # Detect orphan tmp files
    for tmp in sorted(shards_dir.glob("*.tmp")):
        problems.append({"path": str(tmp), "reason": "orphan_tmp"})

    manifests = sorted(shards_dir.glob("*.manifest.json"))
    manifest_stems = set()
    for mp in manifests:
        manifest_stems.add(mp.name[: -len(".manifest.json")])
        try:
            manifest = _read_json(mp)
        except Exception as e:
            problems.append({"path": str(mp), "reason": "manifest_unreadable", "error": str(e)})
            continue
        # validate required fields
        for req in ("schema_version", "row_count", "jsonl_sha256", "board_key"):
            if req not in manifest:
                problems.append({"path": str(mp), "reason": "manifest_missing_field", "field": req})
                manifest = None
                break
        if manifest is None:
            continue
        if manifest.get("schema_version") != "shard_v1":
            problems.append({"path": str(mp), "reason": "unsupported_schema_version", "value": manifest.get("schema_version")})
            continue
        stem = mp.name[: -len(".manifest.json")]
        jsonl_path = shards_dir / f"{stem}.jsonl"
        prov_path = shards_dir / f"{stem}.prov.json"
        if not jsonl_path.exists():
            problems.append({"path": str(mp), "reason": "missing_jsonl", "jsonl": str(jsonl_path)})
            continue
        if not prov_path.exists():
            problems.append({"path": str(mp), "reason": "missing_prov", "prov": str(prov_path)})
            continue
        data = jsonl_path.read_bytes()
        digest = _sha256_bytes(data)
        if digest != manifest.get("jsonl_sha256"):
            problems.append({"path": str(mp), "reason": "jsonl_sha256_mismatch", "expected": manifest.get("jsonl_sha256"), "actual": digest})
            continue
        # count rows
        rows: List[Dict[str, Any]] = []
        try:
            if data.strip():
                for line in data.decode("utf-8").splitlines():
                    if line.strip():
                        rows.append(json.loads(line))
        except Exception as e:
            problems.append({"path": str(mp), "reason": "jsonl_parse_error", "error": str(e)})
            continue
        if len(rows) != int(manifest.get("row_count", -1)):
            problems.append({"path": str(mp), "reason": "row_count_mismatch", "expected": manifest.get("row_count"), "actual": len(rows)})
            continue
        try:
            prov = _read_json(prov_path)
        except Exception as e:
            problems.append({"path": str(mp), "reason": "prov_unreadable", "error": str(e)})
            continue
        committed.append({"manifest": manifest, "rows": rows, "prov": prov, "manifest_path": str(mp), "jsonl_path": str(jsonl_path)})

    # Detect orphan jsonl/prov without manifest
    for jp in sorted(shards_dir.glob("*.jsonl")):
        stem = jp.name[: -len(".jsonl")]
        if stem not in manifest_stems:
            problems.append({"path": str(jp), "reason": "orphan_jsonl_without_manifest"})
    for pp in sorted(shards_dir.glob("*.prov.json")):
        stem = pp.name[: -len(".prov.json")]
        if stem not in manifest_stems:
            problems.append({"path": str(pp), "reason": "orphan_prov_without_manifest"})

    return committed, StagingAuditResult(committed=[c["manifest"] for c in committed], corrupt_or_incomplete_shards=problems)
