#!/usr/bin/env python3
"""Board config helpers.

Re-exports the roster/board config schema from `incremental_state` (single
source of truth; read-only dependency) and adds lightweight JSON/TSV loader
helpers for live-run board configuration (employer display name, custom
domains, TLD preferences).
"""

from __future__ import annotations

import csv
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from jobcrawl.hydration.incremental_state import (  # noqa: F401
    BoardConfig,
    RosterConfig,
    DEFAULT_CLOSURE_MISS_THRESHOLD,
    DEFAULT_FRESHNESS_CUTOFF_H,
    DEFAULT_SYNC_INTERVAL_MIN,
    MISSING_DATE_MODES,
    load_roster as load_roster_config,
    roster_from_dict,
)

__all__ = [
    "BoardConfig",
    "RosterConfig",
    "DEFAULT_CLOSURE_MISS_THRESHOLD",
    "DEFAULT_FRESHNESS_CUTOFF_H",
    "DEFAULT_SYNC_INTERVAL_MIN",
    "MISSING_DATE_MODES",
    "load_roster",
    "load_roster_config",
    "load_board_config_file",
    "board_config_from_mapping",
    "resolve_board_config",
]


def _as_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    s = str(value).strip().lower()
    if s in {"1", "true", "yes", "y", "on"}:
        return True
    if s in {"0", "false", "no", "n", "off", ""}:
        return False
    return default


def _as_int(value: Any, default: int) -> int:
    if value is None or value == "":
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _clean(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip()


def _first(mapping: Dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in mapping and mapping[key] not in (None, ""):
            return mapping[key]
    return None


def board_config_from_mapping(mapping: Dict[str, Any]) -> BoardConfig:
    """Build a BoardConfig from a loose mapping (JSON row / TSV row).

    Supports optional employer display name aliases (`canonical_employer_name`,
    `company_name`, `display_name`, `employer_name`) mapped to `BoardConfig.name`.
    Custom domains/TLD preferences are accepted as metadata (`custom_domain`,
    `domain`, `tld_preference`/`tld`) and folded into `careers_url` when no
    explicit careers URL is provided.
    """
    provider = _clean(_first(mapping, "provider", "ats_type", "ats")) or ""
    board_slug = _clean(_first(mapping, "board_slug", "slug", "board", "id")) or ""
    name = _clean(_first(mapping, "name", "canonical_employer_name", "company_name",
                         "display_name", "employer_name", "company")) or ""
    careers_url = _clean(_first(mapping, "careers_url", "url", "board_url")) or ""
    custom_domain = _clean(_first(mapping, "custom_domain", "domain", "host")) or ""
    tld_pref = _clean(_first(mapping, "tld_preference", "tld", "preferred_tld")) or ""

    # Fold domain/TLD metadata into careers_url only when URL is absent.
    if not careers_url and custom_domain:
        host = custom_domain
        if "://" not in host and tld_pref:
            pref = tld_pref.lstrip(".")
            if pref and not host.endswith("." + pref):
                # Append TLD when host does not already end with it (e.g. acme.jobs.personio + de).
                host = f"{host}.{pref}"
        careers_url = host if "://" in host else f"https://{host}"

    cfg = BoardConfig(
        provider=provider,
        board_slug=board_slug,
        enabled=_as_bool(_first(mapping, "enabled"), True),
        search_allowed=_as_bool(_first(mapping, "search_allowed"), True),
        max_concurrency=_as_int(_first(mapping, "max_concurrency"), 1),
        sync_interval_minutes=_as_int(_first(mapping, "sync_interval_minutes"), DEFAULT_SYNC_INTERVAL_MIN),
        freshness_cutoff_hours=_as_int(_first(mapping, "freshness_cutoff_hours"), DEFAULT_FRESHNESS_CUTOFF_H),
        missing_date_mode=_clean(_first(mapping, "missing_date_mode")) or "keep",
        closure_miss_threshold=_as_int(_first(mapping, "closure_miss_threshold"), DEFAULT_CLOSURE_MISS_THRESHOLD),
        name=name,
        careers_url=careers_url,
    )
    return cfg


def load_roster(path_or_obj: Any) -> RosterConfig:
    """Load roster config from JSON/YAML/dict/list (delegates to incremental_state)."""
    return load_roster_config(path_or_obj)


def _load_tsv(path: Path) -> List[Dict[str, Any]]:
    with path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        return [dict(row) for row in reader]


def load_board_config_file(path: str | Path) -> RosterConfig:
    """Load board config from JSON/TSV.

    JSON accepts either a roster object (`{"boards": [...]}`) or a plain list.
    TSV expects header columns (provider/board_slug/slug + optional name fields).
    """
    p = Path(path)
    suffix = p.suffix.lower()
    if suffix == ".tsv":
        rows = _load_tsv(p)
        return RosterConfig(boards=[board_config_from_mapping(r) for r in rows])
    if suffix == ".json":
        obj = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(obj, list):
            return RosterConfig(boards=[board_config_from_mapping(r) for r in obj if isinstance(r, dict)])
        if isinstance(obj, dict) and isinstance(obj.get("boards"), list):
            # Allow loose board rows (canonical_employer_name etc.) while preserving
            # roster-level fields where present.
            roster = dict(obj)
            roster["boards"] = [asdict(board_config_from_mapping(r)) if isinstance(r, dict) else r
                                for r in obj.get("boards", [])]
            return roster_from_dict(roster)
        if isinstance(obj, dict):
            return roster_from_dict(obj)
        raise ValueError(f"unsupported JSON roster shape in {p}")
    # Fallback: try JSON then TSV
    try:
        return load_board_config_file(p.with_suffix(p.suffix + ".json"))  # unlikely
    except Exception:
        pass
    obj = json.loads(p.read_text(encoding="utf-8"))
    if isinstance(obj, list):
        return RosterConfig(boards=[board_config_from_mapping(r) for r in obj if isinstance(r, dict)])
    return load_roster_config(obj)


def resolve_board_config(
    roster: Optional[RosterConfig],
    *,
    provider: str,
    board: str,
    company_name: Optional[str] = None,
) -> Optional[BoardConfig]:
    """Resolve a BoardConfig for a provider+board with optional name override."""
    cfg: Optional[BoardConfig] = None
    if roster is not None:
        # Try exact slug match first, then careers_url/board_url-like match.
        cfg = roster.get(provider, board)
        if cfg is None:
            for b in roster.boards:
                if b.provider != provider:
                    continue
                if b.board_slug == board or b.careers_url == board:
                    cfg = b
                    break
        if cfg is None:
            # Provider-only fallback when unique.
            matches = [b for b in roster.boards if b.provider == provider]
            if len(matches) == 1:
                cfg = matches[0]
    if company_name:
        if cfg is None:
            cfg = BoardConfig(provider=provider, board_slug=board, name=company_name)
        elif not cfg.name:
            # preserve other fields, add name
            data = asdict(cfg)
            data["name"] = company_name
            cfg = BoardConfig(**data)
    return cfg
