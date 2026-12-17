#!/usr/bin/env python3
"""
Smoke tests for the adapters package.

Verifies (with NO live network requests):
  * all modules import cleanly
  * registry routing: detect(url) -> correct provider
  * resolve(entry) -> correct adapter class
  * Teamtailor Content-Signal search=no blocklist enforcement
  * JobRecord schema: global_id vs requisition_id separation, byte-for-byte raw,
    explicit-only is_remote, direct-extraction slots
  * retry/backoff + circuit-breaker logic (pure, no network)

Run:  python3 test_adapters.py
"""

from __future__ import annotations

import sys
from pathlib import Path


from jobcrawl.hydration.adapters import (  # noqa: E402
    BoardAdapter,
    JobRecord,
    BoardEntry,
    detect,
    resolve,
    entry_for,
    registered_providers,
    get_adapter,
)
from jobcrawl.hydration.adapters import base, registry, probe_verify, typed_client, freshness  # noqa: E402
from jobcrawl.hydration.adapters import (  # noqa: E402
    personio, softgarden, teamtailor, join_com, eures, bundesagentur,
    company_pages, sap_hr_cloud, bamboohr, adp, icims, eures_fast_lane,
)

failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"  ok   : {msg}")
    else:
        print(f"  FAIL : {msg}")
        failures.append(msg)


# ---------------------------------------------------------------------------
# Imports + registry
# ---------------------------------------------------------------------------


def test_all_modules_import() -> None:
    for mod in (base, registry, probe_verify, typed_client, freshness,
                personio, softgarden, teamtailor, join_com, eures, bundesagentur,
                company_pages, sap_hr_cloud, bamboohr, adp, icims,
                eures_fast_lane):
        check(mod is not None, f"module {mod.__name__} imports")


def test_registry_has_providers() -> None:
    provs = registered_providers()
    for p in ("personio", "softgarden", "teamtailor", "join_com", "eures",
              "bundesagentur", "company_pages", "sap_hr_cloud",
              "bamboohr", "adp", "icims"):
        check(p in provs, f"{p} registered")


# ---------------------------------------------------------------------------
# detect(url) routing
# ---------------------------------------------------------------------------


def test_detect_routing() -> None:
    check(detect("https://acme.jobs.personio.de/") == "personio", "personio URL -> personio")
    check(detect("https://acme.career.softgarden.de/") == "softgarden", "softgarden URL -> softgarden")
    check(detect("https://acme.teamtailor.com/") == "teamtailor", "teamtailor URL -> teamtailor")
    check(detect("https://app.join.com/acme") == "join_com", "join.com URL -> join_com")
    check(detect("https://europa.eu/eures/portal/jobs") == "eures", "EURES URL -> eures")
    check(detect("https://jobsuche.bundesagentur.de/x") == "bundesagentur", "BA URL -> bundesagentur")
    # New providers from provider audits.
    check(detect("https://acme.bamboohr.com/careers") == "bamboohr", "bamboohr URL -> bamboohr")
    check(detect("https://workforcenow.adp.com/x?cid=C&ccId=CC") == "adp", "ADP URL -> adp")
    check(detect("https://acme.icims.com/jobs/search") == "icims", "icims URL -> icims")
    check(detect("https://job-boards.greenhouse.io/acme") == "company_pages", "greenhouse URL -> company_pages")
    check(detect("https://jobs.lever.co/acme") == "company_pages", "lever URL -> company_pages")
    check(detect("https://x.successfactors.com/sf4me") == "sap_hr_cloud", "successfactors URL -> sap_hr_cloud")
    check(detect("https://example.com/careers") is None, "unknown URL -> None")
    check(detect("") is None, "empty URL -> None")


def test_resolve_entry() -> None:
    e = entry_for("personio", "acme")
    cls = resolve(e)
    check(cls is personio.PersonioAdapter, "resolve(personio entry) -> PersonioAdapter")

    e2 = BoardEntry(provider="", url="https://acme.teamtailor.com/")
    cls2 = resolve(e2)
    check(cls2 is teamtailor.TeamtailorAdapter, "resolve(teamtailor URL) -> TeamtailorAdapter")

    e3 = BoardEntry(provider="nonexistent", slug="x")
    check(resolve(e3) is None, "resolve(unknown provider) -> None")


# ---------------------------------------------------------------------------
# Teamtailor blocklist enforcement
# ---------------------------------------------------------------------------


def test_teamtailor_blocklist() -> None:
    check(teamtailor.is_blocklisted("agiledayoy"), "agiledayoy blocklisted")
    check(teamtailor.is_blocklisted("nplan"), "nplan blocklisted")
    check(teamtailor.is_blocklisted("motorica"), "motorica blocklisted")
    check(teamtailor.is_blocklisted("aleidogroup"), "aleidogroup blocklisted")
    check(not teamtailor.is_blocklisted("eutalents"), "eutalents NOT blocklisted")
    check(not teamtailor.is_blocklisted(""), "empty slug not blocklisted")

    # fetch_jobs must raise BlocklistError for a blocklisted slug (never request).
    adapter = teamtailor.TeamtailorAdapter()
    try:
        adapter.fetch_jobs("agiledayoy")
        check(False, "fetch_jobs(blocklisted) raises BlocklistError")
    except teamtailor.BlocklistError:
        check(True, "fetch_jobs(blocklisted) raises BlocklistError")
    except Exception as exc:
        check(False, f"fetch_jobs(blocklisted) raised wrong error: {exc!r}")

    # Non-blocklisted slug does NOT raise BlocklistError (may raise network error).
    try:
        adapter.fetch_jobs("eutalents")
        check(True, "fetch_jobs(non-blocklisted) does not raise BlocklistError")
    except teamtailor.BlocklistError:
        check(False, "fetch_jobs(non-blocklisted) must NOT raise BlocklistError")
    except Exception:
        # Network/transport error is expected (no live network); that's fine.
        check(True, "fetch_jobs(non-blocklisted) does not raise BlocklistError")


# ---------------------------------------------------------------------------
# JobRecord schema
# ---------------------------------------------------------------------------


def test_jobrecord_schema() -> None:
    rec = JobRecord(global_id="g1", uuid="u1", ats_id="a1", requisition_id="req-123")
    check(rec.global_id == "g1", "global_id set")
    check(rec.requisition_id == "req-123", "requisition_id separate from global_id")
    check(rec.is_remote is None, "is_remote defaults to None (explicit-only)")
    check(rec.raw == "", "raw defaults to empty")

    # global_id != requisition_id (separation).
    rec2 = JobRecord(global_id="g1", uuid="u1", ats_id="a1", requisition_id="REQ-999")
    check(rec2.global_id != rec2.requisition_id, "global_id and requisition_id are distinct fields")


def test_make_global_id_deterministic() -> None:
    g1 = base.make_global_id("personio", "acme", "job-1")
    g2 = base.make_global_id("personio", "acme", "job-1")
    g3 = base.make_global_id("personio", "acme", "job-2")
    check(g1 == g2, "make_global_id deterministic for same inputs")
    check(g1 != g3, "make_global_id differs for different source_id")


def test_uuid_is_rfc4122_v5() -> None:
    """P0-4: the per-row uuid is a valid RFC 4122 UUIDv5 (deterministic,
    name-based) — not a raw hash hex, not a random v4."""
    import uuid as _uuid
    u1 = base.make_uuid("personio", "g1", "2026-12-16T00:00:00Z")
    u2 = base.make_uuid("personio", "g1", "2026-12-16T00:00:00Z")
    u3 = base.make_uuid("personio", "g2", "2026-12-16T00:00:00Z")
    check(u1 == u2, "P0-4: make_uuid deterministic for same inputs")
    check(u1 != u3, "P0-4: make_uuid differs for different global_id")
    parsed = _uuid.UUID(u1)  # raises ValueError if not a valid UUID string
    check(parsed.version == 5, f"P0-4: uuid is RFC 4122 version 5 (got v{parsed.version})")
    check(str(parsed) == u1, "P0-4: uuid round-trips through uuid.UUID canonical form")


def test_typed_roundtrip() -> None:
    """P0-4: to_dict -> from_dict round-trips with STABLE types; string
    values are coerced (lat/lon/salary float, experience int, is_remote bool)."""
    rec = base.JobRecord(global_id="g", uuid="u", ats_id="a", lat=52.5, lon=13.4,
                         experience=3, is_remote=True, salary_min=40000.0, title="X")
    # A correctly-typed record round-trips byte-for-byte.
    check(base.JobRecord.from_dict(rec.to_dict()).to_dict() == rec.to_dict(),
          "P0-4: typed record round-trips stably")
    # A string-typed dict (as loaded from JSON/Parquet) is coerced, idempotently.
    d_str = {"global_id": "g", "uuid": "u", "ats_id": "a", "lat": "52.5", "lon": "13.4",
             "experience": "3", "is_remote": "true", "salary_min": "40000", "title": "X"}
    once = base.JobRecord.from_dict(d_str)
    twice = base.JobRecord.from_dict(once.to_dict())
    check(once.to_dict() == twice.to_dict(), "P0-4: coercion is idempotent")
    check(once.lat == 52.5 and isinstance(once.lat, float), "P0-4: lat coerced to float")
    check(once.experience == 3 and isinstance(once.experience, int), "P0-4: experience coerced to int")
    check(once.is_remote is True, "P0-4: is_remote coerced to bool")
    check(once.salary_min == 40000.0 and isinstance(once.salary_min, float), "P0-4: salary_min coerced to float")
    # Un-coercible values become None (never crash).
    bad = base.JobRecord.from_dict({"global_id": "g", "uuid": "u", "ats_id": "a", "lat": "notfloat"})
    check(bad.lat is None, "P0-4: un-coercible lat -> None")


def test_validate_nested_types() -> None:
    """P0-4: validate_job_record flags nested/typed field drift (numeric
    and bool fields carrying wrong types)."""
    clean = base.JobRecord(global_id="g", uuid="u", ats_id="a", lat=52.5, experience=3, is_remote=None)
    check(base.validate_job_record(clean) == [], "P0-4: correctly-typed record validates clean")
    # Build a record with drifted types (construct, then poke wrong-typed values).
    rec = base.JobRecord(global_id="g", uuid="u", ats_id="a")
    rec.lat = "52.5"          # str instead of float
    rec.is_remote = "true"    # str instead of bool
    rec.experience = "3"      # str instead of int
    problems = base.validate_job_record(rec)
    check(any("lat is not numeric" in p for p in problems), "P0-4: str lat flagged")
    check(any("is_remote is not bool" in p for p in problems), "P0-4: str is_remote flagged")
    check(any("experience is not int" in p for p in problems), "P0-4: str experience flagged")


def test_explicit_only_is_remote() -> None:
    """is_remote must be None unless the source explicitly states it."""
    adapter = teamtailor.TeamtailorAdapter()
    # Payload with no remote field -> is_remote omitted (None).
    out = adapter.extract_direct_fields({"id": "1", "name": "X"})
    check("is_remote" not in out, "no remote field -> is_remote omitted")

    # Payload with explicit remote=true -> is_remote True.
    out2 = adapter.extract_direct_fields({"id": "1", "remote": True})
    check(out2.get("is_remote") is True, "explicit remote=true -> is_remote True")

    # Payload with remote=false -> is_remote False.
    out3 = adapter.extract_direct_fields({"id": "1", "remote": False})
    check(out3.get("is_remote") is False, "explicit remote=false -> is_remote False")


def test_direct_extraction_slots() -> None:
    """Each adapter's extract_direct_fields populates the Stapply-NULL slots."""
    adapters = {
        "personio": personio.PersonioAdapter(),
        "softgarden": softgarden.SoftgardenAdapter(),
        "teamtailor": teamtailor.TeamtailorAdapter(),
        "join_com": join_com.JoinComAdapter(),
        "eures": eures.EuresAdapter(),
        "bundesagentur": bundesagentur.BundesagenturAdapter(),
    }
    for name, ad in adapters.items():
        # A payload with all the direct-extraction fields populated.
        payload = {
            "id": "1", "reference": "REQ-1", "published_at": "2026-01-01",
            "updated_at": "2026-01-02", "application_deadline": "2026-02-01",
            "language": "de", "remote": True, "workplace_type": "hybrid",
        }
        out = ad.extract_direct_fields(payload)
        # Must not crash; returns a dict (possibly empty if provider doesn't map these).
        check(isinstance(out, dict), f"{name}.extract_direct_fields returns dict")


# ---------------------------------------------------------------------------
# Raw retention
# ---------------------------------------------------------------------------


def test_raw_retention() -> None:
    """build_record must store `raw` byte-for-byte."""
    adapter = teamtailor.TeamtailorAdapter()
    raw_payload = '{"id":"1","name":"Ünïcödé ✓","nested":{"a":[1,2,3]}}'
    rec = adapter.build_record(slug="acme", source_id="1", raw=raw_payload)
    check(rec.raw == raw_payload, "raw retained byte-for-byte (unicode intact)")


# ---------------------------------------------------------------------------
# Retry / backoff / circuit breaker (pure logic)
# ---------------------------------------------------------------------------


def test_retry_policy() -> None:
    rp = probe_verify.RetryPolicy(base_delay_s=1.0, max_delay_s=60.0, jitter=0.0)
    check(rp.delay_for(1) == 1.0, "attempt 1 delay = base")
    check(rp.delay_for(2) == 2.0, "attempt 2 delay = base*2")
    check(rp.delay_for(3) == 4.0, "attempt 3 delay = base*4")
    check(rp.delay_for(1, retry_after=10.0) == 10.0, "Retry-After honored")
    check(rp.delay_for(10) == 60.0, "delay capped at max")


def test_circuit_breaker() -> None:
    cb = probe_verify.CircuitBreaker(failure_threshold=3, reset_timeout_s=300.0)
    check(cb.state == "closed", "breaker starts closed")
    check(cb.allow(), "closed breaker allows")
    cb.record_failure()
    cb.record_failure()
    check(cb.state == "closed", "2 failures < threshold -> still closed")
    cb.record_failure()
    check(cb.state == "open", "3 failures -> open")
    check(not cb.allow(), "open breaker blocks")
    cb.record_success()
    check(cb.state == "closed", "success resets breaker")


def test_breaker_for_provider() -> None:
    # Carrier providers keyed per-host; shared-API keyed per-provider.
    b_host = probe_verify.breaker_for("successfactors", "jobs.lidl")
    b_prov = probe_verify.breaker_for("teamtailor", "acme.teamtailor.com")
    check(b_host is probe_verify.get_host_breaker("jobs.lidl"), "successfactors -> per-host breaker")
    check(b_prov is probe_verify.get_provider_breaker("teamtailor"), "teamtailor -> per-provider breaker")


# ---------------------------------------------------------------------------
# probe_and_verify dry-run (no network)
# ---------------------------------------------------------------------------


def test_probe_and_verify_no_network() -> None:
    """With no transport, probe_and_verify returns ok=False (safe dry-run default)."""
    import asyncio

    async def _go():
        return await probe_verify.probe_and_verify("personio", "acme", "Acme GmbH")

    result = asyncio.run(_go())
    check(result.ok is False, "probe_and_verify with no transport -> ok=False (dry-run default)")
    check(result.error is not None, "probe_and_verify records the error")


# ---------------------------------------------------------------------------
# Typed client skeleton
# ---------------------------------------------------------------------------


def test_typed_client_skeleton() -> None:
    client = typed_client.GenericJsonClient(items_key="items", next_key="next")
    check(client.items_key == "items", "GenericJsonClient items_key set")
    # parse_page with valid JSON.
    import json
    body = json.dumps({"items": [{"id": 1}, {"id": 2}], "total": 2}).encode()
    page = client.parse_page(200, body, {})
    check(len(page.items) == 2, "parse_page extracts items")
    check(page.total_items == 2, "parse_page extracts total")
    # parse_page with invalid JSON degrades gracefully.
    page2 = client.parse_page(200, b"not json", {})
    check(page2.items == [], "parse_page invalid JSON -> empty items")


# ---------------------------------------------------------------------------
# New-provider URL parsing (provider audits)
# ---------------------------------------------------------------------------


def test_new_provider_url_parsing() -> None:
    # BambooHR: single-label subdomain + /careers path.
    cfg = bamboohr.parse_bamboohr_url("https://acme.bamboohr.com/careers")
    check(cfg is not None and cfg["api_url"].endswith("/careers/list"), "bamboohr /careers -> /careers/list")
    check(bamboohr.parse_bamboohr_url("https://a.b.bamboohr.com/careers") is None, "bamboohr multi-label subdomain rejected")
    check(bamboohr.parse_bamboohr_url("https://www.bamboohr.com/careers") is None, "bamboohr www rejected")
    check(bamboohr.parse_bamboohr_url("https://acme.bamboohr.com/jobs") is None, "bamboohr non-careers path rejected")

    # ADP: requires host + cid + ccId.
    cfg = adp.parse_adp_url("https://workforcenow.adp.com/x?cid=C1&ccId=CC1")
    check(cfg is not None and "job-requisitions?cid=C1&ccId=CC1" in cfg["job_requisitions_url"], "adp cid/ccId -> job-requisitions URL")
    check(adp.parse_adp_url("https://workforcenow.adp.com/x?cid=C1") is None, "adp missing ccId rejected")
    check(adp.parse_adp_url("https://example.com/x?cid=C&ccId=CC") is None, "adp wrong host rejected")

    # iCIMS: tenant slug -> careers-{slug}.icims.com base (rewrite API).
    check(icims.IcimsAdapter._resolve_base("acme") == "https://careers-acme.icims.com",
          "icims slug -> careers base")
    check(icims.IcimsAdapter._resolve_base("https://careers-acme.icims.com/jobs") == "https://careers-acme.icims.com",
          "icims URL -> base host")
    check(icims.IcimsAdapter.detect("https://acme.icims.com/jobs/search"), "icims detect")



# ---------------------------------------------------------------------------
# Freshness / sync-window helpers (window, seen-tracking, blocklist)
# ---------------------------------------------------------------------------


def test_freshness_window() -> None:
    fw = freshness.FreshnessWindow(hours=24)
    # Dated posting older than the window -> stale (drop).
    check(fw.is_stale("2020-01-01T00:00:00Z") is True, "old dated posting is stale")
    # Missing-date handling: undated posting is KEPT (never dropped).
    check(fw.is_stale(None) is False, "undated posting kept (missing-date rule)")
    check(fw.is_stale("") is False, "empty date kept")
    # Recent dated posting -> kept.
    check(fw.is_stale("2099-01-01T00:00:00Z") is False, "future/recent posting kept")
    # Unparseable date -> treated as unknown, kept.
    check(fw.is_stale("not-a-date") is False, "unparseable date kept")
    # keep() is the inverse.
    check(fw.keep("2020-01-01T00:00:00Z") is False, "keep() inverse of is_stale()")


def test_seen_tracker_ats_filter_blocklist() -> None:
    # SeenTracker: first-seen / last-seen / dedup.
    st = freshness.SeenTracker()
    check(st.is_new("job-1"), "seen: new key is_new")
    rec = st.touch("job-1")
    check(rec.first_seen_epoch > 0 and rec.last_seen_epoch >= rec.first_seen_epoch, "seen: touch records epochs")
    check(not st.is_new("job-1"), "seen: key no longer new after touch")
    st.touch("job-1")
    check(len(st) == 1, "seen: single key tracked")

    # AtsFilter: backend sync ATS filtering (empty = allow all).
    check(freshness.AtsFilter([]).is_enabled("icims"), "ats filter: empty allows all")
    check(freshness.AtsFilter(["icims", "adp"]).is_enabled("icims"), "ats filter: enabled allowed")
    check(not freshness.AtsFilter(["icims"]).is_enabled("bamboohr"), "ats filter: non-enabled blocked")
    check(freshness.AtsFilter(["icims"]).filter_ats(["icims", "bamboohr", "adp"]) == ["icims"], "ats filter: filter_ats")

    # CompanyBlocklist: normalized-name matching.
    bl = freshness.CompanyBlocklist(["Acme GmbH"])
    check(bl.is_blocked("acme gmbh"), "blocklist: normalized hit")
    check(bl.is_blocked("Acme & Co. GmbH"), "blocklist: suffix-insensitive hit")
    check(not bl.is_blocked("Other Corp"), "blocklist: non-hit")
    check(freshness.normalize_company_name("Acme GmbH & Co. KG") == "acme", "normalize: strips legal suffixes")


def test_min_gap_rate_limiter() -> None:
    # Inject a no-op sleeper so the test is instant; verify gap accounting.
    slept: list[float] = []
    rl = probe_verify.MinGapRateLimiter(min_gap_s=60.0, sleeper=lambda s: slept.append(s))
    rl.wait()  # first call: no wait
    check(rl.total_wait_s == 0.0, "rate limiter: first call no wait")
    # Force the gap to have elapsed by rewinding the last timestamp.
    rl._last_ts -= 120.0
    rl.wait()
    check(rl.total_wait_s == 0.0, "rate limiter: no wait when gap elapsed")
    # Now simulate an immediate second call (gap not elapsed) -> sleeper invoked.
    rl2 = probe_verify.MinGapRateLimiter(min_gap_s=60.0, sleeper=lambda s: slept.append(s))
    rl2.wait()
    rl2._last_ts = rl2._last_ts  # no-op; force immediate
    import time as _t
    rl2._last_ts = _t.monotonic()  # just now -> next wait should sleep ~60s
    rl2.wait()
    check(len(slept) >= 1 and slept[-1] > 0, "rate limiter: sleeps when gap not elapsed")


# ---------------------------------------------------------------------------
# New-provider offline fetch (mock transport, no network)
# ---------------------------------------------------------------------------


def _mock_transport(payload: dict, status: int = 200):
    """Build an async mock transport returning `payload` as JSON."""
    import json as _json

    body = _json.dumps(payload).encode("utf-8")

    async def _transport(url, headers, method, body_bytes):
        return status, body, {}

    return _transport


def test_new_provider_fetch_offline() -> None:
    # BambooHR: /careers/list JSON -> JobRecords with raw + explicit is_remote.
    adapter = bamboohr.BambooHRAdapter()
    tp = _mock_transport({"result": [
        {"id": "1", "jobOpeningName": "Engineer", "url": "https://x/j/1", "location": {"name": "Berlin"}, "isRemote": True},
        {"id": "2", "jobOpeningName": "Tech", "url": "https://x/j/2"},
    ]})
    recs = adapter.fetch_jobs("acme", transport=tp, rate_limiter=probe_verify.MinGapRateLimiter(0, sleeper=lambda s: None))
    check(len(recs) == 2, f"bamboohr fetch returns 2 records (got {len(recs)})")
    check(recs[0].ats_type == "bamboohr", "bamboohr ats_type set")
    check(recs[0].is_remote is True, "bamboohr explicit is_remote=True")
    check(recs[1].is_remote is None, "bamboohr missing is_remote stays None (explicit-only)")
    check(recs[0].raw and "Engineer" in recs[0].raw, "bamboohr raw retained")
    check(recs[0].global_id != recs[0].requisition_id or recs[0].requisition_id == recs[0].ats_id, "bamboohr id fields separate")

    # ADP: job-requisitions JSON -> JobRecords.
    adapter2 = adp.AdpAdapter()
    tp2 = _mock_transport({"jobRequisitions": [
        {"id": "R1", "title": "Analyst", "requisitionId": "REQ-1", "location": "Munich"},
    ]})
    recs2 = adapter2.fetch_jobs("C1|CC1", transport=tp2, rate_limiter=probe_verify.MinGapRateLimiter(0, sleeper=lambda s: None))
    check(len(recs2) == 1, f"adp fetch returns 1 record (got {len(recs2)})")
    check(recs2[0].requisition_id == "REQ-1", "adp requisition_id from field")
    check(recs2[0].ats_id == "R1", "adp ats_id from id")

    # iCIMS (rewritten): an unrecognisable page is a TRAP, never a silent [].
    adapter3 = icims.IcimsAdapter()
    try:
        adapter3.fetch_jobs("acme", transport=_mock_transport({}), rate_limiter=probe_verify.MinGapRateLimiter(0, sleeper=lambda s: None))
        check(False, "icims unrecognisable page raises (trap doctrine)")
    except icims.IcmsTrapError:
        check(adapter3.last_board["trap"] == "unexpected_page", "icims unrecognisable page -> unexpected_page trap")


def test_company_pages_and_sap() -> None:
    # company_pages: resolve_ats routes seeded URLs.
    check(company_pages.resolve_ats("https://job-boards.greenhouse.io/acme") == "greenhouse", "company_pages greenhouse")
    check(company_pages.resolve_ats("https://jobs.lever.co/acme") == "lever", "company_pages lever")
    check(company_pages.resolve_ats("https://api.smartrecruiters.com/v1/companies/x/postings") == "smartrecruiters", "company_pages smartrecruiters")
    check(company_pages.resolve_ats("https://x.oraclecloud.com/hcmUI") == "oracle_hcm", "company_pages oracle_hcm")
    check(company_pages.resolve_ats("https://example.com") is None, "company_pages unknown -> None")

    # company_pages: explicit-only is_remote across field-name variants.
    check(company_pages._explicit_remote({"isRemote": True}) is True, "company_pages isRemote True")
    check(company_pages._explicit_remote({"remote": "yes"}) is True, "company_pages remote='yes'")
    check(company_pages._explicit_remote({}) is None, "company_pages missing -> None")

    # sap_hr_cloud: direct-extraction explicit-only + detect.
    sap = sap_hr_cloud.SapHrCloudAdapter()
    out = sap.extract_direct_fields({"isRemote": True, "workModel": "hybrid", "createdOn": "2026-01-01"})
    check(out.get("is_remote") is True, "sap explicit is_remote")
    check(out.get("workplace_type") == "hybrid", "sap workplace_type")
    check(sap.detect("https://x.successfactors.com/sf4me"), "sap detect successfactors")
    check(sap.detect("https://jobs.sap.com/careers"), "sap detect jobs.sap.com")


# ---------------------------------------------------------------------------
# EURES fast lane (bulk/delta + local employer matching), offline
# ---------------------------------------------------------------------------


def _eures_response(jvs: list, number_records: int = None):
    return {"numberRecords": number_records if number_records is not None else len(jvs),
            "jvs": jvs, "facets": {}}


def test_eures_fast_lane_offline() -> None:
    import json as _json

    # Two vacancies: one DE (dated), one undated.
    jv_de = {
        "id": "VAC-1", "title": "Entwickler", "description": "<p>x</p>",
        "creationDate": 1739403609768, "lastModificationDate": 1739403609768,
        "numberOfPosts": 1, "locationMap": {"DE": ["DE12B", "DE144"]},
        "euresFlag": True, "jobCategoriesCodes": [], "positionScheduleCodes": ["fulltime"],
        "positionOfferingCode": "directhire", "employer": "BWI GmbH",
        "availableLanguages": ["de(C1)"], "translationType": "mt", "translations": [],
    }
    jv_undated = {
        "id": "VAC-2", "title": "Tech", "description": "", "creationDate": None,
        "lastModificationDate": None, "numberOfPosts": 1, "locationMap": {"AT": ["AT130"]},
        "euresFlag": False, "jobCategoriesCodes": [], "positionScheduleCodes": [],
        "positionOfferingCode": None, "employer": "Unknown雇主", "availableLanguages": [],
        "translationType": None, "translations": [],
    }

    captured_bodies: list = []

    async def _transport(url, headers, method, body_bytes):
        captured_bodies.append(_json.loads(body_bytes.decode("utf-8")))
        return 200, _json.dumps(_eures_response([jv_de, jv_undated])).encode("utf-8"), {}

    matcher = eures_fast_lane.EmployerAliasMatcher({"bwi": ["BWI GmbH", "BWI"]})
    lane = eures_fast_lane.EuresFastLane(
        transport=_transport,
        rate_limiter=eures_fast_lane.EuresRateLimiter(crawl_delay_s=0, sleeper=lambda s: None),
        employer_matcher=matcher,
    )
    report = lane.run(regions=[["de", "at"]], publication_period="LAST_WEEK")

    # Bulk request used unfiltered keywords + NUTS locationCodes + delta window.
    check(len(captured_bodies) >= 1, "fast lane made a search request")
    body0 = captured_bodies[0]
    check(body0["keywords"] == [], "fast lane bulk uses unfiltered keywords []")
    check(body0["locationCodes"] == ["de", "at"], "fast lane passes NUTS locationCodes")
    check(body0["publicationPeriod"] == "LAST_WEEK", "fast lane passes publicationPeriod delta")
    check(body0["sortSearch"] == "MOST_RECENT", "fast lane sorts MOST_RECENT")

    # Records mapped: NUTS extracted, undated kept, employer matched locally.
    check(report.records_seen == 2, f"fast lane saw 2 records (got {report.records_seen})")
    check(report.records_new == 2, f"fast lane kept 2 new (got {report.records_new})")
    check(report.matched_employers == 1, f"fast lane matched 1 employer locally (got {report.matched_employers})")
    check(report.unmatched_employers == 1, f"fast lane 1 unmatched (got {report.unmatched_employers})")

    # Re-running with the same vacancy ids dedups (id + watermark).
    report2 = lane.run(regions=[["de", "at"]], publication_period="LAST_WEEK")
    check(report2.records_new == 0, f"fast lane dedups on re-run (got {report2.records_new} new)")
    check(report2.records_deduped >= 1, "fast lane counts deduped on re-run")


def test_eures_nuts_and_dates() -> None:
    # NUTS extraction from locationMap.
    check(eures.nuts_from_location_map({"DE": ["DE12B", "DE144"]}) == "DE12B|DE144", "eures NUTS joined")
    check(eures.nuts_from_location_map({}) is None, "eures empty locationMap -> None")
    check(eures.nuts_from_location_map(None) is None, "eures None locationMap -> None")
    # Epoch-ms -> ISO.
    check(eures.epoch_ms_to_iso(1739403609768) == "2025-02-12T23:40:09Z", "eures epoch ms -> ISO")
    check(eures.epoch_ms_to_iso(None) is None, "eures None epoch -> None")
    # JobVacancy parse: explicit-only is_remote (EURES schema has no remote flag).
    rec = eures.parse_jobvacancy({
        "id": "V1", "title": "T", "description": "d", "creationDate": 1739403609768,
        "lastModificationDate": 1739403609768, "numberOfPosts": 1,
        "locationMap": {"DE": ["DE12B"]}, "euresFlag": True, "jobCategoriesCodes": [],
        "positionScheduleCodes": ["fulltime"], "positionOfferingCode": "directhire",
        "employer": "Acme", "availableLanguages": ["de(C1)"], "translationType": None, "translations": [],
    }, raw='{"id":"V1"}')
    check(rec is not None and rec.nuts_code == "DE12B", "eures parse nuts_code")
    check(rec.is_remote is None, "eures parse is_remote stays None (explicit-only)")
    check(rec.employment_type == "FULL_TIME", "eures parse fulltime -> FULL_TIME")
    check(rec.raw == '{"id":"V1"}', "eures parse raw retained byte-for-byte")


# ---------------------------------------------------------------------------
# P0 #1 / P0 #2 regression tests: watermark freeze + partial-pagination + atomic
# per-employer snapshots (offline, injectable transport)
# ---------------------------------------------------------------------------


def _mk_jv(i: int, employer: str = "Acme", creation_ms: int = 1739403609768) -> dict:
    """Build a minimal EURES JobVacancy dict for fast-lane tests."""
    return {
        "id": f"VAC-{i}", "title": "Engineer", "description": "",
        "creationDate": creation_ms, "lastModificationDate": creation_ms,
        "numberOfPosts": 1, "locationMap": {"DE": ["DE12B"]}, "euresFlag": False,
        "jobCategoriesCodes": [], "positionScheduleCodes": [], "positionOfferingCode": None,
        "employer": employer, "availableLanguages": [], "translationType": None, "translations": [],
    }


def _full_page_transport(n_records: int, fail_on_page: int = None):
    """Transport returning a FULL page (_PAGE_SIZE records); optionally fails a page."""
    import json as _json

    async def _transport(url, headers, method, body_bytes):
        # Determine which page this is by counting prior calls is unreliable;
        # instead infer from the request body's page field.
        body = _json.loads(body_bytes.decode("utf-8")) if body_bytes else {}
        page = body.get("page", 1)
        if fail_on_page is not None and page == fail_on_page:
            return 500, b"", {}
        payload = _eures_response([_mk_jv(page * 1000 + k) for k in range(n_records)])
        return 200, _json.dumps(payload).encode("utf-8"), {}

    return _transport


def test_watermark_freeze_on_mid_sweep_failure() -> None:
    """P0 #1: a sweep that fails mid-walk must NOT advance the watermark."""
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    # Page 1 full (50), page 2 -> HTTP 500. Sweep fails after page 1.
    lane = efl.EuresFastLane(
        transport=_full_page_transport(efl._PAGE_SIZE, fail_on_page=2),
        rate_limiter=efl.EuresRateLimiter(crawl_delay_s=0, sleeper=lambda s: None),
    )
    wm_before = lane.watermark.get("de")
    report = lane.run(regions=[["de"]], publication_period=None)
    wm_after = lane.watermark.get("de")
    check(wm_after == wm_before, "P0#1: watermark NOT committed after mid-sweep failure")
    check(any("HTTP 500" in e for e in report.errors), "P0#1: the page failure is recorded in report.errors")
    check(report.records_seen == efl._PAGE_SIZE, "P0#1: page-1 records still processed (seen)")


def test_watermark_committed_only_on_clean_sweep() -> None:
    """P0 #1: a clean complete sweep DOES commit the watermark."""
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    lane = efl.EuresFastLane(
        transport=_full_page_transport(3),  # short page -> complete
        rate_limiter=efl.EuresRateLimiter(crawl_delay_s=0, sleeper=lambda s: None),
    )
    lane.run(regions=[["de"]], publication_period=None)
    check(lane.watermark.get("de") > 0, "P0#1: clean complete sweep commits the watermark")


def test_partial_pagination_walk_status() -> None:
    """P0 #2: complete / truncated / error walks are distinguished explicitly."""
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    # Complete: short page.
    lane_c = efl.EuresFastLane(transport=_full_page_transport(3),
                               rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    sw_c = lane_c._sweep_region(["de"], None, 10)
    check(sw_c.complete and not sw_c.truncated and not sw_c.incomplete and sw_c.ok,
          "P0#2: short page -> complete/ok/incomplete=False")

    # Truncated: max_pages hit with full last page.
    lane_t = efl.EuresFastLane(transport=_full_page_transport(efl._PAGE_SIZE),
                               rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    sw_t = lane_t._sweep_region(["de"], None, 2)
    check(sw_t.truncated and not sw_t.complete and sw_t.incomplete and not sw_t.ok,
          "P0#2: full max_pages walk -> truncated/incomplete=True/not ok")

    # Error: HTTP failure.
    lane_e = efl.EuresFastLane(transport=_full_page_transport(10, fail_on_page=1),
                               rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    sw_e = lane_e._sweep_region(["de"], None, 5)
    check(sw_e.error is not None and sw_e.incomplete and not sw_e.ok,
          "P0#2: HTTP error walk -> error set/incomplete=True/not ok")


def test_atomic_per_employer_snapshots() -> None:
    """P0 #2: per-employer snapshots written atomically with correct incomplete flag."""
    import gzip
    import json as _json
    import tempfile
    from pathlib import Path
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    with tempfile.TemporaryDirectory() as td:
        out = Path(td)
        matcher = efl.EmployerAliasMatcher({"bwi": ["BWI GmbH"]})

        async def _transport(url, headers, method, body_bytes):
            # One matched (BWI GmbH) + one unmatched (Solo) vacancy, short page.
            payload = _eures_response([_mk_jv(1, "BWI GmbH"), _mk_jv(2, "Solo Freelancer")])
            return 200, _json.dumps(payload).encode("utf-8"), {}

        lane = efl.EuresFastLane(
            transport=_transport,
            rate_limiter=efl.EuresRateLimiter(0, lambda s: None),
            employer_matcher=matcher,
            out_dir=out,
        )
        report = lane.run(regions=[["de"]], publication_period=None)
        check(not report.errors, "P0#2: no errors on clean snapshot run")

        gz_files = sorted(out.glob("*.json.gz"))
        check(len(gz_files) == 2, f"P0#2: 2 per-employer snapshots written (got {len(gz_files)})")
        check(not list(out.glob("*.tmp")), "P0#2: no leftover temp files (atomic publish)")

        # Read snapshots: one employer:bwi, one bulk:de:eures; incomplete=False.
        slugs, incompletes = set(), []
        for f in gz_files:
            with gzip.open(f, "rt", encoding="utf-8") as fh:
                payload = _json.load(fh)
            slugs.add(payload["slug"])
            incompletes.append(payload["incomplete"])
            # reader-compatible shape
            assert set(payload) >= {"name", "slug", "at", "n", "incomplete", "jobs"}
        check("employer:bwi" in slugs, "P0#2: matched employer snapshot present (employer:bwi)")
        check(any(s.startswith("bulk:de:") for s in slugs), "P0#2: unmatched discovery snapshot present")
        check(all(x is False for x in incompletes), "P0#2: clean sweep -> incomplete=False in snapshots")


def test_snapshot_incomplete_flag_on_truncated_sweep() -> None:
    """P0 #2: a truncated sweep's snapshots are marked incomplete=True (never False)."""
    import gzip
    import json as _json
    import tempfile
    from pathlib import Path
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    with tempfile.TemporaryDirectory() as td:
        out = Path(td)
        # max_pages=2, both pages full -> truncated walk.
        lane = efl.EuresFastLane(
            transport=_full_page_transport(efl._PAGE_SIZE),
            rate_limiter=efl.EuresRateLimiter(0, lambda s: None),
            out_dir=out,
            max_pages_per_region=2,
        )
        lane.run(regions=[["de"]], publication_period=None)
        gz_files = list(out.glob("*.json.gz"))
        check(gz_files, "P0#2: snapshots written even on truncated sweep")
        for f in gz_files:
            with gzip.open(f, "rt", encoding="utf-8") as fh:
                payload = _json.load(fh)
            check(payload["incomplete"] is True, "P0#2: truncated sweep snapshot incomplete=True")
        # Watermark must NOT have been committed on a truncated sweep.
        check(lane.watermark.get("de") == 0, "P0#2: truncated sweep does not commit watermark")


# ---------------------------------------------------------------------------
# P1 #3 regression tests: policy.mjs / resilience.mjs / hostbackoff.mjs parity
# ---------------------------------------------------------------------------


def test_classify_status_triage() -> None:
    cs = probe_verify.classify_status
    check(cs(403).cls == probe_verify.TRIAGE_WAF, "P1#3: 403 -> WAF")
    check(cs(429).cls == probe_verify.TRIAGE_WAF, "P1#3: 429 -> WAF")
    check(cs(503, {"Retry-After": "5"}).cls == probe_verify.TRIAGE_WAF, "P1#3: 503+Retry-After -> WAF")
    check(cs(503).cls == probe_verify.TRIAGE_HTTP_5XX, "P1#3: 503 no Retry-After -> HTTP_5XX")
    check(cs(404).cls == probe_verify.TRIAGE_MOVED, "P1#3: 404 -> MOVED")
    check(cs(410).cls == probe_verify.TRIAGE_MOVED, "P1#3: 410 -> MOVED")
    check(cs(301).cls == probe_verify.TRIAGE_MOVED, "P1#3: 301 -> MOVED")
    check(cs(500).cls == probe_verify.TRIAGE_HTTP_5XX, "P1#3: 500 -> HTTP_5XX")
    check(cs(418).cls == probe_verify.TRIAGE_HTTP_4XX, "P1#3: 418 -> HTTP_4XX")
    check(cs(200).cls == "", "P1#3: 200 -> no error class")


def test_classify_error_triage() -> None:
    import json as _json
    ce = probe_verify.classify_error
    check(ce(probe_verify.PolicyRefused("x")).cls == probe_verify.TRIAGE_POLICY, "P1#3: PolicyRefused -> POLICY")
    check(ce(probe_verify.CooldownExceeded("x")).cls == probe_verify.TRIAGE_POLICY, "P1#3: CooldownExceeded -> POLICY")
    check(ce(probe_verify.ConfigError("x")).cls == probe_verify.TRIAGE_CONFIG, "P1#3: ConfigError -> CONFIG")
    check(ce(ConnectionRefusedError("ECONNREFUSED")).cls == probe_verify.TRIAGE_TIMEOUT_TLS, "P1#3: ECONNREFUSED -> TIMEOUT_TLS")
    check(ce(_json.JSONDecodeError("x", "y", 0)).cls == probe_verify.TRIAGE_PARSE, "P1#3: JSONDecodeError -> PARSE")
    check(ce(RuntimeError("no transport configured")).cls == probe_verify.TRIAGE_OTHER, "P1#3: generic RuntimeError -> OTHER")


def test_host_backoff_escalation() -> None:
    t = {"now": 1000.0}
    hb = probe_verify.HostBackoff(now=lambda: t["now"])
    check(hb.refused("h", 30.0) == 30.0, "P1#3: first 429 hold = 30s (factor 1)")
    check(hb.refused("h", 30.0) == 30.0, "P1#3: burst refusal while held = 30s (no escalation)")
    t["now"] = 2000.0
    check(hb.refused("h", 30.0) == 60.0, "P1#3: after hold expires -> 60s (factor 2)")
    hb.served("h")
    t["now"] = 3000.0
    check(hb.refused("h", 30.0) == 30.0, "P1#3: served resets streak -> 30s")
    check(hb.refused("h2", 30.0, hint_sec=45.0) == 45.0, "P1#3: Retry-After hint wins over base")


def test_host_backoff_max_factor_cap() -> None:
    t = {"now": 0.0}
    hb = probe_verify.HostBackoff(now=lambda: t["now"])
    check(hb.refused("z", 30.0) == 30.0, "P1#3: factor 1 -> 30")
    t["now"] = 100.0
    check(hb.refused("z", 30.0) == 60.0, "P1#3: factor 2 -> 60")
    t["now"] = 200.0
    check(hb.refused("z", 30.0) == 120.0, "P1#3: factor 4 -> 120")
    t["now"] = 400.0
    check(hb.refused("z", 30.0) == 120.0, "P1#3: capped at MAX_FACTOR=4 -> 120")


def test_provider_breaker_trip_and_confirm() -> None:
    br = probe_verify.ProviderBreaker()
    br.new_cycle()
    t_waf = probe_verify.Triage(probe_verify.TRIAGE_WAF, "429")
    check(br.record("acme", "h", False, t_waf) is None, "P1#3: 1st failure no trip")
    check(br.record("acme", "h", False, t_waf) is None, "P1#3: 2nd failure no trip")
    key = br.record("acme", "h", False, t_waf)
    check(key == "acme", "P1#3: 3rd failure (n=3, 3/3>=50%) -> trip candidate")
    br.commit(key, still_failing=True)
    check(br.is_open("acme"), "P1#3: confirmed trip -> open")
    check(br.should_skip("acme", "h"), "P1#3: open breaker skips")
    br.new_cycle()  # level 1 -> open_until = 1+1 = 2; cycle 2 <= 2 -> still open
    check(br.should_skip("acme", "h"), "P1#3: cycle 2 still skipping (level-1 backoff = 1 cycle)")


def test_provider_breaker_confirm_transient_no_trip() -> None:
    br = probe_verify.ProviderBreaker()
    br.new_cycle()
    t_waf = probe_verify.Triage(probe_verify.TRIAGE_WAF, "429")
    br.record("acme", "h", False, t_waf)
    br.record("acme", "h", False, t_waf)
    key = br.record("acme", "h", False, t_waf)
    check(key == "acme", "P1#3: candidate returned")
    br.commit(key, still_failing=False)
    check(not br.is_open("acme"), "P1#3: confirm not-still-failing -> no trip (transient burst)")


def test_provider_breaker_config_policy_excluded() -> None:
    br = probe_verify.ProviderBreaker()
    br.new_cycle()
    t_policy = probe_verify.Triage(probe_verify.TRIAGE_POLICY)
    t_config = probe_verify.Triage(probe_verify.TRIAGE_CONFIG)
    results = [br.record("acme", "h", False, t) for t in [t_policy, t_config] * 5]
    check(all(r is None for r in results), "P1#3: POLICY/CONFIG failures never trip")
    check(not br.is_open("acme"), "P1#3: POLICY/CONFIG excluded -> breaker closed")


def test_provider_breaker_exempt() -> None:
    br = probe_verify.ProviderBreaker()
    br.new_cycle()
    t_waf = probe_verify.Triage(probe_verify.TRIAGE_WAF)
    results = [br.record(p, "h", False, t_waf) for p in ("eures", "usajobs") for _ in range(5)]
    check(all(r is None for r in results), "P1#3: EXEMPT (eures/usajobs) never trip")
    check(not br.should_skip("eures", "h"), "P1#3: eures EXEMPT -> never skipped")


def test_provider_breaker_per_host_keying() -> None:
    br = probe_verify.ProviderBreaker()
    check(br.key_of("successfactors", "jobs.lidl") == "successfactors@jobs.lidl", "P1#3: successfactors keyed per-host")
    check(br.key_of("personio", "acme") == "personio", "P1#3: personio keyed per-provider")


def test_fetch_moved_not_retried() -> None:
    import asyncio
    calls = {"n": 0}

    async def transport(url, headers, method, body):
        calls["n"] += 1
        return 404, b"", {}

    status, _, _ = asyncio.run(probe_verify.fetch_with_retry(
        "https://moved-test.example/x", provider="t-moved", transport=transport))
    check(status == 404, "P1#3: 404 returned")
    check(calls["n"] == 1, "P1#3: MOVED (404) not retried (1 call)")


def test_fetch_auth_wall_policy_not_retried() -> None:
    import asyncio
    calls = {"n": 0}

    async def transport(url, headers, method, body):
        calls["n"] += 1
        return 401, b"", {}

    try:
        asyncio.run(probe_verify.fetch_with_retry(
            "https://policy-test.example/x", provider="t-policy", transport=transport))
        check(False, "P1#3: 401 should raise PolicyRefused")
    except probe_verify.PolicyRefused:
        check(calls["n"] == 1, "P1#3: auth wall (401) raised PolicyRefused, not retried")


def test_fetch_cooldown_exceeded_429() -> None:
    import asyncio
    calls = {"n": 0}

    async def transport(url, headers, method, body):
        calls["n"] += 1
        return 429, b"", {}

    hb = probe_verify.HostBackoff()
    try:
        asyncio.run(probe_verify.fetch_with_retry(
            "https://cooldown-test.example/x", provider="t-cooldown", transport=transport, host_backoff=hb))
        check(False, "P1#3: 429 should raise CooldownExceeded")
    except probe_verify.CooldownExceeded:
        check(calls["n"] == 1, "P1#3: 429 hold 30s > 20s -> CooldownExceeded fail-at-once (1 call)")


def test_fetch_blocked_during_active_cooldown() -> None:
    """P1-3: dispatch is BLOCKED while a host is in an active cooldown
    (more than MAX_COOLDOWN_WAIT_S left) — CooldownExceeded is raised BEFORE the
    request is sent (the transport is never called)."""
    import asyncio
    calls = {"n": 0}

    async def transport(url, headers, method, body):
        calls["n"] += 1
        return 200, b"{}", {}

    t = {"now": 0.0}
    hb = probe_verify.HostBackoff(now=lambda: t["now"])
    # Put the host into a cooldown with > MAX_COOLDOWN_WAIT_S left.
    hb.refused("blocked-host.example", probe_verify.WAF_BASE_429_S)  # 30s hold from t=0
    t["now"] = 5.0  # 25s remaining > 20s (MAX_COOLDOWN_WAIT_S)
    try:
        asyncio.run(probe_verify.fetch_with_retry(
            "https://blocked-host.example/x", provider="t-blocked",
            transport=transport, host_backoff=hb))
        check(False, "P1-3: should raise CooldownExceeded during an active cooldown")
    except probe_verify.CooldownExceeded:
        check(calls["n"] == 0, "P1-3: CooldownExceeded raised before dispatch (transport not called)")


def test_async_probe_reaches_injected_transport() -> None:
    """P1-3: the async probe path reaches its injected transport cleanly
    (it does not fail beforehand at a nested asyncio.run)."""
    import asyncio
    # Reset shared breaker state so a prior test's failures cannot block this.
    probe_verify._PROVIDER_BREAKERS.clear()
    probe_verify._HOST_BREAKERS.clear()

    calls = {"n": 0}

    async def transport(url, headers, method, body):
        calls["n"] += 1
        # teamtailor /jobs.json shape: an empty JSON list -> empty board.
        return 200, b"[]", {}

    async def _go():
        return await probe_verify.probe_and_verify("teamtailor", "acme", "Acme GmbH",
                                                   transport=transport)

    result = asyncio.run(_go())
    check(calls["n"] >= 1, "P1-3: async probe reached the injected transport (>=1 call)")
    check(result.error is None or "empty board" in (result.error or ""),
          "P1-3: probe completed cleanly (empty board, no nested-loop failure)")


# ---------------------------------------------------------------------------
# EURES 2,000-job pagination cap (review + adversarial re-review):
# capped / unprovable -> UNRESOLVED -> serial per-employer fallback. NEVER
# narrow a date window (it cannot prove completeness and silently drops rows).
# ---------------------------------------------------------------------------


def _cap_jv(jv_id, cc, base_ms=1739403609768):
    return {"id": jv_id, "title": "T", "description": "", "creationDate": base_ms,
            "lastModificationDate": base_ms, "numberOfPosts": 1,
            "locationMap": {cc.upper(): [cc.upper() + "12B"]}, "euresFlag": False,
            "jobCategoriesCodes": [], "positionScheduleCodes": [], "positionOfferingCode": None,
            "employer": "Acme", "availableLanguages": [], "translationType": None, "translations": []}


def test_eures_cap_routes_to_serial_fallback() -> None:
    """A capped bulk partition (numberRecords > 2000) is flagged UNRESOLVED and
    routed to serial per-employer fallback — the watermark is withheld and the
    date window is never narrowed."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    async def transport(url, headers, method, body_bytes):
        # Every bulk query for this region reports 5,000 vacancies (capped).
        return 200, _json.dumps({"numberRecords": 5000, "jvs": [_cap_jv("V1", "de")], "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    report = lane.run(regions=[["de", "at", "ch"]], publication_period="LAST_WEEK")
    check("de,at,ch" in report.capped_partitions, "cap: capped partition flagged unresolved")
    check("de,at,ch" in report.serial_fallback_regions, "cap: capped partition routed to serial per-employer fallback")
    check(lane.watermark.get("de,at,ch") == 0, "cap: watermark NOT advanced for a capped partition")


def test_parent_3000_not_resolved_by_date_window() -> None:
    """The most consequential reproduction: a parent query reporting 3,000
    vacancies must NOT be resolved by narrowing the date window (which collapsed
    it to 1 recent row and advanced the watermark). It must be flagged
    unresolved, routed to serial fallback, and withhold the watermark."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    periods_seen = []

    async def transport(url, headers, method, body_bytes):
        body = _json.loads(body_bytes.decode("utf-8"))
        periods_seen.append(body.get("publicationPeriod"))
        # Parent reports 3,000 vacancies (> 2,000 cap); returns 1 recent row.
        return 200, _json.dumps({"numberRecords": 3000, "jvs": [_cap_jv("V-recent", "de")], "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    report = lane.run(regions=[["de"]], publication_period="LAST_WEEK")
    # Must NOT have narrowed the date window (no LAST_DAY / LAST_THREE_DAYS request).
    check(all(p == "LAST_WEEK" for p in periods_seen),
          "3000-cap: date window was NOT narrowed (no narrowed-period request)")
    check("de" in report.capped_partitions, "3000-cap: flagged unresolved")
    check("de" in report.serial_fallback_regions, "3000-cap: routed to serial per-employer fallback")
    check(lane.watermark.get("de") == 0, "3000-cap: watermark NOT advanced")


def test_eures_cap_single_country_flagged_not_truncated() -> None:
    """A capped single-country partition is flagged unresolved (the date-window
    ladder is gone) and withholds the watermark."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    async def transport(url, headers, method, body_bytes):
        # Single country "de" ALWAYS capped (> 2000).
        return 200, _json.dumps({"numberRecords": 9999, "jvs": [_cap_jv("V1", "de")], "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    report = lane.run(regions=[["de"]], publication_period="LAST_DAY")
    check("de" in report.capped_partitions, "cap: single-country capped partition flagged (not silent truncation)")
    check("de" in report.serial_fallback_regions, "cap: single-country capped partition routed to serial fallback")
    check(lane.watermark.get("de") == 0, "cap: single-country capped -> watermark NOT committed")


# ---------------------------------------------------------------------------
# P0-2: premature short-page rejection + repeated-page detection
# ---------------------------------------------------------------------------


def test_premature_short_page_rejected() -> None:
    """P0-2: a response with 1 of 80 expected vacancies is rejected as incomplete
    (count-mismatch) and the watermark is withheld."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    async def transport(url, headers, method, body_bytes):
        # numberRecords=80 but only 1 vacancy returned (premature short page).
        return 200, _json.dumps({"numberRecords": 80, "jvs": [_cap_jv("V-only", "de")], "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None))
    sweep = lane._sweep_region(["de"], None, 5)
    check(sweep.count_mismatch, "P0-2: 1 of 80 -> count_mismatch detected")
    check(not sweep.complete, "P0-2: premature short page is not complete")
    check(sweep.unique_ids_seen == 1, "P0-2: unique_ids_seen=1")
    report = lane.run(regions=[["de"]], publication_period=None)
    check(lane.watermark.get("de") == 0, "P0-2: premature short page -> watermark withheld")
    check("de" in report.serial_fallback_regions, "P0-2: incomplete walk routed to serial fallback")


def test_repeated_pages_detected_incomplete() -> None:
    """P0-2: two repeated 50-row pages (2 x 50 non-distinct rows) against 100
    expected unique vacancies are detected as incomplete pagination; the
    watermark is withheld."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    same_page = [_cap_jv(f"V-{k}", "de") for k in range(50)]  # same 50 ids every page

    async def transport(url, headers, method, body_bytes):
        body = _json.loads(body_bytes.decode("utf-8"))
        page = body.get("page", 1)
        jvs = same_page if page <= 2 else []  # pages 1-2: same 50; page 3+: empty
        return 200, _json.dumps({"numberRecords": 100, "jvs": jvs, "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None),
                             max_pages_per_region=5)
    sweep = lane._sweep_region(["de"], None, 5)
    check(sweep.count_mismatch, "P0-2: repeated 50-row pages vs 100 unique -> count_mismatch")
    check(sweep.unique_ids_seen == 50, f"P0-2: only 50 unique ids seen (got {sweep.unique_ids_seen})")
    check(not sweep.complete, "P0-2: repeated-page walk not complete")
    report = lane.run(regions=[["de"]], publication_period=None)
    check(lane.watermark.get("de") == 0, "P0-2: repeated-page walk -> watermark withheld")


# ---------------------------------------------------------------------------
# P0-1: watermark preserves timestamp ties + handles edited vacancies
# ---------------------------------------------------------------------------


def test_watermark_preserves_timestamp_ties_and_edits() -> None:
    """P0-1: timestamp ties (== frozen watermark) are PRESERVED (not dropped),
    and an edited vacancy (old creation, recent modification) is re-fetched.
    Only strictly-older vacancies are deduped."""
    import json as _json
    from jobcrawl.hydration.adapters import eures_fast_lane as efl

    T = 1739403609768
    wm = efl.DeltaWatermark()
    wm.update("de", T)  # pre-seed the frozen watermark to T

    def jv(jid, creation, modified=None):
        return {"id": jid, "title": "T", "description": "", "creationDate": creation,
                "lastModificationDate": modified if modified is not None else creation,
                "numberOfPosts": 1, "locationMap": {"DE": ["DE12B"]}, "euresFlag": False,
                "jobCategoriesCodes": [], "positionScheduleCodes": [], "positionOfferingCode": None,
                "employer": "Acme", "availableLanguages": [], "translationType": None, "translations": []}

    # A, B: ties (creation == T, new ids) -> preserved. C: strictly older -> deduped.
    # D: edited (creation T-1000, modified T) -> preserved (effective=T). E: newer -> preserved.
    vacs = [jv("A", T), jv("B", T), jv("C", T - 1000), jv("D", T - 1000, modified=T), jv("E", T + 1000)]

    async def transport(url, headers, method, body_bytes):
        return 200, _json.dumps({"numberRecords": len(vacs), "jvs": vacs, "facets": {}}).encode(), {}

    lane = efl.EuresFastLane(transport=transport, rate_limiter=efl.EuresRateLimiter(0, lambda s: None),
                             watermark=wm)
    report = lane.run(regions=[["de"]], publication_period=None)
    # A, B (ties), D (edited), E (newer) preserved; C (strictly older) deduped.
    check(report.records_new == 4, f"P0-1: 4 preserved (A,B ties + D edit + E newer), got {report.records_new}")
    check(report.records_deduped == 1, f"P0-1: 1 deduped (C strictly older), got {report.records_deduped}")
    check(wm.get("de") == T + 1000, "P0-1: watermark advanced to the newest (E)")


# ---------------------------------------------------------------------------
# Run all
# ---------------------------------------------------------------------------


def main() -> int:
    print("== adapters smoke tests ==")
    for fn in (
        test_all_modules_import,
        test_registry_has_providers,
        test_detect_routing,
        test_resolve_entry,
        test_teamtailor_blocklist,
        test_jobrecord_schema,
        test_make_global_id_deterministic,
        test_uuid_is_rfc4122_v5,
        test_typed_roundtrip,
        test_validate_nested_types,
        test_explicit_only_is_remote,
        test_direct_extraction_slots,
        test_raw_retention,
        test_retry_policy,
        test_circuit_breaker,
        test_breaker_for_provider,
        test_probe_and_verify_no_network,
        test_typed_client_skeleton,
        test_new_provider_url_parsing,
        test_freshness_window,
        test_seen_tracker_ats_filter_blocklist,
        test_min_gap_rate_limiter,
        test_new_provider_fetch_offline,
        test_company_pages_and_sap,
        test_eures_fast_lane_offline,
        test_eures_nuts_and_dates,
        test_watermark_freeze_on_mid_sweep_failure,
        test_watermark_committed_only_on_clean_sweep,
        test_partial_pagination_walk_status,
        test_atomic_per_employer_snapshots,
        test_snapshot_incomplete_flag_on_truncated_sweep,
        test_classify_status_triage,
        test_classify_error_triage,
        test_host_backoff_escalation,
        test_host_backoff_max_factor_cap,
        test_provider_breaker_trip_and_confirm,
        test_provider_breaker_confirm_transient_no_trip,
        test_provider_breaker_config_policy_excluded,
        test_provider_breaker_exempt,
        test_provider_breaker_per_host_keying,
        test_fetch_moved_not_retried,
        test_fetch_auth_wall_policy_not_retried,
        test_fetch_cooldown_exceeded_429,
        test_fetch_blocked_during_active_cooldown,
        test_async_probe_reaches_injected_transport,
        test_eures_cap_routes_to_serial_fallback,
        test_parent_3000_not_resolved_by_date_window,
        test_eures_cap_single_country_flagged_not_truncated,
        test_premature_short_page_rejected,
        test_repeated_pages_detected_incomplete,
        test_watermark_preserves_timestamp_ties_and_edits,
    ):
        print(f"\n{fn.__name__}:")
        fn()

    print()
    if failures:
        print(f"FAILED: {len(failures)} check(s)")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())