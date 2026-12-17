#!/usr/bin/env python3
"""
Live-hydration CLI runner for the new adapters (`--live --limit N`).

OFFLINE BY DEFAULT: without `--live` the runner prints the PLAN (adapter,
strategy, board, limit, gap, details) and fetches NOTHING — safe to run in
review/CI. With `--live` it performs real fetches through the shared
probe_verify path (HostBackoff + ProviderBreaker + triage + honest UA) and
emits **45-key CanonicalJob** records as JSONL via canonical45.

`--live` REQUIRES owner-approved crawl policy (AGENTS.md): robots /
Content-Signal `search=no` compliance, honest identifying User-Agent, no
login, no stealth/proxy vendors. The runner prints that reminder on every
live run and never bypasses the Content-Signal blocklist (enforced upstream
in the adapters, e.g. teamtailor's BlocklistError).
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import json
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from jobcrawl.hydration.adapters import registry
from jobcrawl.hydration.adapters.base import DEFAULT_META_KEY
from jobcrawl.hydration.adapters.board_config import BoardConfig, load_board_config_file, resolve_board_config
from jobcrawl.hydration.adapters.canonical45 import canonicalize_45_dict, to_canonical_45, validate_canonical_45
from jobcrawl.hydration.adapters.jsonld_fallback import get_scraper_for_url
from jobcrawl.hydration.adapters.probe_verify import HostBackoff, HostConcurrencyLimiter, MinGapRateLimiter, ProviderBreaker

LIVE_SOURCE = "live_verified_ats"
POLICY_REMINDER = (
    "POLICY REMINDER: --live performs real network fetches. It is only "
    "permitted under owner-approved crawl policy (AGENTS.md): robots / "
    "Content-Signal compliance, honest UA, no login, no stealth/proxy. "
    "The Content-Signal search=no blocklist is enforced in the adapters."
)


# ---------------------------------------------------------------------------
# Plan (offline) resolution
# ---------------------------------------------------------------------------


def resolve_board(provider: Optional[str], url: Optional[str], slug: Optional[str]) -> Tuple[Any, str, str, str]:
    """Resolve (adapter_class, provider_name, strategy, board) from the args.

    `board` is what gets passed to `fetch_jobs`: the explicit --slug when
    given, else the --url (workday/company_pages/sap accept URLs; the
    JSON-LD fallback is per-URL).
    """
    if provider:
        cls = registry.get_adapter(provider)
        if cls is None:
            raise SystemExit(f"unknown provider {provider!r}; registered: {registry.registered_providers()}")
        board = (slug or url or "").strip()
        if not board:
            raise SystemExit(f"--slug or --url is required for provider {provider!r}")
        return cls, provider, "provider", board
    if url:
        cls, strategy, reason = get_scraper_for_url(url)
        if cls is None:
            raise SystemExit(f"cannot route {url!r}: {reason}")
        board = (slug or url).strip()
        prov = getattr(cls, "provider_name", "?")
        return cls, prov, strategy, board
    raise SystemExit("provide --provider (with --url/--slug) or --url for auto-routing")


def build_plan(provider: Optional[str], url: Optional[str], slug: Optional[str],
               limit: int, gap: float, include_details: bool) -> Dict[str, Any]:
    """The offline plan dict (no network, no fetching)."""
    cls, prov, strategy, board = resolve_board(provider, url, slug)
    return {
        "mode": "plan",  # plan mode fetches nothing; --live is required for fetches
        "adapter": cls.__name__,
        "provider": prov,
        "strategy": strategy,
        "board": board,
        "limit": limit,
        "gap_s": gap,
        "include_details": include_details,
        "output_keys": 45,
        "note": "plan mode fetches nothing; pass --live for an owner-authorized run",
    }


# ---------------------------------------------------------------------------
# Live transport (urllib via worker thread; triage lives in probe_verify)
# ---------------------------------------------------------------------------


def _host_of_url(url: str) -> str:
    try:
        from urllib.parse import urlsplit
        return (urlsplit(url).hostname or "").lower()
    except Exception:
        return ""


def make_live_transport(timeout: float = 30.0, telemetry: Optional[Dict[str, Any]] = None):
    """Build the live transport: (url, headers, method, body) -> (status, bytes, headers).

    urllib.error.URLError propagates so probe_verify's classify_error triages
    DNS / TIMEOUT_TLS; HTTPError answers with its status code. The honest
    identifying UA is set by fetch_with_retry's default headers.
    `telemetry` (optional) accumulates per-provider/per-host HTTP status counts.
    """
    async def transport(url: str, headers: Dict[str, str], method: str,
                        body: Optional[bytes]) -> Tuple[int, bytes, Dict[str, str]]:
        def _fetch() -> Tuple[int, bytes, Dict[str, str]]:
            req = urllib.request.Request(url, data=body, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    status, payload, resp_headers = resp.status, resp.read(), dict(resp.headers)
            except urllib.error.HTTPError as exc:
                try:
                    payload = exc.read()
                except Exception:
                    payload = b""
                status, resp_headers = exc.code, dict(exc.headers or {})
            if telemetry is not None:
                host = _host_of_url(url)
                telemetry.setdefault("http_status_by_host", {})
                telemetry["http_status_by_host"].setdefault(host, {})
                key = str(status)
                telemetry["http_status_by_host"][host][key] = telemetry["http_status_by_host"][host].get(key, 0) + 1
                telemetry.setdefault("http_status_total", {})
                telemetry["http_status_total"][key] = telemetry["http_status_total"].get(key, 0) + 1
            return status, payload, resp_headers
        return await asyncio.to_thread(_fetch)

    return transport


# ---------------------------------------------------------------------------
# Merge (hydration over a previous snapshot)
# ---------------------------------------------------------------------------


def merge_snapshots(
    old_records: List[Dict[str, Any]],
    new_records: List[Dict[str, Any]],
    old_provenance: Optional[Dict[str, Dict[str, str]]] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Hydrate a previous 45-key snapshot with a fresh live fetch.

    Precedence: the live fetch is `live_verified_ats` (highest) over stored
    rows whose provenance comes from the sidecar (missing sidecar ->
    `static_snapshot`, conservative). Rules (hydration_merger):
      * NULLs/lower precedence never overwrite higher-validity fields;
      * additive fields fill cleanly;
      * old-only rows (not re-fetched) are KEPT — nothing is lost.

    Uses hydration_merger.hydrate_records(...) (Tier-1 fallback matching +
    Tier-2 cross-aggregator bridge) rather than global_id-only lookup.
    Legacy prior rows are normalized (missing enrichment subkeys backfilled)
    before merge so they are retained intact.
    """
    from jobcrawl.hydration.hydration_merger import hydrate_records, normalize_legacy_record, validate_45_keys

    old_prov = old_provenance or {}
    normalized_old: List[Dict[str, Any]] = []
    invalid_prior_rows: List[Dict[str, Any]] = []
    for i, rec in enumerate(old_records):
        if not isinstance(rec, dict):
            invalid_prior_rows.append({"index": i, "reason": "prior row is not a dict"})
            continue
        normalized_old.append(normalize_legacy_record(rec))

    db_prov = [old_prov.get(r.get("global_id"), {}) if isinstance(r, dict) else {} for r in normalized_old]

    # Only merge records that have an identity anchor; keep invalids out of merge.
    # Normalize new records too so raw.__hydration__ metadata is visible to merge.
    valid_new: List[Dict[str, Any]] = []
    invalid_new: List[Dict[str, Any]] = []
    for rec in new_records:
        if not isinstance(rec, dict) or not rec.get("global_id"):
            invalid_new.append({"reason": "new row missing global_id or not a dict"})
            continue
        valid_new.append(normalize_legacy_record(rec))

    result = hydrate_records(
        normalized_old,
        valid_new,
        snapshot_source=LIVE_SOURCE,
        db_source="static_snapshot",
        db_provenance=db_prov,
    )
    merged = result["records"]
    per = result["results"]

    # Determine which old records were matched (touched) by any snapshot.
    matched_old_indexes = {r["index"] for r in per if r.get("action") == "merged"}
    merged_count = sum(1 for r in per if r.get("action") == "merged")
    kept_old_only = sum(1 for i in range(len(normalized_old)) if i not in matched_old_indexes)
    stats = {
        "merged": merged_count,
        "new_only": sum(1 for r in per if r.get("action") == "inserted"),
        "kept_old_only": kept_old_only,
        "conflicts": sum(len(r.get("conflicts") or []) for r in per),
        "invalid_prior_rows": invalid_prior_rows,
        "invalid_new_rows": invalid_new,
        "invalid": len(invalid_prior_rows) + len(invalid_new),
        "valid_prior_rows": len(normalized_old),
    }
    # Ensure accounting invariant.
    assert merged_count + kept_old_only == len(normalized_old), (
        f"row accounting mismatch: merged({merged_count}) + kept_old_only({kept_old_only}) != valid_prior_rows({len(normalized_old)})"
    )

    # Validate rows; never silently drop. Surface corrupt rows explicitly.
    out: List[Dict[str, Any]] = []
    out_provenance: Dict[str, Dict[str, str]] = {}
    invalid_merged_rows: List[Dict[str, Any]] = []
    for idx, rec in enumerate(merged):
        problems = validate_45_keys(rec) if isinstance(rec, dict) else ["not a dict"]
        if problems:
            invalid_merged_rows.append({"global_id": rec.get("global_id") if isinstance(rec, dict) else None, "problems": problems})
            # Keep the row (never silently drop) but mark as invalid in stats.
            out.append(rec)
        else:
            out.append(rec)
        gid = rec.get("global_id") if isinstance(rec, dict) else None
        if gid:
            prov = result.get("provenance", [])
            if idx < len(prov) and isinstance(prov[idx], dict):
                out_provenance[gid] = dict(prov[idx])
    stats["invalid_merged_rows"] = invalid_merged_rows
    stats["invalid"] = len(invalid_prior_rows) + len(invalid_new) + len(invalid_merged_rows)
    stats["dropped"] = 0
    stats["provenance"] = out_provenance
    return out, stats


def _read_jsonl(path: Path) -> List[Dict[str, Any]]:
    out = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            out.append(json.loads(line))
    return out


# ---------------------------------------------------------------------------
# Telemetry
# ---------------------------------------------------------------------------


def _has_stated_clearance(record: Dict[str, Any]) -> bool:
    """True when canonical export indicates a stated clearance.

    Handles Turn 2E schema: enrichment.clearance is list[str] | None.
    Also tolerates legacy dict shape and raw.__hydration__.clearance_detail.
    """
    if not isinstance(record, dict):
        return False
    enr = record.get("enrichment") if isinstance(record.get("enrichment"), dict) else {}
    clr = enr.get("clearance")
    if isinstance(clr, list):
        return len([x for x in clr if isinstance(x, str) and x.strip()]) > 0
    if isinstance(clr, dict):
        return bool(clr.get("stated"))
    if isinstance(clr, str):
        return bool(clr.strip())
    raw = record.get("raw")
    hmeta = {}
    if isinstance(raw, dict):
        hmeta = raw.get(DEFAULT_META_KEY) if isinstance(raw.get(DEFAULT_META_KEY), dict) else {}
    elif isinstance(raw, str):
        s = raw.strip()
        if s.startswith("{"):
            try:
                obj = json.loads(s)
                if isinstance(obj, dict) and isinstance(obj.get(DEFAULT_META_KEY), dict):
                    hmeta = obj[DEFAULT_META_KEY]
            except Exception:
                hmeta = {}
    detail = hmeta.get("clearance_detail")
    if isinstance(detail, dict):
        return bool(detail.get("stated"))
    if isinstance(detail, list):
        return len(detail) > 0
    return False


def _unmapped_keys_seen(records: List[Dict[str, Any]]) -> Dict[str, Dict[str, int]]:
    """Frequency table of unmapped field keys per provider."""
    out: Dict[str, Dict[str, int]] = {}
    for rec in records:
        provider = str(rec.get("ats_type") or "unknown")
        enr = rec.get("enrichment") if isinstance(rec.get("enrichment"), dict) else {}
        unmapped = enr.get("unmapped_fields") if isinstance(enr.get("unmapped_fields"), dict) else {}
        if not unmapped:
            raw = rec.get("raw")
            hmeta = {}
            if isinstance(raw, dict):
                hmeta = raw.get(DEFAULT_META_KEY) if isinstance(raw.get(DEFAULT_META_KEY), dict) else {}
            elif isinstance(raw, str):
                s = raw.strip()
                if s.startswith("{"):
                    try:
                        obj = json.loads(s)
                        if isinstance(obj, dict) and isinstance(obj.get(DEFAULT_META_KEY), dict):
                            hmeta = obj[DEFAULT_META_KEY]
                    except Exception:
                        hmeta = {}
            unmapped = hmeta.get("unmapped_fields") if isinstance(hmeta.get("unmapped_fields"), dict) else {}
        if not isinstance(unmapped, dict) or not unmapped:
            continue
        bucket = out.setdefault(provider, {})
        for key in unmapped.keys():
            bucket[str(key)] = bucket.get(str(key), 0) + 1
    # stable ordering by frequency desc then key
    return {prov: dict(sorted(keys.items(), key=lambda kv: (-kv[1], kv[0]))) for prov, keys in sorted(out.items())}


# ---------------------------------------------------------------------------
# Live run
# ---------------------------------------------------------------------------


def _run_one_board(
    *,
    provider: Optional[str],
    url: Optional[str],
    slug: Optional[str],
    args: argparse.Namespace,
    roster: Any,
    host_backoff: HostBackoff,
    provider_breaker: ProviderBreaker,
    limiter: HostConcurrencyLimiter,
) -> Dict[str, Any]:
    cls, prov, strategy, board = resolve_board(provider, url, slug)
    board_config = resolve_board_config(roster, provider=prov, board=board,
                                        company_name=getattr(args, "company_name", None))
    telemetry: Dict[str, Any] = {"http_status_by_host": {}, "http_status_total": {}}
    transport = make_live_transport(timeout=args.timeout, telemetry=telemetry)
    rate_limiter = MinGapRateLimiter(args.gap)
    adapter = cls()

    params = inspect.signature(adapter.fetch_jobs).parameters
    kwargs: Dict[str, Any] = {}
    if "limit" in params:
        kwargs["limit"] = args.limit
    if "transport" in params:
        kwargs["transport"] = transport
    if "rate_limiter" in params:
        kwargs["rate_limiter"] = rate_limiter
    if "include_details" in params:
        kwargs["include_details"] = not args.no_details
    if "limiter" in params:
        kwargs["limiter"] = limiter
    if "host_backoff" in params:
        kwargs["host_backoff"] = host_backoff
    if "provider_breaker" in params:
        kwargs["provider_breaker"] = provider_breaker
    if "board_config" in params and board_config is not None:
        kwargs["board_config"] = board_config

    records = adapter.fetch_jobs(board, **kwargs)

    out_records: List[Dict[str, Any]] = []
    provenance: Dict[str, Dict[str, str]] = {}
    for rec in records:
        raw_payload = None
        if isinstance(getattr(rec, 'raw', None), str):
            try:
                _obj = json.loads(rec.raw)
                if isinstance(_obj, dict):
                    raw_payload = _obj
            except Exception:
                raw_payload = None
        elif isinstance(getattr(rec, 'raw', None), dict):
            raw_payload = rec.raw
        consumed = None
        ck = getattr(adapter, 'CONSUMED_KEYS', None)
        if ck is None:
            mod = sys.modules.get(type(adapter).__module__)
            ck = getattr(mod, 'CONSUMED_KEYS', None) if mod else None
        if isinstance(ck, (set, list, tuple)):
            consumed = set(str(k) for k in ck)
        d = to_canonical_45(rec, raw_payload=raw_payload, consumed_keys=consumed)
        # If company name override is present, enforce canonical company in emitted record.
        if board_config and board_config.name and not d.get("company"):
            d["company"] = board_config.name
        problems = validate_canonical_45(d)
        if problems:
            print(f"WARNING: record {getattr(rec,'ats_id','?')} fails 45-key validation: {problems}",
                  file=sys.stderr)
        out_records.append(d)
        # Key provenance by exported JS global_id (not internal Python ID).
        gid = d.get("global_id") or rec.global_id
        provenance[gid] = {k: LIVE_SOURCE for k in d if k != "enrichment"}

    # Provider-level status counts (attribute to this provider for easier drift review)
    telemetry["http_status_by_provider"] = {prov: telemetry.get("http_status_total", {})}

    return {
        "provider": prov,
        "strategy": strategy,
        "board": board,
        "board_config": asdict_board_config(board_config),
        "records": out_records,
        "provenance": provenance,
        "fetched": len(records),
        "walk": getattr(adapter, "last_sweep", None) or getattr(adapter, "last_board", None),
        "telemetry": telemetry,
    }


def asdict_board_config(cfg: Optional[BoardConfig]) -> Optional[Dict[str, Any]]:
    if cfg is None:
        return None
    return {
        "provider": cfg.provider,
        "board_slug": cfg.board_slug,
        "name": cfg.name,
        "careers_url": cfg.careers_url,
        "enabled": cfg.enabled,
        "search_allowed": cfg.search_allowed,
        "max_concurrency": cfg.max_concurrency,
    }


def _policy_block_reason(roster: Any, provider: Optional[str], url: Optional[str], slug: Optional[str]) -> Optional[str]:
    """Why a board must not be dispatched, or None. The roster's global `crawler_enabled` switch and the matching
    entry's `enabled` / `search_allowed` flags are crawl gates; some adapters (company_pages) never see the board
    config, so they cannot enforce them later."""
    if roster is None:
        return None
    if not getattr(roster, "crawler_enabled", True):
        return "crawler_enabled=false"
    entry = None
    for b in getattr(roster, "boards", []) or []:
        same_slug = bool(slug) and b.board_slug == slug and (not provider or b.provider == provider)
        same_url = bool(url) and bool(b.careers_url) and b.careers_url.rstrip("/").lower() == str(url).rstrip("/").lower()
        if same_slug or same_url:
            entry = b
            break
    if entry is not None:
        if not entry.enabled:
            return "enabled=false"
        if not entry.search_allowed:
            return "search_allowed=false"
    return None


def run_live(args: argparse.Namespace) -> Dict[str, Any]:
    print(POLICY_REMINDER, file=sys.stderr)
    roster = load_board_config_file(args.board_config) if getattr(args, "board_config", None) else None

    # Resolve board list (single-board backward compat by default).
    boards: List[Dict[str, Optional[str]]] = []
    if roster is not None and not (args.provider or args.url or args.slug):
        for b in roster.boards:
            boards.append({"provider": b.provider, "url": b.careers_url or None, "slug": b.board_slug or None})
    else:
        boards.append({"provider": args.provider, "url": args.url, "slug": args.slug})

    # Policy gates come before dispatch: a blocked board is neither fetched nor reported as an empty walk.
    skipped_by_policy: List[Dict[str, Any]] = []
    allowed: List[Dict[str, Optional[str]]] = []
    for b in boards:
        why = _policy_block_reason(roster, b["provider"], b["url"], b["slug"])
        if why:
            skipped_by_policy.append({"provider": b["provider"], "board": b["slug"] or b["url"], "reason": why})
            print(f"SKIPPED by roster policy ({why}): {b['provider']} {b['slug'] or b['url']}", file=sys.stderr)
        else:
            allowed.append(b)
    boards = allowed

    max_hosts = max(1, int(getattr(args, "max_concurrent_hosts", 1) or 1))
    limiter = HostConcurrencyLimiter(per_host=1)
    host_backoff = HostBackoff()
    provider_breaker = ProviderBreaker()

    runs: List[Dict[str, Any]] = []
    if len(boards) == 1 or max_hosts == 1:
        for b in boards:
            runs.append(_run_one_board(provider=b["provider"], url=b["url"], slug=b["slug"], args=args,
                                       roster=roster, host_backoff=host_backoff,
                                       provider_breaker=provider_breaker, limiter=limiter))
    else:
        with ThreadPoolExecutor(max_workers=max_hosts) as ex:
            futs = [ex.submit(_run_one_board, provider=b["provider"], url=b["url"], slug=b["slug"], args=args,
                              roster=roster, host_backoff=host_backoff,
                              provider_breaker=provider_breaker, limiter=limiter)
                    for b in boards]
            for fut in as_completed(futs):
                runs.append(fut.result())
        # keep deterministic order by provider/board
        runs.sort(key=lambda r: (str(r.get("provider")), str(r.get("board"))))

    out_records: List[Dict[str, Any]] = []
    provenance: Dict[str, Dict[str, str]] = {}
    http_status_by_provider: Dict[str, Dict[str, int]] = {}
    http_status_by_host: Dict[str, Dict[str, int]] = {}
    for r in runs:
        out_records.extend(r["records"])
        provenance.update(r["provenance"])
        tel = r.get("telemetry") or {}
        for prov, counts in (tel.get("http_status_by_provider") or {}).items():
            bucket = http_status_by_provider.setdefault(prov, {})
            for k, v in counts.items():
                bucket[str(k)] = bucket.get(str(k), 0) + int(v)
        for host, counts in (tel.get("http_status_by_host") or {}).items():
            bucket = http_status_by_host.setdefault(host, {})
            for k, v in counts.items():
                bucket[str(k)] = bucket.get(str(k), 0) + int(v)

    stats: Dict[str, Any] = {
        "provider": runs[0]["provider"] if len(runs) == 1 else [r["provider"] for r in runs],
        "strategy": runs[0]["strategy"] if len(runs) == 1 else [r["strategy"] for r in runs],
        "board": runs[0]["board"] if len(runs) == 1 else [r["board"] for r in runs],
        "limit": args.limit,
        "fetched": sum(r["fetched"] for r in runs),
        "emitted": len(out_records),
        "with_description": sum(1 for r in out_records if r.get("description")),
        "with_salary": sum(1 for r in out_records if r.get("salary_min") is not None or r.get("salary_max") is not None),
        "closed_marked": sum(1 for r in out_records if r.get("is_stale")),
        "clearance_stated": sum(1 for r in out_records if _has_stated_clearance(r)),
        "http_status_by_provider": http_status_by_provider,
        "http_status_by_host": http_status_by_host,
        "unmapped_keys_seen": _unmapped_keys_seen(out_records),
        "walk": runs[0]["walk"] if len(runs) == 1 else [r["walk"] for r in runs],
    }
    if skipped_by_policy:
        stats["skipped_by_policy"] = skipped_by_policy
    if len(runs) > 1:
        stats["boards"] = [{"provider": r["provider"], "board": r["board"], "fetched": r["fetched"]} for r in runs]
        stats["max_concurrent_hosts"] = max_hosts

    merge_provenance: Dict[str, Dict[str, str]] = {}
    if args.merge_with:
        old_path = Path(args.merge_with)
        old_records = _read_jsonl(old_path)
        sidecar = old_path.with_suffix(old_path.suffix + ".prov.json")
        old_prov_raw = json.loads(sidecar.read_text(encoding="utf-8")) if sidecar.exists() else {}
        # Accept both legacy flat map and wrapped sidecar format.
        if isinstance(old_prov_raw, dict) and isinstance(old_prov_raw.get("provenance"), dict):
            old_prov = old_prov_raw["provenance"]
        elif isinstance(old_prov_raw, dict):
            old_prov = old_prov_raw
        else:
            old_prov = {}
        merged, merge_stats = merge_snapshots(old_records, out_records, old_prov)
        merge_provenance = merge_stats.get("provenance", {}) if isinstance(merge_stats, dict) else {}
        stats["merge"] = {k: v for k, v in merge_stats.items() if k != "provenance"}
        out_records = merged
        stats["unmapped_keys_seen"] = _unmapped_keys_seen(out_records)
        # keep http status telemetry from this run (not from old snapshot)

    # Canonical export boundary: JS 45 keys/order/enrichment, null uuid.
    # Re-key merge provenance to JS global_ids before canonicalization rewrites them.
    if args.merge_with:
        remapped: Dict[str, Dict[str, str]] = {}
        for d in out_records:
            if not isinstance(d, dict):
                continue
            old_gid = d.get("global_id")
            js_gid = None
            try:
                from jobcrawl.hydration.adapters.canonical45 import js_global_id as _js_gid, _unpack_meta
                js_gid = _js_gid(ats_type=d.get("ats_type"), ats_id=d.get("ats_id"), url=d.get("url"))
                hmeta = _unpack_meta(d.get("raw"))
                internal_gid = hmeta.get("internal_global_id")
            except Exception:
                js_gid = old_gid
                internal_gid = None
            prov = (
                merge_provenance.get(old_gid)
                or (merge_provenance.get(js_gid) if js_gid else None)
                or (merge_provenance.get(internal_gid) if internal_gid else None)
                or {}
            )
            if js_gid:
                remapped[js_gid] = prov
        merge_provenance = remapped

    out_records = [canonicalize_45_dict(d) if isinstance(d, dict) else d for d in out_records]
    stats["emitted"] = len(out_records)

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("w", encoding="utf-8") as fh:
            for d in out_records:
                fh.write(json.dumps(d, ensure_ascii=False) + "\n")
        sidecar_path = out_path.with_suffix(out_path.suffix + ".prov.json")
        if args.merge_with:
            # Merge winner provenance from hydration_merger is authoritative.
            sidecar_payload = {
                "provenance": merge_provenance,
                "http_status_by_provider": http_status_by_provider,
                "http_status_by_host": http_status_by_host,
                "unmapped_keys_seen": stats.get("unmapped_keys_seen", {}),
            }
        else:
            sidecar_payload = {
                "provenance": provenance,
                "http_status_by_provider": http_status_by_provider,
                "http_status_by_host": http_status_by_host,
                "unmapped_keys_seen": stats.get("unmapped_keys_seen", {}),
            }
        sidecar_path.write_text(json.dumps(sidecar_payload, indent=2, ensure_ascii=False), encoding="utf-8")
        stats["out"] = str(out_path)
        stats["provenance_sidecar"] = str(sidecar_path)

    return stats


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv: Optional[List[str]] = None) -> int:
    p = argparse.ArgumentParser(
        description="Offline plan (default) or owner-authorized --live fetch -> 45-key JSONL.")
    p.add_argument("--provider", help="registered adapter name (e.g. workday, join_com, personio, company_pages, sap_hr_cloud)")
    p.add_argument("--url", help="careers URL (auto-routes when --provider is absent; board for workday/company_pages/sap)")
    p.add_argument("--slug", help="board slug/token (overrides --url as the fetch board)")
    p.add_argument("--limit", type=int, default=25, help="max jobs to fetch/emit")
    p.add_argument("--gap", type=float, default=2.0, help="per-host minimum gap seconds")
    p.add_argument("--timeout", type=float, default=30.0, help="per-request timeout seconds")
    p.add_argument("--no-details", action="store_true", help="skip best-effort detail passes")
    p.add_argument("--out", help="write 45-key JSONL here (+ .prov.json sidecar)")
    p.add_argument("--merge-with", help="previous JSONL snapshot to hydrate over (live_verified_ats precedence)")
    p.add_argument("--board-config", help="JSON/TSV board roster config (optional; enables multi-board runs)")
    p.add_argument("--company-name", help="canonical employer display name override for this run")
    p.add_argument("--max-concurrent-hosts", type=int, default=1,
                   help="max concurrent host workers for multi-board runs (default 1; single-board compat)")
    p.add_argument("--live", action="store_true",
                   help="REQUIRED for real fetches (owner-approved crawl policy; see POLICY_REMINDER)")
    args = p.parse_args(argv)

    if not args.live:
        plan = build_plan(args.provider, args.url, args.slug,
                          args.limit, args.gap, not args.no_details)
        if args.board_config:
            plan["board_config"] = args.board_config
        if args.company_name:
            plan["company_name"] = args.company_name
        if args.max_concurrent_hosts != 1:
            plan["max_concurrent_hosts"] = args.max_concurrent_hosts
        print(json.dumps(plan, indent=2))
        return 0

    try:
        stats = run_live(args)
    except (ValueError, SystemExit) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(stats, indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
