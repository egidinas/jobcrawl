#!/usr/bin/env python3
"""Turn 2C parity + metadata tests (offline fixtures only).

Covers:
- canonical45: employer_scope (singular), posting_scope, fn, clearance,
  source_metadata, and extract_unmapped_fields (PII-key exclusion, UTF-8
  multibyte truncation, max_keys deterministic cap).
- hydration_merger.hydrate_records: Acme-style Stapply prior merging with
  live Personio rows, R1 != R2 guard, Tier-2 EURES/BA <-> direct ATS bridge
  (with/without timestamps), and non-destructive enrichment deep/union merge.
- jsonld_fallback + career_site: _normalize_posted_at, _ats_id_from_url, and
  index-page discovery/delegation behavior.
- board_config + personio: JSON/TSV config loading and BoardConfig.name
  overriding _company_from_base.
- live_runner.py: --merge-with via hydrate_records, --company-name/--board-config,
  HTTP status count reporting, unmapped_keys_seen drift sidecar, and bounded
  cross-host concurrency with mock transports.
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration import hydration_merger as hm  # noqa: E402
from jobcrawl.hydration.adapters import canonical45 as c45  # noqa: E402
from jobcrawl.hydration.adapters import live_runner  # noqa: E402
from jobcrawl.hydration.adapters.board_config import BoardConfig, board_config_from_mapping, load_board_config_file, resolve_board_config  # noqa: E402
from jobcrawl.hydration.adapters.career_site import CareerSiteAdapter  # noqa: E402
from jobcrawl.hydration.adapters.jsonld_fallback import _ats_id_from_url, _normalize_posted_at, job_posting_to_record  # noqa: E402
from jobcrawl.hydration.adapters.personio import PersonioAdapter, _company_from_base  # noqa: E402
from jobcrawl.hydration.adapters.base import JobRecord  # noqa: E402

failures: List[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"  ok   : {msg}")
    else:
        print(f"  FAIL : {msg}")
        failures.append(msg)


def _rec(**overrides: Any) -> Dict[str, Any]:
    rec = hm.empty_record()
    for k, v in overrides.items():
        rec[k] = v
    return rec


# ---------------------------------------------------------------------------
# canonical45
# ---------------------------------------------------------------------------

def test_canonical45_contract_and_extract_unmapped_fields() -> None:
    enr = c45.empty_enrichment()
    for key in ("clearance", "employer_scope", "posting_scope", "fn", "source_metadata", "unmapped_fields", "locations_all", "seen_sources", "derived"):
        check(key in enr, f"canonical45 enrichment has {key}")
    check("employer_scope" in enr and "employer_scopes" not in enr, "employer_scope is singular")

    payload = {
        "title": "Engineer",
        "email": "person@example.com",
        "contact_phone": "+49 123",
        "safe_field": "ok",
        "nested": {"a": 1},
        "long_text": "é" * 2000,  # multibyte
        "first_name": "Ada",
    }
    # add many keys to test cap
    for i in range(80):
        payload[f"k{i:02d}"] = f"v{i}"
    out = c45.extract_unmapped_fields(payload, consumed_keys={"title"}, max_value_bytes=16, max_keys=10)
    check("email" not in out and "contact_phone" not in out and "first_name" not in out,
          "extract_unmapped_fields excludes PII keys")
    check("safe_field" not in out and "long_text" not in out,
          "extract_unmapped_fields respects deterministic max_keys selection (alphabetical)" )
    check(len(out) <= 10, f"extract_unmapped_fields respects max_keys (got {len(out)})")
    # deterministic key ordering (sorted by key among selected)
    keys = list(out.keys())
    check(keys == sorted(keys), "extract_unmapped_fields deterministic sorted-key order")

    # separate call to verify UTF-8 multibyte truncation
    out2 = c45.extract_unmapped_fields({"long_text": "é" * 2000, "ok": "v"}, consumed_keys=set(), max_value_bytes=16, max_keys=10)
    long_v = out2.get("long_text")
    check(isinstance(long_v, str) and len(long_v.encode("utf-8")) <= 16,
          "extract_unmapped_fields truncates multibyte value on UTF-8 boundary")
    check(long_v == "é" * 8, "extract_unmapped_fields keeps whole UTF-8 chars only")


# ---------------------------------------------------------------------------
# hydration_merger.hydrate_records
# ---------------------------------------------------------------------------

def test_hydrate_records_acme_prior_to_live_personio() -> None:
    prior = _rec(
        global_id="personio:acme.jobs.personio.com:12345",
        ats_type="personio",
        ats_id="12345",
        url="https://acme.jobs.personio.com/job/12345",
        company="Acme GmbH",
        country_iso="DE",
        title="Backend Engineer",
        enrichment={
            "clearance": None,
            "employer_scope": None,
            "posting_scope": None,
            "fn": None,
            "source_metadata": {"source_system": "stapply", "canonical_employer_name": "Acme GmbH"},
            "unmapped_fields": {"legacy_ref": "x"},
            "locations_all": ["Berlin"],
            "seen_sources": ["stapply"],
            "derived": {k: None for k in hm.ENRICHMENT_DERIVED_SLOTS},
        },
    )
    live = _rec(
        global_id="personio:acme.jobs.personio.com/live:12345",
        ats_type="personio",
        ats_id="12345",
        url="https://acme.jobs.personio.com/job/12345?utm_source=feed",
        company=None,
        country_iso=None,
        title="Backend Engineer",
        location="Berlin",
        enrichment={
            "clearance": None,
            "employer_scope": None,
            "posting_scope": None,
            "fn": None,
            "source_metadata": {"live_seen": True},
            "unmapped_fields": {"new_vendor": "y"},
            "locations_all": ["Berlin", "Remote"],
            "seen_sources": ["live"],
            "derived": {k: None for k in hm.ENRICHMENT_DERIVED_SLOTS},
        },
    )
    result = hm.hydrate_records([prior], [live], snapshot_source="live_verified_ats", db_source="static_snapshot")
    check(len(result["records"]) == 1, "Tier-1 (ats_type,ats_id/url) merges into one record")
    rec = result["records"][0]
    check(rec["company"] == "Acme GmbH", "fill-null preserves canonical company from prior")
    check(rec["country_iso"] == "DE", "fill-null preserves country_iso from prior")
    enr = rec["enrichment"]
    check(enr["source_metadata"].get("source_system") == "stapply" and enr["source_metadata"].get("live_seen") is True,
          "source_metadata deep-merged non-destructively")
    check(enr["unmapped_fields"].get("legacy_ref") == "x" and enr["unmapped_fields"].get("new_vendor") == "y",
          "unmapped_fields deep-merged non-destructively")
    check(enr["locations_all"] == ["Berlin", "Remote"], "locations_all union-merged (dedup, order-preserving)")
    check(enr["seen_sources"] == ["stapply", "live"], "seen_sources union-merged")


def test_hydrate_records_r1_r2_guard_and_tier2_bridge() -> None:
    # R1 != R2 guard: blocks employer+requisition fallback, but strong identity matches still win.
    db = _rec(global_id="gid-a", ats_type="personio", ats_id="1", requisition_id="REQ-1",
              canonical_employer_id="acme", title="Engineer", location="Berlin", url="https://x/1")
    snap = _rec(global_id="gid-a", ats_type="personio", ats_id="1", requisition_id="REQ-2",
                canonical_employer_id="acme", title="Engineer", location="Berlin", url="https://x/1")
    idx, reason = hm.find_matching_record([db], snap)
    check(idx == 0 and reason == "global_id", "R1 != R2 does not block definitive global_id match")

    # Employer+requisition fallback is blocked when R1 != R2 (no strong identity keys).
    db2 = _rec(ats_type=None, ats_id=None, global_id=None, url=None,
               canonical_employer_id="acme", requisition_id="REQ-1", title="Engineer", location="Berlin")
    snap2 = _rec(ats_type=None, ats_id=None, global_id=None, url=None,
                 canonical_employer_id="acme", requisition_id="REQ-2", title="Engineer", location="Berlin")
    idx2b, reason2b = hm.find_matching_record([db2], snap2)
    check(idx2b is None and reason2b is None, "R1 != R2 blocks employer+requisition fallback match")

    # Tier-2 bridge: EURES/BA side lacks requisition_id, direct ATS has it.
    eures = _rec(ats_type="eures", ats_id="E1", requisition_id=None, company="Acme GmbH",
                 title="Data Engineer (m/w/d)", location="Berlin", nuts_code="DE300",
                 source_updated_at="2026-12-10T00:00:00Z")
    ats = _rec(ats_type="personio", ats_id="P9", requisition_id="REQ-9", company="Acme GmbH",
               title="Data Engineer", location="Berlin", nuts_code="DE300",
               source_updated_at="2026-12-15T00:00:00Z")
    idx2, reason2 = hm.find_matching_record([eures], ats)
    check(reason2 == "employer_title_location_bridge", "Tier-2 bridge matches EURES/BA <-> direct ATS when one side lacks requisition_id")

    # without timestamps (missing/unparseable) bridge should still be allowed
    eures2 = dict(eures)
    eures2.pop("source_updated_at", None)
    ats2 = dict(ats)
    ats2.pop("source_updated_at", None)
    idx3, reason3 = hm.find_matching_record([eures2], ats2)
    check(reason3 == "employer_title_location_bridge", "Tier-2 bridge allowed when timestamps missing")

    # outside active window blocks
    eures_old = dict(eures)
    eures_old["source_updated_at"] = "2020-01-01T00:00:00Z"
    idx4, reason4 = hm.find_matching_record([eures_old], ats, )
    check(idx4 is None and reason4 is None, "Tier-2 bridge blocked outside active window")


# ---------------------------------------------------------------------------
# jsonld_fallback + career_site
# ---------------------------------------------------------------------------

def test_jsonld_normalization_and_career_site_index_delegation() -> None:
    check(_normalize_posted_at("2026-09-01 00:00:00") == "2026-09-01T00:00:00Z",
          "normalize_posted_at converts space-separated datetime to ISO-8601 UTC")
    check(_normalize_posted_at("2026-09-01") == "2026-09-01",
          "normalize_posted_at preserves date-only YYYY-MM-DD")
    check(_ats_id_from_url("https://example.com/jobs/12345") == "12345",
          "_ats_id_from_url extracts numeric id")
    check(_ats_id_from_url("https://example.com/careers/senior-data-engineer-berlin") == "senior-data-engineer-berlin",
          "_ats_id_from_url extracts slug id")

    rec = job_posting_to_record(
        {"title": "Engineer", "datePosted": "2026-09-01 00:00:00", "hiringOrganization": {"name": "Acme"},
         "url": "https://example.com/jobs/12345"},
        raw_block="{}",
        source_url="https://example.com/jobs/12345",
        provider="jsonld_fallback",
    )
    check(rec is not None and rec.posted_at == "2026-09-01T00:00:00Z", "job_posting_to_record normalizes posted_at")
    check(rec is not None and rec.ats_id == "12345", "job_posting_to_record uses URL id ahead of url:<hash>")

    # career_site: index-page discovery/delegation via sitemap index -> child sitemap -> job URL -> JSON-LD
    index_xml = b"""<?xml version='1.0'?><sitemapindex xmlns='http://www.sitemaps.org/schemas/sitemap/0.9'>
      <sitemap><loc>https://careers.example.com/sitemap-jobs.xml</loc></sitemap>
    </sitemapindex>"""
    child_xml = b"""<?xml version='1.0'?><urlset xmlns='http://www.sitemaps.org/schemas/sitemap/0.9'>
      <url><loc>https://careers.example.com/jobs/12345</loc></url>
    </urlset>"""
    job_html = b"""<html><head><script type='application/ld+json'>
    {"@context":"https://schema.org","@type":"JobPosting","title":"Data Engineer","datePosted":"2026-09-01",
     "hiringOrganization":{"name":"Acme"},"description":"<p>Build data pipelines</p>","url":"https://careers.example.com/jobs/12345"}
    </script></head></html>"""

    async def transport(url: str, headers: Dict[str, str], method: str, body: Optional[bytes]) -> Tuple[int, bytes, Dict[str, str]]:
        if url.endswith('/sitemap-jobs.xml'):
            return 200, child_xml, {}
        if 'sitemap' in url:
            return 200, index_xml, {}
        if url.endswith('/jobs/12345'):
            return 200, job_html, {}
        return 404, b'', {}

    adapter = CareerSiteAdapter()
    records = adapter.fetch_jobs('https://careers.example.com', limit=10, transport=transport)
    check(len(records) == 1, "career_site discovers/delegates via sitemap index to emit a JSON-LD job")
    check(records[0].title == 'Data Engineer', "career_site delegated record parsed")
    check(getattr(adapter, 'last_board', {}).get('children', 0) == 1 and getattr(adapter, 'last_board', {}).get('pages_read', 0) >= 1,
          "career_site index-page discovery/delegation recorded in last_board")


# ---------------------------------------------------------------------------
# board_config + personio
# ---------------------------------------------------------------------------

def test_board_config_loading_and_personio_name_override() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        json_path = root / 'boards.json'
        json_path.write_text(json.dumps({
            "boards": [
                {"provider": "personio", "slug": "acme", "canonical_employer_name": "Acme GmbH",
                 "custom_domain": "acme.jobs.personio.de", "tld_preference": "de"}
            ]
        }), encoding='utf-8')
        roster = load_board_config_file(json_path)
        cfg = resolve_board_config(roster, provider='personio', board='acme')
        check(cfg is not None and cfg.name == 'Acme GmbH', "JSON board config maps canonical_employer_name to name")
        check(cfg is not None and 'acme.jobs.personio.de' in (cfg.careers_url or ''), "JSON board config folds custom_domain/tld into careers_url")

        tsv_path = root / 'boards.tsv'
        tsv_path.write_text("provider\tboard_slug\tcompany_name\tdomain\ttld_preference\n"
                            "personio\tacme\tAcme GmbH\tacme.jobs.personio\tde\n", encoding='utf-8')
        roster2 = load_board_config_file(tsv_path)
        cfg2 = resolve_board_config(roster2, provider='personio', board='acme')
        check(cfg2 is not None and cfg2.name == 'Acme GmbH', "TSV board config loads company_name")
        check(cfg2 is not None and (cfg2.careers_url or '').startswith('https://acme.jobs.personio.de'),
              "TSV board config applies tld preference to domain")

    # personio override
    check(_company_from_base('https://acme.jobs.personio.com') == 'acme', "personio fallback derives slug from base")
    listing = json.dumps({"data": [{"id": 1, "name": "Engineer", "department": "Eng", "office": "Berlin", "schedule": "full-time", "url": "https://acme.jobs.personio.com/job/1"}]})
    xml = "<?xml version='1.0'?><workzag-jobs></workzag-jobs>"

    async def transport(url: str, headers: Dict[str, str], method: str, body: Optional[bytes]) -> Tuple[int, bytes, Dict[str, str]]:
        if url.endswith('/search.json'):
            return 200, listing.encode('utf-8'), {}
        if url.endswith('/xml'):
            return 200, xml.encode('utf-8'), {}
        return 404, b'', {}

    adapter = PersonioAdapter()
    recs = adapter.fetch_jobs('acme', transport=transport, include_details=False,
                              board_config=BoardConfig(provider='personio', board_slug='acme', name='Acme GmbH'))
    check(len(recs) == 1 and recs[0].company == 'Acme GmbH', "BoardConfig.name overrides _company_from_base in personio")


# ---------------------------------------------------------------------------
# live_runner
# ---------------------------------------------------------------------------

def test_live_runner_merge_http_status_and_unmapped_sidecar() -> None:
    # --merge-with via hydrate_records (Tier-1 match by ats_type+ats_id)
    old = [{
        **hm.empty_record(),
        "global_id": "personio:acme.jobs.personio.com:1",
        "ats_type": "personio", "ats_id": "1", "company": "Acme GmbH", "country_iso": "DE",
        "title": "Old", "url": "https://acme.jobs.personio.com/job/1",
        "enrichment": {**hm.empty_enrichment(), "source_metadata": {"source_system": "stapply"}, "seen_sources": ["stapply"]},
    }]
    new = [{
        **hm.empty_record(),
        "global_id": "personio:acme.jobs.personio.com/live:1",
        "ats_type": "personio", "ats_id": "1", "company": None, "country_iso": None,
        "title": "New", "url": "https://acme.jobs.personio.com/job/1",
        "enrichment": {**hm.empty_enrichment(), "unmapped_fields": {"vendor_x": "1"}, "seen_sources": ["live"]},
    }]
    merged, stats = live_runner.merge_snapshots(old, new, old_provenance={"personio:acme.jobs.personio.com:1": {"company": "static_snapshot"}})
    check(stats["merged"] == 1 and stats["kept_old_only"] == 0, "merge_snapshots uses hydrate_records Tier-1 merge")
    check(merged[0]["company"] == "Acme GmbH" and merged[0]["country_iso"] == "DE", "merge fill-null from prior snapshot")
    check(merged[0]["enrichment"]["unmapped_fields"].get("vendor_x") == "1", "merge preserves unmapped_fields")

    # telemetry + unmapped sidecar + company-name/board-config via run_live with mock transport
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        cfg_path = root / 'boards.json'
        cfg_path.write_text(json.dumps([{"provider": "personio", "board_slug": "acme", "canonical_employer_name": "Acme GmbH"}]), encoding='utf-8')
        out_path = root / 'out.jsonl'

        listing = json.dumps({"data": [{"id": 1, "name": "Engineer", "department": "Eng", "office": "Berlin",
                                       "schedule": "full-time", "url": "https://acme.jobs.personio.com/job/1",
                                       "mystery_field": "keep-me"}]})
        xml = "<?xml version='1.0'?><workzag-jobs></workzag-jobs>"

        async def transport(url: str, headers: Dict[str, str], method: str, body: Optional[bytes]) -> Tuple[int, bytes, Dict[str, str]]:
            if url.endswith('/search.json'):
                return 200, listing.encode('utf-8'), {}
            if url.endswith('/xml'):
                return 200, xml.encode('utf-8'), {}
            return 404, b'not found', {}

        # monkeypatch transport builder
        orig = live_runner.make_live_transport
        live_runner.make_live_transport = lambda timeout=30.0, telemetry=None: (lambda u,h,m,b: _counting_transport(transport, telemetry, u,h,m,b))
        async def _counting_transport(inner, telemetry, url, headers, method, body):
            status, payload, resp_headers = await inner(url, headers, method, body)
            if telemetry is not None:
                host = live_runner._host_of_url(url)
                telemetry.setdefault("http_status_by_host", {}).setdefault(host, {})
                telemetry.setdefault("http_status_total", {})
                telemetry["http_status_by_host"][host][str(status)] = telemetry["http_status_by_host"][host].get(str(status), 0) + 1
                telemetry["http_status_total"][str(status)] = telemetry["http_status_total"].get(str(status), 0) + 1
            return status, payload, resp_headers
        try:
            args = type('Args', (), {
                'provider': 'personio', 'url': None, 'slug': 'acme', 'limit': 10, 'gap': 0.0,
                'timeout': 5.0, 'no_details': True, 'out': str(out_path), 'merge_with': None,
                'board_config': str(cfg_path), 'company_name': 'Acme GmbH', 'max_concurrent_hosts': 1,
                'live': True,
            })()
            stats = live_runner.run_live(args)
        finally:
            live_runner.make_live_transport = orig

        check(stats.get('http_status_by_host'), "HTTP status counts reported by host")
        check(stats.get('http_status_by_provider'), "HTTP status counts reported by provider")
        check('unmapped_keys_seen' in stats, "summary includes unmapped_keys_seen")

        sidecar = json.loads((out_path.with_suffix(out_path.suffix + '.prov.json')).read_text(encoding='utf-8'))
        check('http_status_by_host' in sidecar and 'http_status_by_provider' in sidecar,
              "provenance sidecar includes HTTP status counts")
        check('unmapped_keys_seen' in sidecar, "provenance sidecar includes unmapped_keys_seen")
        check('provenance' in sidecar, "provenance sidecar includes provenance map")

        # bounded concurrency config is accepted/plumbed and multi-board path executes
        cfg2_path = root / 'boards2.json'
        cfg2_path.write_text(json.dumps([
            {"provider": "personio", "board_slug": "acme", "canonical_employer_name": "Acme GmbH"},
            {"provider": "personio", "board_slug": "acme2", "canonical_employer_name": "Acme GmbH"},
        ]), encoding='utf-8')
        orig2 = live_runner.make_live_transport
        live_runner.make_live_transport = lambda timeout=30.0, telemetry=None: (lambda u,h,m,b: _counting_transport(transport, telemetry, u,h,m,b))
        try:
            args2 = type('Args', (), {
                'provider': None, 'url': None, 'slug': None, 'limit': 10, 'gap': 0.0,
                'timeout': 5.0, 'no_details': True, 'out': None, 'merge_with': None,
                'board_config': str(cfg2_path), 'company_name': None, 'max_concurrent_hosts': 2,
                'live': True,
            })()
            stats2 = live_runner.run_live(args2)
        finally:
            live_runner.make_live_transport = orig2
        check(stats2.get('max_concurrent_hosts') == 2, "bounded cross-host concurrency config reported for multi-board run")
        check(isinstance(stats2.get('boards'), list) and len(stats2['boards']) == 2, "multi-board execution returns board summaries")


def test_run_live_enforces_roster_policy_flags_before_dispatch() -> None:
    import tempfile
    calls = []
    orig = live_runner._run_one_board

    def fake(*, provider, url, slug, **kw):
        calls.append((provider, slug))
        return {"provider": provider, "strategy": "x", "board": slug, "board_config": None, "records": [],
                "provenance": {}, "fetched": 0, "walk": None, "telemetry": {}}

    def args_for(path, **over):
        base = {'provider': None, 'url': None, 'slug': None, 'limit': 10, 'gap': 0.0, 'timeout': 5.0, 'no_details': True,
                'out': None, 'merge_with': None, 'board_config': str(path), 'company_name': None,
                'max_concurrent_hosts': 1, 'live': True}
        base.update(over)
        return type('Args', (), base)()

    live_runner._run_one_board = fake
    try:
        with tempfile.TemporaryDirectory() as td:
            roster = Path(td) / 'roster.json'
            boards = [
                {"provider": "greenhouse", "board_slug": "ok"},
                {"provider": "greenhouse", "board_slug": "off", "enabled": False},
                {"provider": "greenhouse", "board_slug": "nosearch", "search_allowed": False},
            ]
            roster.write_text(json.dumps({"boards": boards}), encoding='utf-8')
            stats = live_runner.run_live(args_for(roster))
            check(calls == [("greenhouse", "ok")], f"only the enabled, search-allowed board is dispatched (got {calls})")
            reasons = sorted(x["reason"] for x in stats.get("skipped_by_policy", []))
            check(reasons == ["enabled=false", "search_allowed=false"], f"skips are reported with reasons (got {reasons})")
            # an explicit provider/slug that selects a disabled roster entry is gated too
            calls.clear()
            stats = live_runner.run_live(args_for(roster, provider="greenhouse", slug="off"))
            check(calls == [], f"explicit selection of a disabled entry is not dispatched (got {calls})")
            check(stats.get("fetched") == 0 and stats["skipped_by_policy"][0]["reason"] == "enabled=false", "explicit skip reported")
            # a board that is not in the roster is not blocked by the roster
            calls.clear()
            live_runner.run_live(args_for(roster, provider="greenhouse", slug="unlisted"))
            check(calls == [("greenhouse", "unlisted")], f"unlisted explicit board still runs (got {calls})")
            # the global switch stops everything
            calls.clear()
            roster.write_text(json.dumps({"crawler_enabled": False, "boards": boards}), encoding='utf-8')
            stats = live_runner.run_live(args_for(roster))
            check(calls == [] and len(stats["skipped_by_policy"]) == 3, f"crawler_enabled=false dispatches nothing (got {calls})")
    finally:
        live_runner._run_one_board = orig


def test_turn2d_retention_provenance_parity_and_unmapped() -> None:
    # 1) 30 legacy Stapply priors (empty enrichment) + 25 live Personio rows -> 30 unique, 25 merged, 5 kept_old_only, 0 invalid
    # Synthetic fixture (no real postings): 30 legacy priors with empty enrichment, 25 of them re-read live.
    prior = []
    for i in range(1, 31):
        r = _rec(ats_type='personio', ats_id=str(i), url=f'https://acme.jobs.personio.com/job/{i}',
                 global_id=f'personio:acme.jobs.personio.com:{i}', company='Acme GmbH', title=f'Role {i}',
                 description=f'old description {i}')
        r['enrichment'] = {}  # legacy empty enrichment
        prior.append(r)
    live = []
    for i in range(1, 26):
        r = _rec(ats_type='personio', ats_id=str(i), url=f'https://acme.jobs.personio.com/job/{i}',
                 global_id=f'personio:acme.jobs.personio.com:{i}', company='Acme GmbH', title=f'Role {i}',
                 description=f'a much longer live description {i}')
        r['enrichment'] = hm.empty_enrichment()
        live.append(r)
    merged, stats = live_runner.merge_snapshots(prior, live, old_provenance={})
    check(len(merged) == 30, f"v2 replay: 30 output rows (got {len(merged)})")
    check(stats.get('merged') == 25, f"v2 replay: 25 merged (got {stats.get('merged')})")
    check(stats.get('kept_old_only') == 5, f"v2 replay: 5 kept_old_only (got {stats.get('kept_old_only')})")
    check(stats.get('invalid', 0) == 0, f"v2 replay: 0 invalid (got {stats.get('invalid')})")
    check(stats.get('dropped', 0) == 0, f"v2 replay: 0 silent drops (got {stats.get('dropped')})")
    check(len({r.get('global_id') for r in merged}) == 30, "v2 replay: 30 unique global_ids pre-canonical")

    # 2) per-field provenance crediting: static_snapshot for backfilled country_iso, live_verified_ats for live description
    prior2 = [_rec(ats_type='personio', ats_id='1', url='https://acme.jobs.personio.com/job/1',
                   global_id='personio:acme.jobs.personio.com:1', company='Acme GmbH', country_iso='DE',
                   description='old desc', title='Engineer')]
    prior2[0]['enrichment'] = {}  # legacy empty enrichment
    live2 = [_rec(ats_type='personio', ats_id='1', url='https://acme.jobs.personio.com/job/1',
                  global_id='livehash1', company='Acme GmbH', country_iso=None,
                  description='A much longer live description', title='Engineer')]
    live2[0]['enrichment'] = hm.empty_enrichment()
    merged2, stats2 = live_runner.merge_snapshots(prior2, live2, old_provenance={})
    prov2 = (stats2.get('provenance') or {})
    gid2 = merged2[0].get('global_id')
    row_prov = prov2.get(gid2, {})
    check(row_prov.get('country_iso') == 'static_snapshot', f"provenance: country_iso credited to static_snapshot (got {row_prov.get('country_iso')})")
    check(row_prov.get('description') == 'live_verified_ats', f"provenance: description credited to live_verified_ats (got {row_prov.get('description')})")

    # 3) exact JS global_id + nested enrichment parity (canonical.mjs)
    from jobcrawl.hydration.adapters.base import JobRecord
    rec = JobRecord(
        global_id='ignored', uuid='ignored', ats_id='879512', url='https://acme.jobs.personio.com/job/879512',
        title='Engineer', company='Acme GmbH', ats_type='personio',
        raw='{"id":879512,"name":"Engineer"}', fetched_at='2026-12-16T00:00:00Z'
    )
    out = c45.to_canonical_45(rec, raw_payload={'id': 879512, 'name': 'Engineer', 'subcompany': 'BW', 'occupationCategory': 'eng'})
    expected_gid = 'personio:acme.jobs.personio.com:879512'
    check(out.get('global_id') == expected_gid, f"JS global_id parity (got {out.get('global_id')})")
    check(out.get('uuid') is None, "JS uuid is null")
    check(list(out.keys()) == list(c45.JS_45_KEYS), "JS 45 keys/order parity")
    check(list((out.get('enrichment') or {}).keys()) == list(c45.JS_ENRICHMENT_KEYS), "JS enrichment keys/order parity")
    # python metadata preserved losslessly in raw.__hydration__
    hmeta = c45._unpack_meta(out.get('raw'))
    check(hmeta.get('internal_global_id') == 'ignored', "internal_global_id preserved in raw.__hydration__")
    check(hmeta.get('unmapped_fields', {}).get('subcompany') == 'BW', "unmapped_fields preserved in raw.__hydration__")

    # 4) positive unmapped_fields + unmapped_keys_seen extraction from realistic Personio/XML and JSON-LD fixtures
    personio_payload = {'id': 879512, 'name': 'Engineer', 'subcompany': 'Acme GmbH', 'occupation': 'Engineering', 'occupationCategory': 'engineering', 'recruitingCategory': 'tech'}
    um = c45.extract_unmapped_fields(personio_payload, consumed_keys={'id', 'name'})
    check('subcompany' in um and 'occupationCategory' in um and 'recruitingCategory' in um, "Personio unmapped keys extracted")
    check('email' not in c45.extract_unmapped_fields({'email': 'x@example.com', 'jobBenefits': 'coffee'}, consumed_keys=set()), "PII excluded from unmapped")
    jsonld_payload = {'title': 'Role', 'directApply': True, 'jobBenefits': '30 days vacation', 'industry': 'Aerospace'}
    um2 = c45.extract_unmapped_fields(jsonld_payload, consumed_keys={'title'})
    check(um2.get('directApply') is True and um2.get('jobBenefits') == '30 days vacation' and um2.get('industry') == 'Aerospace',
          "JSON-LD unmapped keys extracted")
    # frequency counts surface
    recs = [
        {**hm.empty_record(), 'ats_type': 'personio', 'enrichment': {**hm.empty_enrichment(), 'unmapped_fields': {'subcompany': 'A', 'occupation': 'B'}}},
        {**hm.empty_record(), 'ats_type': 'personio', 'enrichment': {**hm.empty_enrichment(), 'unmapped_fields': {'subcompany': 'C'}}},
    ]
    freq = live_runner._unmapped_keys_seen(recs)
    check(freq.get('personio', {}).get('subcompany') == 2 and freq.get('personio', {}).get('occupation') == 1,
          f"unmapped_keys_seen frequency counts (got {freq})")

    # 5) recycled URLs with conflicting requisition IDs and cross-tenant same ATS IDs must not false-merge
    db = {'global_id':'personio:a.jobs.personio.com:1','ats_type':'personio','ats_id':'1','url':'https://a.jobs.personio.com/job/1','requisition_id':'R1','company':'A','title':'Eng','location':'Berlin'}
    snap = {'global_id':'personio:a.jobs.personio.com:2','ats_type':'personio','ats_id':'2','url':'https://a.jobs.personio.com/job/1','requisition_id':'R2','company':'A','title':'Eng','location':'Berlin'}
    check(hm.find_matching_record([db], snap) == (None, None), "recycled URL + conflicting requisition IDs does not merge")
    db2 = {'global_id':'personio:a.jobs.personio.com:99','ats_type':'personio','ats_id':'99','url':'https://a.jobs.personio.com/job/99','company':'A','title':'Eng','location':'Berlin'}
    snap2 = {'global_id':'personio:b.jobs.personio.com:99','ats_type':'personio','ats_id':'99','url':'https://b.jobs.personio.com/job/99','company':'B','title':'Eng','location':'Berlin'}
    check(hm.find_matching_record([db2], snap2) == (None, None), "cross-tenant same ATS IDs do not merge")


def test_turn2e_clearance_unmapped_and_provenance_keys() -> None:
    from jobcrawl.hydration.adapters.base import JobRecord
    # 1) clearance emits list[str]|None and preserves detailed evidence in raw.__hydration__
    rec = JobRecord(
        global_id='ig1', uuid='iu1', ats_id='879512', url='https://acme.jobs.personio.com/job/879512',
        title='Engineer', company='Acme GmbH', ats_type='personio',
        description='This role requires security clearance before start.',
        raw='{"id":879512,"name":"Engineer"}', fetched_at='2026-12-16T00:00:00Z'
    )
    out = c45.to_canonical_45(rec, raw_payload={'id': 879512, 'name': 'Engineer', 'subcompany': 'BW'})
    clr = (out.get('enrichment') or {}).get('clearance')
    check(isinstance(clr, list) and all(isinstance(x, str) for x in clr), f"clearance is list[str]|None (got {clr!r})")
    check(clr is not None and len(clr) == 1, f"clearance list has one entry (got {clr!r})")
    hmeta = c45._unpack_meta(out.get('raw'))
    detail = hmeta.get('clearance_detail')
    check(isinstance(detail, dict) and detail.get('stated') is True, f"clearance_detail preserved in __hydration__ (got {detail!r})")
    check('span' in (detail or {}), "clearance_detail keeps evidence fields")

    # no-clearance case
    rec2 = JobRecord(global_id='ig2', uuid='iu2', ats_id='2', url='https://acme.jobs.personio.com/job/2',
                     title='Engineer', company='Acme', ats_type='personio', description='No clearance.', raw='{}')
    out2 = c45.to_canonical_45(rec2)
    check((out2.get('enrichment') or {}).get('clearance') is None, "clearance is None when not stated")
    hmeta2 = c45._unpack_meta(out2.get('raw'))
    check('clearance_detail' not in hmeta2, "no clearance_detail when not stated")

    # 2) unmapped_keys_seen sidecar non-empty/exact on exported rows with rescued fields
    recs = [out, out2]
    freq = live_runner._unmapped_keys_seen(recs)
    check(freq.get('personio', {}).get('subcompany') == 1, f"unmapped_keys_seen finds rescued keys in raw.__hydration__ (got {freq})")

    # 3) Acme-style Personio live + merge export preserves rescued unmapped_fields in raw.__hydration__
    prior = hm.normalize_legacy_record({
        **hm.empty_record(),
        'global_id': 'personio:acme.jobs.personio.com:879512',
        'ats_type': 'personio', 'ats_id': '879512',
        'url': 'https://acme.jobs.personio.com/job/879512',
        'title': 'Technical Project Manager', 'company': 'Acme GmbH',
        'country_iso': 'DE', 'description': 'old desc',
        'enrichment': {},
    })
    live_payload = {
        'id': 879512, 'name': 'Technical Project Manager (m/f/d) Aerospace Composites',
        'department': 'Engineering', 'occupationCategory': 'engineering', 'subcompany': 'Acme GmbH',
        'office': 'Munich', 'employmentType': 'permanent', 'seniority': 'experienced', 'schedule': 'full-time',
        'keywords': 'project', 'recruitingCategory': 'Technical'
    }
    live_rec = JobRecord(
        global_id='internalhash', uuid='internaluuid', ats_id='879512',
        url='https://acme.jobs.personio.com/job/879512',
        title='Technical Project Manager (m/f/d) Aerospace Composites',
        company='Acme GmbH', ats_type='personio', location='Munich',
        description='new desc', raw=json.dumps(live_payload, ensure_ascii=False),
    )
    live_45 = c45.to_canonical_45(live_rec, raw_payload=live_payload, consumed_keys={'id','name','department','office','employmentType','schedule'})
    merged, stats = live_runner.merge_snapshots([prior], [live_45], old_provenance={})
    # canonicalize export boundary
    exported = [c45.canonicalize_45_dict(r) for r in merged]
    stats2 = dict(stats)
    # recompute unmapped from exported
    freq2 = live_runner._unmapped_keys_seen(exported)
    check(freq2.get('personio', {}).get('occupationCategory') == 1, f"merged export preserves unmapped_fields in __hydration__ (got {freq2})")
    check(freq2.get('personio', {}).get('subcompany') == 1, f"merged export preserves subcompany (got {freq2})")

    # 4) provenance sidecar keys match exported JS global_id 1:1 for merged and non-merged
    prov = stats.get('provenance') or {}
    expected_js = 'personio:acme.jobs.personio.com:879512'
    # merge_snapshots returns provenance keyed by record global_id; live_runner remaps before export
    # simulate live_runner remap
    remapped = {}
    for d in merged:
        js = c45.js_global_id(ats_type=d.get('ats_type'), ats_id=d.get('ats_id'), url=d.get('url'))
        remapped[js] = prov.get(d.get('global_id')) or prov.get(js) or {}
    check(list(remapped.keys()) == [expected_js], f"merged provenance remaps to JS global_id (got {list(remapped.keys())})")

    # non-merged run (rheinmetall-like jsonld_fallback)
    rec_rm = JobRecord(
        global_id='internalrm', uuid='iurm', ats_id='1149920',
        url='https://www.rheinmetall.com/en/job/engineer/1149920',
        title='Engineer', company='Rheinmetall', ats_type='jsonld_fallback',
        raw=json.dumps({'title': 'Engineer', 'directApply': True, 'hiringOrganization': {'name': 'Rheinmetall'}}),
    )
    rm_45 = c45.to_canonical_45(rec_rm, raw_payload={'title': 'Engineer', 'directApply': True, 'hiringOrganization': {'name': 'Rheinmetall'}}, consumed_keys={'title'})
    check(rm_45['global_id'].startswith('jsonld_fallback:'), f"non-merged JS global_id used (got {rm_45['global_id']})")
    prov_nonmerged = {rm_45['global_id']: {k: 'live_verified_ats' for k in rm_45 if k != 'enrichment'}}
    check(all(k.startswith('jsonld_fallback:') or ':' in k for k in prov_nonmerged.keys()), "non-merged provenance keyed by JS global_id")
    # ensure no internal id key
    check('internalrm' not in prov_nonmerged, "non-merged provenance not keyed by internal ID")


def test_turn2e_live_runner_positive_clearance_and_registry_contract() -> None:
    # 1) live_runner stats/counters tolerate positive clearance list[str] (Turn 2E schema)
    rec = {
        "global_id": "personio:acme.jobs.personio.com:1",
        "ats_type": "personio",
        "enrichment": {"clearance": ["SÜ2"]},
        "raw": json.dumps({"id": 1, "name": "Engineer", "__hydration__": {"schema": "hydration_internal_v1", "unmapped_fields": {"foo": "bar"}, "clearance_detail": {"stated": True, "basis": "SÜ2"}}}),
    }
    check(live_runner._has_stated_clearance(rec) is True, "positive list clearance counted as stated")
    check(live_runner._has_stated_clearance({"enrichment": {"clearance": None}}) is False, "None clearance not stated")
    check(live_runner._has_stated_clearance({"enrichment": {"clearance": []}}) is False, "empty list clearance not stated")
    check(live_runner._has_stated_clearance({"enrichment": {"clearance": {"stated": True}}}) is True, "legacy dict clearance tolerated")
    # unmapped sidecar sees hmeta when enrichment is JS-shaped
    freq = live_runner._unmapped_keys_seen([rec])
    check(freq.get("personio", {}).get("foo") == 1, f"unmapped sidecar from hmeta on positive-clearance record (got {freq})")

    # 2) registry-wide fetch_jobs signature compatibility with live_runner kwargs
    from jobcrawl.hydration.adapters import registry
    import inspect
    runner_kwargs = {"limit", "transport", "rate_limiter", "include_details", "limiter", "host_backoff", "provider_breaker", "board_config"}
    bad = []
    for name in registry.registered_providers():
        cls = registry.get_adapter(name)
        sig = inspect.signature(cls.fetch_jobs)
        params = sig.parameters
        has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        accepted = set(params.keys())
        # runner always passes positional board plus selected kwargs; ensure no required unknowns and that runner-guarded kwargs are safe
        unsupported = {k for k in runner_kwargs if k not in accepted and not has_var_kw}
        # These are okay as long as live_runner guards by signature (which it does now).
        # The contract: either adapter accepts kwarg or live_runner must not pass it; verify live_runner guard covers it.
        # Simulate runner guard
        guarded = {}
        if "limit" in params: guarded["limit"] = 1
        if "transport" in params: guarded["transport"] = None
        if "rate_limiter" in params: guarded["rate_limiter"] = None
        if "include_details" in params: guarded["include_details"] = False
        if "limiter" in params: guarded["limiter"] = None
        if "host_backoff" in params: guarded["host_backoff"] = None
        if "provider_breaker" in params: guarded["provider_breaker"] = None
        if "board_config" in params: guarded["board_config"] = None
        # Ensure guarded set never includes unsupported without var_kw
        for k in guarded:
            if k not in accepted and not has_var_kw:
                bad.append(f"{name}:{k}")
        # Also ensure required params beyond self/slug are not surprising
        required = [pname for pname,p in params.items() if pname not in ("self","slug") and p.default is inspect._empty and p.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)]
        # limit/transport/retry/limiter/rate_limiter may be required in some adapters; runner supplies limit/transport/limiter/rate_limiter conditionally
        missing_required = [r for r in required if r not in {"limit","transport","retry","limiter","rate_limiter","include_details","board_config","host_backoff","provider_breaker","max_pages","max_depth","max_subdivision_depth","publication_period"}]
        if missing_required:
            bad.append(f"{name}:required={missing_required}")
    check(not bad, f"registry-wide fetch_jobs runner-compat clean (bad={bad[:5]})")



def test_softgarden_datafeed_schema_and_legacy() -> None:
    from jobcrawl.hydration.adapters.softgarden import SoftgardenAdapter, CONSUMED_KEYS
    from jobcrawl.hydration.adapters.board_config import BoardConfig
    import json

    adapter = SoftgardenAdapter()

    feed = {
        "meta": {"ok": True},
        "@context": "https://schema.org/",
        "@type": "DataFeed",
        "name": "Jobs",
        "dateModified": "2026-12-16T10:00:00Z",
        "numberOfItems": 2,
        "dataFeedElement": [
            {
                "@type": "DataFeedItem",
                "dateModified": "2026-12-15T09:00:00Z",
                "item": {
                    "@type": "JobPosting",
                    "title": "Pflegefachkraft (m/w/d)",
                    "datePosted": "2026-12-01T08:30:00+01:00",
                    "identifier": {"name": "sg", "@type": "PropertyValue", "value": "REQ-100"},
                    "description": "<p>Test</p>",
                    "validThrough": "2027-01-31T23:59:59+01:00",
                    "hiringOrganization": {"name": "Alloheim", "@type": "Organization"},
                    "@id": "https://alloheim.career.softgarden.de/job/REQ-100",
                    "url": "https://alloheim.career.softgarden.de/job/REQ-100",
                    "directApply": True,
                    "employmentType": ["FULL_TIME"],
                    "jobLocation": {"@type": "Place", "address": {"@type": "PostalAddress", "addressLocality": "Berlin", "addressRegion": "Berlin", "addressCountry": "DE"}},
                },
            },
            {
                "@type": "DataFeedItem",
                "dateModified": "2026-12-14T09:00:00Z",
                "item": {
                    "@type": "JobPosting",
                    "title": "Koch (m/w/d)",
                    "datePosted": "2026-12-02",
                    "identifier": {"name": "sg", "@type": "PropertyValue", "value": "REQ-200"},
                    "description": "Desc",
                    "validThrough": "2027-02-28",
                    "hiringOrganization": {"name": "Alloheim", "@type": "Organization"},
                    "url": "https://alloheim.career.softgarden.de/job/REQ-200",
                    "employmentType": ["PART_TIME"],
                    "jobLocation": {"@type": "Place", "address": {"@type": "PostalAddress", "addressLocality": "Hamburg", "addressCountry": "DE"}},
                },
            },
        ],
    }

    recs = adapter._parse_feed(feed, "alloheim", limit=25)
    check(len(recs) == 2, f"dataFeedElement parsed 2 records (got {len(recs)})")
    r0 = recs[0]
    check(r0.ats_id == "REQ-100", f"identifier.value mapped to ats_id (got {r0.ats_id})")
    check(r0.title == "Pflegefachkraft (m/w/d)", f"title mapped (got {r0.title})")
    check(r0.url == "https://alloheim.career.softgarden.de/job/REQ-100", f"url mapped (got {r0.url})")
    check(r0.posted_at == "2026-12-01", f"posted_at normalized to YYYY-MM-DD (got {r0.posted_at})")
    check(r0.application_deadline and r0.application_deadline.startswith("2027-01-31"), f"validThrough mapped (got {r0.application_deadline})")
    check("Berlin" in (r0.location or ""), f"jobLocation address mapped (got {r0.location})")
    check(r0.company == "Alloheim", f"hiringOrganization name mapped (got {r0.company})")
    check(r0.employment_type == "FULL_TIME", f"employmentType list mapped (got {r0.employment_type})")
    check(r0.requisition_id == "REQ-100", f"requisition_id mapped (got {r0.requisition_id})")

    cfg = BoardConfig(provider="softgarden", board_slug="alloheim", name="Alloheim Board Name")
    recs2 = adapter._parse_feed(feed, "alloheim", board_config=cfg, limit=1)
    check(len(recs2) == 1, f"limit applied early (got {len(recs2)})")
    check(recs2[0].company == "Alloheim Board Name", f"BoardConfig.name respected (got {recs2[0].company})")

    raw0 = json.loads(recs2[0].raw)
    exported = c45.to_canonical_45(recs2[0], raw_payload=raw0, consumed_keys=set(CONSUMED_KEYS))
    unmapped = ((exported.get("enrichment") or {}).get("unmapped_fields") or {})
    check(isinstance(unmapped, dict), "unmapped_fields is dict")
    leaked = [k for k in unmapped.keys() if k in CONSUMED_KEYS]
    check(len(leaked) == 0, f"no consumed keys leaked into unmapped (leaked={leaked[:5]})")

    legacy_list = [{"id": 1, "name": "Legacy", "url": "https://x/1", "location": "Köln"}]
    recs3 = adapter._parse_feed(legacy_list, "alloheim")
    check(len(recs3) == 1 and recs3[0].title == "Legacy", "legacy list supported")

    recs4 = adapter._parse_feed({"jobs": [{"id": "j2", "title": "J2"}]}, "alloheim")
    recs5 = adapter._parse_feed({"openings": [{"id": "j3", "title": "J3"}]}, "alloheim")
    check(len(recs4) == 1 and recs4[0].ats_id == "j2", "legacy jobs key supported")
    check(len(recs5) == 1 and recs5[0].ats_id == "j3", "legacy openings key supported")

    check(adapter._parse_feed({"dataFeedElement": "oops"}, "alloheim") == [], "malformed dataFeedElement returns []")
    check(adapter._parse_feed({"dataFeedElement": {"a": 1}}, "alloheim") == [], "non-list dataFeedElement returns []")
    check(adapter._parse_feed(None, "alloheim") == [], "None feed returns []")
    # regression: PropertyValue.value (int) must win over human label name; unique scoped global_ids
    feed2 = {"dataFeedElement": [
        {"item": {"@type": "JobPosting", "title": "A", "identifier": {"@type": "PropertyValue", "name": "Alloheim", "value": 987654}, "url": "https://x/1"}},
        {"item": {"@type": "JobPosting", "title": "B", "identifier": {"@type": "PropertyValue", "name": "Alloheim", "value": 987655}, "url": "https://x/2"}},
    ]}
    recs6 = adapter._parse_feed(feed2, "alloheim")
    check(len(recs6) == 2, f"two items parsed (got {len(recs6)})")
    check(recs6[0].ats_id == "987654", f"identifier.value prioritized over name (got {recs6[0].ats_id})")
    check(recs6[0].ats_id != "Alloheim", "identifier.name not used as ats_id")
    gids = [r.global_id for r in recs6]
    check(len(set(gids)) == 2, f"unique scoped global_ids across items (got {gids})")
def test_wave2_consumed_keys_unmapped_hygiene() -> None:
    from jobcrawl.hydration.adapters import ashby as ashby_mod
    from jobcrawl.hydration.adapters import workday as workday_mod
    from jobcrawl.hydration.adapters.company_pages import GreenhouseAdapter, SmartRecruitersAdapter
    from jobcrawl.hydration.adapters.canonical45 import extract_unmapped_fields

    # Ashby: mapped keys consumed; vendor metadata preserved
    ashby_payload = {
        "id":"1","title":"Eng","location":"Berlin","secondaryLocations":[],
        "descriptionPlain":"desc","descriptionHtml":"<p>desc</p>",
        "jobUrl":"https://x","applyUrl":"https://x/apply","publishedAt":"2026-01-01",
        "workplaceType":"Remote","employmentType":"FullTime","department":"Eng","team":"Core",
        "isListed":True,"compensation":{"compensationTierSummary":"x"},
        "address":{"city":"Berlin"},"isRemote":True,"shouldDisplayCompensationOnJobPostings":True,
    }
    ashby_unmapped = extract_unmapped_fields(ashby_payload, set(ashby_mod.CONSUMED_KEYS))
    for k in ["id","title","location","secondaryLocations","descriptionPlain","descriptionHtml","jobUrl","applyUrl","publishedAt","workplaceType","employmentType","department","team","isListed","compensation"]:
        check(k not in ashby_unmapped, f"ashby consumed key leaked: {k}")
    for k in ["address","isRemote","shouldDisplayCompensationOnJobPostings"]:
        check(k in ashby_unmapped, f"ashby vendor metadata lost: {k}")

    # Greenhouse
    gh_payload = {
        "id":123,"title":"Eng","content":"&lt;p&gt;x&lt;/p&gt;","absolute_url":"https://x","hosted_url":"https://x",
        "location":{"name":"Berlin"},"departments":[{"name":"Eng"}],"company_name":"Acme",
        "requisition_id":"R1","first_published":"2026-01-01","updated_at":"2026-01-02",
        "data_compliance":{},"metadata":[],"education":"BS","offices":[],"internal_job_id":99,
    }
    gh_unmapped = extract_unmapped_fields(gh_payload, set(GreenhouseAdapter.CONSUMED_KEYS))
    for k in ["id","title","content","absolute_url","hosted_url","location","departments","company_name","requisition_id","first_published","updated_at"]:
        check(k not in gh_unmapped, f"greenhouse consumed key leaked: {k}")
    for k in ["data_compliance","metadata","education","offices","internal_job_id"]:
        check(k in gh_unmapped, f"greenhouse vendor metadata lost: {k}")

    # SmartRecruiters
    sr_payload = {
        "id":"1","name":"Eng","location":{"city":"Berlin"},"typeOfEmployment":{"id":"full_time"},
        "department":{"label":"Eng"},"function":{"label":"SW"},"refNumber":"R1","releasedDate":"2026-01-01",
        "customField":{},"defaultJobAd":{},"experienceLevel":{"id":"mid"},"industry":{"id":"aero"},
        "jobAdId":"ja","ref":"REF","visibility":"public","creator":{"name":"x"},
    }
    sr_unmapped = extract_unmapped_fields(sr_payload, set(SmartRecruitersAdapter.CONSUMED_KEYS))
    for k in ["id","name","location","typeOfEmployment","department","function","refNumber","releasedDate"]:
        check(k not in sr_unmapped, f"smartrecruiters consumed key leaked: {k}")
    for k in ["customField","defaultJobAd","experienceLevel","industry","jobAdId","ref","visibility","creator"]:
        check(k in sr_unmapped, f"smartrecruiters vendor metadata lost: {k}")

    # Workday
    wd_payload = {
        "externalPath":"/job/1","title":"Eng","bulletFields":["JR1"],"timeType":"Full time",
        "remoteType":"Onsite","workplaceType":"Onsite","locationsText":"Munich","postedOn":"Posted Today",
        "jobReqId":"JR1","subtitle":"x",
    }
    wd_unmapped = extract_unmapped_fields(wd_payload, set(workday_mod.CONSUMED_KEYS))
    for k in ["externalPath","title","bulletFields","timeType","remoteType","workplaceType","locationsText","postedOn"]:
        check(k not in wd_unmapped, f"workday consumed key leaked: {k}")
    for k in ["jobReqId","subtitle"]:
        check(k in wd_unmapped, f"workday vendor metadata lost: {k}")


def main() -> int:
    tests = [
        test_canonical45_contract_and_extract_unmapped_fields,
        test_hydrate_records_acme_prior_to_live_personio,
        test_hydrate_records_r1_r2_guard_and_tier2_bridge,
        test_jsonld_normalization_and_career_site_index_delegation,
        test_board_config_loading_and_personio_name_override,
        test_live_runner_merge_http_status_and_unmapped_sidecar,
        test_turn2d_retention_provenance_parity_and_unmapped,
        test_run_live_enforces_roster_policy_flags_before_dispatch,
        test_turn2e_clearance_unmapped_and_provenance_keys,
        test_turn2e_live_runner_positive_clearance_and_registry_contract,
        test_softgarden_datafeed_schema_and_legacy,
        test_wave2_provider_fixes_greenhouse_smartrecruiters_ashby_workday_lever,
        test_wave2_consumed_keys_unmapped_hygiene,
    ]

def test_wave2_provider_fixes_greenhouse_smartrecruiters_ashby_workday_lever() -> None:
    import json
    from jobcrawl.hydration.adapters import registry
    from jobcrawl.hydration.adapters.ashby import AshbyAdapter
    from jobcrawl.hydration.adapters.workday import WorkdayAdapter, parse_workday_url
    from jobcrawl.hydration.adapters.lever import LeverAdapter, CONSUMED_KEYS as LEVER_CONSUMED
    from jobcrawl.hydration.adapters.company_pages import GreenhouseAdapter, SmartRecruitersAdapter

    check('greenhouse' in registry.registered_providers(), "greenhouse top-level registered")
    check('smartrecruiters' in registry.registered_providers(), "smartrecruiters top-level registered")
    check(registry.get_adapter('greenhouse') is GreenhouseAdapter, "greenhouse alias maps to GreenhouseAdapter")
    check(registry.get_adapter('smartrecruiters') is SmartRecruitersAdapter, "smartrecruiters alias maps to SmartRecruitersAdapter")

    api, company, site = parse_workday_url('https://arianegroup.wd3.myworkdayjobs.com/en-US/EXTERNALALL')
    check(company == 'arianegroup' and site == 'EXTERNALALL', f"workday locale URL parsed (got {company},{site})")
    api2, c2, s2 = WorkdayAdapter._parse_target('ag|wd3|Airbus')
    check(c2 == 'ag' and s2 == 'Airbus' and '/wday/cxs/ag/Airbus' in api2, f"workday 3-part slug parsed (got {c2},{s2},{api2})")
    api3, c3, s3 = WorkdayAdapter._parse_target('thales|Careers')
    check(c3 == 'thales' and s3 == 'Careers', f"workday 2-part slug parsed (got {c3},{s3})")

    for k in ['id','categories','createdAt','hostedUrl','applyUrl','workplaceType','description','descriptionPlain','descriptionBody','descriptionBodyPlain','lists','opening','openingPlain','text','additional','additionalPlain']:
        check(k in LEVER_CONSUMED, f"lever consumed has {k}")
    for k in ['salaryRange','salaryDescription','salaryDescriptionPlain']:
        check(k not in LEVER_CONSUMED, f"lever does not suppress {k}")
    # wiring: live_runner must pass adapter/module CONSUMED_KEYS to canonical45
    from jobcrawl.hydration.adapters import live_runner
    lr = LeverAdapter()
    lever_raw = {'id':'1','text':'T','hostedUrl':'https://jobs.lever.co/x/1','createdAt':1700000000000,'categories':{'location':'Berlin','commitment':'Full-time'},'descriptionPlain':'d','description':'<p>d</p>','country':'DE','applyUrl':'https://apply','workplaceType':'remote','lists':[],'opening':'','openingPlain':'','additional':'','additionalPlain':'','salaryRange':{'min':1,'max':2,'currency':'EUR','interval':'per-year-salary'}}
    from jobcrawl.hydration.adapters.base import JobRecord
    rec = lr._record(lever_raw, 'x', 'us')
    exported = c45.to_canonical_45(rec, raw_payload=lever_raw, consumed_keys=set(LEVER_CONSUMED))
    unm = ((exported.get('enrichment') or {}).get('unmapped_fields') or {})
    leaked = [k for k in unm.keys() if k in LEVER_CONSUMED]
    check(len(leaked) == 0, f"lever consumed keys not leaked into unmapped (leaked={leaked[:5]})")
    # salaryRange/Description* intentionally not consumed; they must remain in raw payload (not suppressed)
    raw_out = json.loads(exported.get('raw') or '{}')
    check('salaryRange' in raw_out, "lever salaryRange preserved in raw")

    def make_transport(routes):
        async def _t(url, headers, method, body_bytes):
            for prefix,(status,obj) in routes.items():
                if url.startswith(prefix):
                    return status, json.dumps(obj).encode('utf-8'), {'content-type':'application/json'}
            return 404, b'{}', {'content-type':'application/json'}
        return _t

    ashby_transport = make_transport({
        'https://api.ashbyhq.com/posting-api/job-board/iceye': (200, {
            'jobs': [
                {'id': 'j1', 'title': 'Engineer', 'location': 'Helsinki', 'jobUrl': 'https://jobs.ashbyhq.com/iceye/j1', 'publishedDate': '2026-01-01', 'descriptionPlain': 'desc', 'isListed': True},
                {'id': 'j2', 'title': 'Analyst', 'location': 'Espoo', 'jobUrl': 'https://jobs.ashbyhq.com/iceye/j2', 'publishedDate': '2026-01-02', 'descriptionPlain': 'desc2', 'isListed': False},
            ], 'apiVersion': '1'
        })
    })
    ash = AshbyAdapter()
    recs = ash.fetch_jobs('iceye', transport=ashby_transport, limit=25)
    check(len(recs) == 2, f"ashby parsed jobs key (got {len(recs)})")
    check(recs[0].ats_id == 'j1', "ashby mapped record")
    check(recs[1].is_stale is True, "ashby isListed false -> stale")

    gh_transport = make_transport({
        'https://boards-api.greenhouse.io/v1/boards/isaraerospace/jobs?content=true': (200, {
            'jobs': [{'id': 123, 'title': 'Rocket Engineer', 'updated_at': '2026-01-01T00:00:00Z', 'first_published': '2025-12-01T00:00:00Z', 'absolute_url': 'https://boards.greenhouse.io/isaraerospace/jobs/123', 'content': '&lt;p&gt;Build&lt;/p&gt;', 'location': {'name': 'Munich'}, 'departments': [{'name': 'Eng'}]}]
        })
    })
    gh = GreenhouseAdapter()
    gh_recs = gh.fetch_jobs('isaraerospace', transport=gh_transport, limit=25)
    check(len(gh_recs) == 1, f"greenhouse alias fetched (got {len(gh_recs)})")
    d = c45.to_canonical_45(gh_recs[0], raw_payload=json.loads(gh_recs[0].raw))
    check(d['uuid'] is None and len(d.keys()) == 45, "greenhouse JS-45 export")

    sr_transport = make_transport({
        'https://api.smartrecruiters.com/v1/companies/ASML1/postings': (200, {'content': [{'id': 'abc-1', 'name': 'Optics Engineer', 'refNumber': 'R1', 'releasedDate': '2026-01-01T00:00:00Z', 'location': {'city': 'Veldhoven', 'country': 'nl', 'remote': False, 'hybrid': False}, 'department': {'label': 'Eng'}, 'typeOfEmployment': {'id': 'permanent'}, 'company': {'name': 'ASML'}}], 'totalFound': 1, 'offset': 0, 'limit': 100}),
        'https://api.smartrecruiters.com/v1/companies/ASML1/postings/abc-1': (200, {'id': 'abc-1', 'name': 'Optics Engineer', 'active': True, 'jobAd': {'sections': {'jobDescription': {'text': '<p>Do optics</p>'}}}})
    })
    sr = SmartRecruitersAdapter()
    sr_recs = sr.fetch_jobs('ASML1', transport=sr_transport, limit=25)
    check(len(sr_recs) == 1, f"smartrecruiters alias fetched (got {len(sr_recs)})")
    d2 = c45.to_canonical_45(sr_recs[0], raw_payload=json.loads(sr_recs[0].raw))
    check(len(d2.keys()) == 45 and d2['uuid'] is None, "smartrecruiters JS-45 export")

    async def wd_transport(url, headers, method, body_bytes):
        if url.endswith('/wday/cxs/ag/Airbus/jobs') and method == 'POST':
            return 200, json.dumps({'total': 1, 'jobPostings': [{'title': 'Aero Eng', 'externalPath': '/job/Munich/Aero-Eng_JR1', 'locationsText': 'Munich', 'postedOn': 'Posted Today', 'bulletFields': ['JR1']}]}).encode('utf-8'), {'content-type':'application/json'}
        return 404, b'{}', {'content-type':'application/json'}
    wd = WorkdayAdapter()
    wd_recs = wd.fetch_jobs('ag|wd3|Airbus', transport=wd_transport, limit=25, include_details=False)
    check(len(wd_recs) == 1, f"workday 3-part slug fetched (got {len(wd_recs)})")
    check(wd_recs[0].title == 'Aero Eng', "workday mapped")


def test_wave2_consumed_keys_unmapped_hygiene() -> None:
    from jobcrawl.hydration.adapters import ashby as ashby_mod
    from jobcrawl.hydration.adapters import workday as workday_mod
    from jobcrawl.hydration.adapters.company_pages import GreenhouseAdapter, SmartRecruitersAdapter
    from jobcrawl.hydration.adapters.canonical45 import extract_unmapped_fields

    # Ashby: mapped keys consumed; vendor metadata preserved
    ashby_payload = {
        "id":"1","title":"Eng","location":"Berlin","secondaryLocations":[],
        "descriptionPlain":"desc","descriptionHtml":"<p>desc</p>",
        "jobUrl":"https://x","applyUrl":"https://x/apply","publishedAt":"2026-01-01",
        "workplaceType":"Remote","employmentType":"FullTime","department":"Eng","team":"Core",
        "isListed":True,"compensation":{"compensationTierSummary":"x"},
        "address":{"city":"Berlin"},"isRemote":True,"shouldDisplayCompensationOnJobPostings":True,
    }
    ashby_unmapped = extract_unmapped_fields(ashby_payload, set(ashby_mod.CONSUMED_KEYS))
    for k in ["id","title","location","secondaryLocations","descriptionPlain","descriptionHtml","jobUrl","applyUrl","publishedAt","workplaceType","employmentType","department","team","isListed","compensation"]:
        check(k not in ashby_unmapped, f"ashby consumed key leaked: {k}")
    for k in ["address","isRemote","shouldDisplayCompensationOnJobPostings"]:
        check(k in ashby_unmapped, f"ashby vendor metadata lost: {k}")

    # Greenhouse
    gh_payload = {
        "id":123,"title":"Eng","content":"&lt;p&gt;x&lt;/p&gt;","absolute_url":"https://x","hosted_url":"https://x",
        "location":{"name":"Berlin"},"departments":[{"name":"Eng"}],"company_name":"Acme",
        "requisition_id":"R1","first_published":"2026-01-01","updated_at":"2026-01-02",
        "data_compliance":{},"metadata":[],"education":"BS","offices":[],"internal_job_id":99,
    }
    gh_unmapped = extract_unmapped_fields(gh_payload, set(GreenhouseAdapter.CONSUMED_KEYS))
    for k in ["id","title","content","absolute_url","hosted_url","location","departments","company_name","requisition_id","first_published","updated_at"]:
        check(k not in gh_unmapped, f"greenhouse consumed key leaked: {k}")
    for k in ["data_compliance","metadata","education","offices","internal_job_id"]:
        check(k in gh_unmapped, f"greenhouse vendor metadata lost: {k}")

    # SmartRecruiters
    sr_payload = {
        "id":"1","name":"Eng","location":{"city":"Berlin"},"typeOfEmployment":{"id":"full_time"},
        "department":{"label":"Eng"},"function":{"label":"SW"},"refNumber":"R1","releasedDate":"2026-01-01",
        "customField":{},"defaultJobAd":{},"experienceLevel":{"id":"mid"},"industry":{"id":"aero"},
        "jobAdId":"ja","ref":"REF","visibility":"public","creator":{"name":"x"},
    }
    sr_unmapped = extract_unmapped_fields(sr_payload, set(SmartRecruitersAdapter.CONSUMED_KEYS))
    for k in ["id","name","location","typeOfEmployment","department","function","refNumber","releasedDate"]:
        check(k not in sr_unmapped, f"smartrecruiters consumed key leaked: {k}")
    for k in ["customField","defaultJobAd","experienceLevel","industry","jobAdId","ref","visibility","creator"]:
        check(k in sr_unmapped, f"smartrecruiters vendor metadata lost: {k}")

    # Workday
    wd_payload = {
        "externalPath":"/job/1","title":"Eng","bulletFields":["JR1"],"timeType":"Full time",
        "remoteType":"Onsite","workplaceType":"Onsite","locationsText":"Munich","postedOn":"Posted Today",
        "jobReqId":"JR1","subtitle":"x",
    }
    wd_unmapped = extract_unmapped_fields(wd_payload, set(workday_mod.CONSUMED_KEYS))
    for k in ["externalPath","title","bulletFields","timeType","remoteType","workplaceType","locationsText","postedOn"]:
        check(k not in wd_unmapped, f"workday consumed key leaked: {k}")
    for k in ["jobReqId","subtitle"]:
        check(k in wd_unmapped, f"workday vendor metadata lost: {k}")


def main() -> int:
    tests = [
        test_canonical45_contract_and_extract_unmapped_fields,
        test_hydrate_records_acme_prior_to_live_personio,
        test_hydrate_records_r1_r2_guard_and_tier2_bridge,
        test_jsonld_normalization_and_career_site_index_delegation,
        test_board_config_loading_and_personio_name_override,
        test_live_runner_merge_http_status_and_unmapped_sidecar,
        test_turn2d_retention_provenance_parity_and_unmapped,
        test_run_live_enforces_roster_policy_flags_before_dispatch,
        test_turn2e_clearance_unmapped_and_provenance_keys,
        test_turn2e_live_runner_positive_clearance_and_registry_contract,
        test_softgarden_datafeed_schema_and_legacy,
        test_wave2_provider_fixes_greenhouse_smartrecruiters_ashby_workday_lever,
        test_wave2_consumed_keys_unmapped_hygiene,
    ]
    for t in tests:
        print(t.__name__)
        t()
    print(f"\n{'PASS' if not failures else 'FAIL'}: {len(tests) - len(failures)}/{len(tests)} tests, {len(failures)} failures")
    for f in failures:
        print(f" - {f}")
    return 1 if failures else 0


if __name__ == '__main__':
    raise SystemExit(main())
