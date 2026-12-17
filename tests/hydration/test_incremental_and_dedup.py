#!/usr/bin/env python3
"""
Offline unit tests for incremental_state.py and dedup_pipeline.py.

Covers (per the review brief):
  * hash-unchanged -> touch
  * content change -> version_update
  * conservative closure after N consecutive misses (never single-run absence)
  * empty-run gate failure (fail fast)
  * (m/w/d) gender-tag + GmbH legal-suffix normalization
  * cross-board clustering (EURES + direct ATS)
  * plus: roster loading, insert, reopen (sneaky returning), explicit closure,
    freshness window + missing-date modes, Layer-1 deterministic/canonical-URL,
    Layer-3 token-shingle + date window, and source preservation.

Run:  python3 test_incremental_and_dedup.py
No network, no main-repo access.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


from jobcrawl.hydration import incremental_state as inc  # noqa: E402
from jobcrawl.hydration import dedup_pipeline as dp  # noqa: E402

failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"  ok   : {msg}")
    else:
        print(f"  FAIL : {msg}")
        failures.append(msg)


# ---------------------------------------------------------------------------
# Board roster schema
# ---------------------------------------------------------------------------


def test_roster_load_json_and_dict() -> None:
    data = {
        "crawler_enabled": True,
        "boards": [
            {"provider": "personio", "board_slug": "acme", "enabled": True,
             "search_allowed": True, "max_concurrency": 2,
             "sync_interval_minutes": 30, "freshness_cutoff_hours": 48,
             "missing_date_mode": "keep", "closure_miss_threshold": 4},
            {"provider": "teamtailor", "board_slug": "blocked-one", "enabled": True,
             "search_allowed": False},
        ],
    }
    roster = inc.roster_from_dict(data)
    check(len(roster.boards) == 2, "roster loads 2 boards")
    acme = roster.get("personio", "acme")
    check(acme is not None and acme.sync_interval_minutes == 30, "per-board sync interval")
    check(acme.freshness_cutoff_hours == 48, "per-board freshness cutoff")
    check(acme.closure_miss_threshold == 4, "per-board closure threshold")
    check(acme.max_concurrency == 2, "policy max_concurrency flag")
    check(roster.crawlable("personio", "acme"), "enabled+search_allowed board is crawlable")
    check(not roster.crawlable("teamtailor", "blocked-one"), "search_allowed=False board not crawlable")
    check(len(roster.enabled_boards()) == 1, "enabled_boards filters search_allowed=False")

    # Kill-switch.
    data2 = dict(data, crawler_enabled=False)
    check(not inc.roster_from_dict(data2).crawlable("personio", "acme"), "crawler_enabled=False blocks all")


def test_roster_load_file(tmp_json: Path) -> None:
    tmp_json.write_text(json.dumps({"boards": [{"provider": "eures", "board_slug": "eures"}]}), encoding="utf-8")
    roster = inc.load_roster(tmp_json)
    check(roster.get("eures", "eures") is not None, "load_roster reads JSON file")


def test_roster_validation() -> None:
    try:
        inc.BoardConfig(provider="x", board_slug="y", missing_date_mode="bogus")
        check(False, "invalid missing_date_mode raises")
    except ValueError:
        check(True, "invalid missing_date_mode raises")
    try:
        inc.BoardConfig(provider="x", board_slug="y", closure_miss_threshold=1)
        check(False, "closure_miss_threshold=1 raises (never single-run closure)")
    except ValueError:
        check(True, "closure_miss_threshold=1 raises (never single-run closure)")


# ---------------------------------------------------------------------------
# Content-hash upserts: insert / touch / version_update / reopen
# ---------------------------------------------------------------------------


def test_upsert_insert_touch_version() -> None:
    store = inc.StateStore()
    h1 = inc.content_hash({"title": "Engineer", "company": "Acme"})
    h2 = inc.content_hash({"title": "Senior Engineer", "company": "Acme"})

    a1 = inc.upsert(store, "g1", h1, now="2026-01-01T00:00:00Z")
    check(a1 == inc.ACTION_INSERT, "unseen global_id -> insert")
    st = store.get("g1")
    check(st.version == 1 and st.status == inc.STATUS_ACTIVE, "insert: version 1, active")

    # Same content -> touch (last_seen bumps, version unchanged).
    a2 = inc.upsert(store, "g1", h1, now="2026-01-02T00:00:00Z")
    check(a2 == inc.ACTION_TOUCH, "hash unchanged -> touch")
    check(st.version == 1, "touch does not bump version")
    check(st.last_seen_at == "2026-01-02T00:00:00Z", "touch bumps last_seen_at")
    check(st.first_seen_at == "2026-01-01T00:00:00Z", "touch preserves first_seen_at")

    # Changed content -> version_update.
    a3 = inc.upsert(store, "g1", h2, now="2026-01-03T00:00:00Z")
    check(a3 == inc.ACTION_VERSION_UPDATE, "hash changed -> version_update")
    check(st.version == 2, "version_update bumps version")
    check(st.content_hash == h2, "version_update replaces content_hash")


def test_content_hash_deterministic_and_order_independent() -> None:
    h1 = inc.content_hash({"a": 1, "b": 2})
    h2 = inc.content_hash({"b": 2, "a": 1})
    h3 = inc.content_hash({"a": 1, "b": 3})
    check(h1 == h2, "content_hash order-independent")
    check(h1 != h3, "content_hash differs on content change")


def test_reopen_sneaky_returning() -> None:
    store = inc.StateStore()
    h = inc.content_hash({"title": "X"})
    inc.upsert(store, "g1", h, now="2026-01-01T00:00:00Z")
    # Close it explicitly.
    inc.close_explicit(store, "g1", "410")
    check(store.get("g1").status == inc.STATUS_CLOSED, "explicit 410 closes")
    first_seen = store.get("g1").first_seen_at
    # It reappears (sneaky returning job) -> reopen, NOT a fresh insert.
    action = inc.upsert(store, "g1", h, now="2026-01-05T00:00:00Z")
    check(action == inc.ACTION_REOPEN, "reappearing closed posting -> reopen (not insert)")
    st = store.get("g1")
    check(st.status == inc.STATUS_ACTIVE, "reopen restores active")
    check(st.first_seen_at == first_seen, "reopen preserves earliest first_seen_at")
    check(st.reopen_count == 1, "reopen_count incremented")


# ---------------------------------------------------------------------------
# Conservative closure
# ---------------------------------------------------------------------------


def test_conervative_closure_after_n_misses() -> None:
    store = inc.StateStore()
    h = inc.content_hash({"title": "X"})
    inc.upsert(store, "g1", h, now="2026-01-01T00:00:00Z")
    threshold = 3

    # Single-run absence must NOT close.
    inc.record_absence(store, "g1", threshold)
    check(store.get("g1").status == inc.STATUS_ACTIVE, "1 miss does not close")
    inc.record_absence(store, "g1", threshold)
    check(store.get("g1").status == inc.STATUS_ACTIVE, "2 misses do not close (threshold 3)")
    # Nth miss closes.
    closed = inc.record_absence(store, "g1", threshold)
    check(closed, "3rd miss closes")
    check(store.get("g1").status == inc.STATUS_CLOSED, "closed after N misses")
    check("consecutive_absence" in (store.get("g1").closure_reason or ""), "closure_reason records N-sweep")

    # A sighting resets the miss count.
    store2 = inc.StateStore()
    inc.upsert(store2, "g2", h, now="2026-01-01T00:00:00Z")
    inc.record_absence(store2, "g2", threshold)
    inc.record_absence(store2, "g2", threshold)
    inc.upsert(store2, "g2", h, now="2026-01-03T00:00:00Z")  # seen again -> reset
    check(store2.get("g2").miss_count == 0, "sighting resets miss_count")
    inc.record_absence(store2, "g2", threshold)
    check(store2.get("g2").status == inc.STATUS_ACTIVE, "miss count restarted from 0 after sighting")


def test_explicit_closure_signals() -> None:
    store = inc.StateStore()
    h = inc.content_hash({"title": "X"})
    inc.upsert(store, "g1", h)
    check(inc.close_explicit(store, "g1", "404"), "404 closes")
    check(store.get("g1").closure_reason == "404", "404 reason recorded")

    inc.upsert(store, "g2", h)
    check(inc.close_explicit(store, "g2", "410"), "410 closes")
    inc.upsert(store, "g3", h)
    check(inc.close_explicit(store, "g3", "validThrough:2020-01-01"), "validThrough closes")
    try:
        inc.close_explicit(store, "g3", "gone")
        check(False, "invalid explicit reason raises")
    except ValueError:
        check(True, "invalid explicit reason raises")

    # valid_through_expired logic.
    check(inc.valid_through_expired("2020-01-01T00:00:00Z") is True, "past validThrough expired")
    check(inc.valid_through_expired("2099-01-01T00:00:00Z") is False, "future validThrough not expired")
    check(inc.valid_through_expired(None) is False, "missing validThrough is not a closure signal")


def test_apply_sweep_counts() -> None:
    store = inc.StateStore()
    h1 = inc.content_hash({"t": 1})
    h2 = inc.content_hash({"t": 2})
    board_a = ("personio", "acme")
    board_b = ("teamtailor", "other")
    # Postings on board A.
    inc.upsert(store, "keep", h1, provider=board_a[0], board_slug=board_a[1])
    inc.upsert(store, "change", h1, provider=board_a[0], board_slug=board_a[1])
    inc.upsert(store, "gone", h1, provider=board_a[0], board_slug=board_a[1])
    # A posting on board B (must NOT be affected by a board-A sweep).
    inc.upsert(store, "b_post", h1, provider=board_b[0], board_slug=board_b[1])

    counts = inc.apply_sweep(store, {"keep": h1, "change": h2}, board_a, sweep_complete=True, threshold=5)
    check(counts[inc.ACTION_TOUCH] == 1, "sweep: 1 touch")
    check(counts[inc.ACTION_VERSION_UPDATE] == 1, "sweep: 1 version_update")
    check(counts["miss"] == 1, "sweep: 1 miss (gone, same board)")
    check(store.get("gone").status == inc.STATUS_ACTIVE, "sweep: miss below threshold stays active")
    # Board scoping: board B's posting is untouched by a board-A sweep.
    check(store.get("b_post").miss_count == 0, "P0#3: other board's posting NOT missed by this board's sweep")


def test_sweep_complete_defaults_false() -> None:
    """P0-3: sweep_complete must DEFAULT to False — an unmarked sweep
    never accrues misses / drifts toward closure."""
    store = inc.StateStore()
    h1 = inc.content_hash({"t": 1})
    board_a = ("personio", "acme")
    inc.upsert(store, "x", h1, provider=board_a[0], board_slug=board_a[1])
    # No sweep_complete argument -> defaults to False -> zero misses.
    counts = inc.apply_sweep(store, {}, board_a, threshold=3)
    check(counts["miss"] == 0, "P0#3: sweep_complete defaults to False (no misses)")
    check(counts["closed"] == 0, "P0#3: no closure from a default (incomplete) sweep")
    check(store.get("x").status == inc.STATUS_ACTIVE, "P0#3: listing stays active (no drift)")
    check(store.get("x").miss_count == 0, "P0#3: miss_count unchanged by default sweep")


def test_cross_board_sighting_does_not_mutate_or_reassign() -> None:
    """P0-3: a sighting on board B never mutates or reassigns a listing
    owned by board A."""
    store = inc.StateStore()
    h1 = inc.content_hash({"t": 1})
    h2 = inc.content_hash({"t": 2})  # DIFFERENT content
    board_a = ("personio", "board_a")
    board_b = ("teamtailor", "board_b")
    inc.upsert(store, "shared", h1, provider=board_a[0], board_slug=board_a[1])

    # Board B sweeps and "sees" the listing owned by board A, with new content.
    counts = inc.apply_sweep(store, {"shared": h2}, board_b, sweep_complete=True, threshold=3)

    st = store.get("shared")
    check(st.provider == board_a[0] and st.board_slug == board_a[1],
          "P0#3: board B sighting does NOT reassign ownership from A")
    check(st.content_hash == h1,
          "P0#3: board B sighting does NOT mutate A's listing content_hash")
    check(st.version == 1, "P0#3: board B sighting does NOT bump A's listing version")
    # The cross-board listing produced no mutation action on B's sweep.
    check(counts[inc.ACTION_INSERT] == 0 and counts[inc.ACTION_TOUCH] == 0
          and counts[inc.ACTION_VERSION_UPDATE] == 0 and counts[inc.ACTION_REOPEN] == 0,
          "P0#3: cross-board listing yields no mutation action on B's sweep")


def test_upsert_owner_immutable_after_insert() -> None:
    """P0-3: owner is immutable after insert — even a direct upsert from
    a different board cannot reassign it."""
    store = inc.StateStore()
    h1 = inc.content_hash({"t": 1})
    h2 = inc.content_hash({"t": 2})
    inc.upsert(store, "x", h1, provider="p", board_slug="a")
    # Direct upsert from board "q"/"b" (different owner).
    inc.upsert(store, "x", h2, provider="q", board_slug="b")
    st = store.get("x")
    check(st.provider == "p" and st.board_slug == "a",
          "P0#3: upsert never reassigns owner (immutable after insert)")
    # An UNOWNED listing can still be claimed by a board.
    store2 = inc.StateStore()
    inc.upsert(store2, "y", h1)  # no provider/board_slug
    inc.upsert(store2, "y", h1, provider="p", board_slug="a")  # claim it
    check(store2.get("y").provider == "p" and store2.get("y").board_slug == "a",
          "P0#3: unowned listing is claimable by a board")


def test_apply_sweep_board_scoped_and_completion_gated() -> None:
    store = inc.StateStore()
    h1 = inc.content_hash({"t": 1})
    board_a = ("personio", "acme")
    board_b = ("teamtailor", "other")
    inc.upsert(store, "a1", h1, provider=board_a[0], board_slug=board_a[1])
    inc.upsert(store, "b1", h1, provider=board_b[0], board_slug=board_b[1])

    # (a) Board-A sweep, complete: a1 misses, b1 does NOT.
    counts = inc.apply_sweep(store, {}, board_a, sweep_complete=True, threshold=5)
    check(counts["miss"] == 1, "P0#3: complete board-A sweep misses exactly 1 (a1)")
    check(store.get("a1").miss_count == 1, "P0#3: a1 miss_count=1")
    check(store.get("b1").miss_count == 0, "P0#3: b1 (other board) miss_count stays 0")

    # (b) Incomplete sweep: NO miss increments at all (proves nothing).
    before = store.get("a1").miss_count
    counts2 = inc.apply_sweep(store, {}, board_a, sweep_complete=False, threshold=5)
    check(counts2["miss"] == 0, "P0#3: incomplete sweep records zero misses")
    check(store.get("a1").miss_count == before, "P0#3: incomplete sweep does not advance miss_count")

    # (c) Closure still requires N consecutive board-scoped misses.
    store2 = inc.StateStore()
    inc.upsert(store2, "x", h1, provider=board_a[0], board_slug=board_a[1])
    for _ in range(2):
        inc.apply_sweep(store2, {}, board_a, sweep_complete=True, threshold=3)
    check(store2.get("x").status == inc.STATUS_ACTIVE, "P0#3: 2 board-scoped misses < threshold 3 -> active")
    inc.apply_sweep(store2, {}, board_a, sweep_complete=True, threshold=3)
    check(store2.get("x").status == inc.STATUS_CLOSED, "P0#3: 3rd board-scoped miss closes")


# ---------------------------------------------------------------------------
# Freshness cutoff window + missing-date fallback mode
# ---------------------------------------------------------------------------


def test_freshness_window_and_missing_date_modes() -> None:
    recent = "2099-01-01T00:00:00Z"
    old = "2000-01-01T00:00:00Z"
    check(inc.in_freshness_window(recent, 24) is True, "recent posting in window")
    check(inc.in_freshness_window(old, 24) is False, "old posting out of window")
    # Missing-date fallback modes.
    check(inc.in_freshness_window(None, 24, "keep") is True, "missing date + keep -> in window")
    check(inc.in_freshness_window(None, 24, "drop") is False, "missing date + drop -> out")
    check(inc.in_freshness_window(None, 24, "quarantine") is False, "missing date + quarantine -> out (quarantined)")


# ---------------------------------------------------------------------------
# 3-stage run gate (fails fast on empty)
# ---------------------------------------------------------------------------


def test_run_gate_passes() -> None:
    res = inc.RunGate.run(no_fatal_errors=True, n_records=100, expected=100)
    check(res.passed, "gate passes on clean run")
    check(not res.failed_fast, "gate does not fail fast on success")
    check(len(res.stages) == 3, "3 stages recorded")


def test_run_gate_empty_extraction_fails_fast() -> None:
    res = inc.RunGate.run(no_fatal_errors=True, n_records=0, expected=100)
    check(not res.passed, "gate fails on empty extraction")
    check(res.failed_fast, "gate fails fast on empty extraction")
    contract = [s for s in res.stages if s.name == inc.RunGate.STAGE_CONTRACT][0]
    check(contract.skipped, "contract stage skipped after empty extraction")


def test_run_gate_execution_failure() -> None:
    res = inc.RunGate.run(no_fatal_errors=False, n_records=0, expected=0)
    check(not res.passed, "gate fails on execution error")
    check(res.stages[0].name == inc.RunGate.STAGE_EXECUTION and not res.stages[0].ok, "execution stage failed")


def test_run_gate_contract_count_shortfall() -> None:
    # Only half the expected jobs extracted -> contract shortfall.
    res = inc.RunGate.run(no_fatal_errors=True, n_records=50, expected=100)
    check(not res.passed, "gate fails on count shortfall")
    contract = [s for s in res.stages if s.name == inc.RunGate.STAGE_CONTRACT][0]
    check(not contract.ok and "shortfall" in contract.detail, "contract records shortfall")
    # With tolerance, a small shortfall passes.
    res2 = inc.RunGate.run(no_fatal_errors=True, n_records=95, expected=100, tolerance=0.10)
    check(res2.passed, "tolerance allows small shortfall")


# ---------------------------------------------------------------------------
# Dedup: DACH/EU normalization ((m/w/d), GmbH)
# ---------------------------------------------------------------------------


def test_gender_tag_extraction_and_strip() -> None:
    check(dp.extract_gender_tag("Entwickler (m/w/d)") == "(m/w/d)", "extract (m/w/d)")
    check(dp.extract_gender_tag("Engineer") is None, "no gender tag -> None")
    check(dp.extract_gender_tag("KFZ-Mechatroniker (w/m/d)") == "(w/m/d)", "extract (w/m/d)")
    check(dp.strip_gender_tag("Entwickler (m/w/d)") == "Entwickler", "strip (m/w/d)")
    check(dp.normalize_title("Entwickler (m/w/d)") == "entwickler", "normalize_title strips gender tag + lowercases")


def test_legal_suffix_normalization() -> None:
    check(dp.normalize_company("BWI GmbH") == "bwi", "strip GmbH")
    check(dp.normalize_company("Acme AG") == "acme", "strip AG")
    check(dp.normalize_company("Foo SE") == "foo", "strip SE")
    check(dp.normalize_company("Bar & Co. KG") == "bar", "strip & Co. KG")
    check(dp.normalize_company("Baz Ltd") == "baz", "strip Ltd")


def test_normalize_location_prefers_nuts() -> None:
    check(dp.normalize_location("Berlin", "DE300") == "nuts:DE300", "location prefers NUTS code")
    check(dp.normalize_location("Berlin") == "loc:berlin", "location falls back to city")


# ---------------------------------------------------------------------------
# Dedup: Layer 1 (deterministic + canonical URL)
# ---------------------------------------------------------------------------


def _mk(lid, provider, slug, gid="", url="", company="", title="", loc="", nuts=None, posted=None):
    return dp.SourceListing(listing_id=lid, provider=provider, board_slug=slug, global_id=gid,
                            url=url, company=company, title=title, location=loc, nuts_code=nuts,
                            posted_at=posted)


def test_layer1_deterministic_and_url() -> None:
    pipe = dp.DedupPipeline()
    # Same (provider, board_slug, global_id) -> cluster.
    pipe.add_listing(_mk("a", "personio", "acme", gid="J1", title="Eng", company="Acme", loc="Berlin"))
    pipe.add_listing(_mk("b", "personio", "acme", gid="J1", title="Eng", company="Acme", loc="Berlin"))
    # Same canonical URL (different listing ids) -> cluster.
    pipe.add_listing(_mk("c", "teamtailor", "x", url="https://x.teamtailor.com/j/5", title="Dev", company="X", loc="Wien"))
    pipe.add_listing(_mk("d", "teamtailor", "x", url="https://x.teamtailor.com/j/5/", title="Dev", company="X", loc="Wien"))
    clusters = pipe.link()
    ca = pipe.cluster_of("a", clusters)
    check(ca and "b" in ca.listing_ids, "Layer1: same global_id clusters a+b")
    cd = pipe.cluster_of("d", clusters)
    check(cd and "c" in cd.listing_ids, "Layer1: canonical URL (trailing slash) clusters c+d")
    # Evidence recorded.
    check(any(e.layer == 1 for e in ca.evidence), "Layer1 evidence recorded")


def test_layer1_cross_provider_same_url() -> None:
    # The same URL seen under two providers still clusters (canonical URL match).
    pipe = dp.DedupPipeline()
    pipe.add_listing(_mk("a", "personio", "acme", url="https://jobs.acme.de/1", title="X", company="Acme", loc="Berlin"))
    pipe.add_listing(_mk("b", "jsonld_direct", "https://jobs.acme.de/1", url="https://jobs.acme.de/1", title="X", company="Acme", loc="Berlin"))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a", "b"], "Layer1: same URL across providers clusters")


# ---------------------------------------------------------------------------
# Dedup: Layer 2 cross-board clustering (EURES + direct ATS)
# ---------------------------------------------------------------------------


def test_layer2_cross_board_eures_direct_ats() -> None:
    pipe = dp.DedupPipeline()
    # EURES observation: gender tag + GmbH suffix + NUTS.
    eures = _mk("e1", "eures", "eures", gid="VAC-1",
                url="https://europa.eu/eures/portal/jv-se/jv-details/VAC-1",
                company="BWI GmbH", title="Senior System Engineer (m/w/d)",
                loc="Bonn", nuts="DE12B", posted="2026-12-01T00:00:00Z")
    # Direct ATS observation: no gender tag, no suffix, same NUTS, same role.
    direct = _mk("p1", "personio", "bwi", gid="P-999",
                 url="https://bwi.jobs.personio.de/job/999",
                 company="BWI", title="Senior System Engineer",
                 loc="Bonn", nuts="DE12B", posted="2026-12-02T00:00:00Z")
    pipe.add_listing(eures)
    pipe.add_listing(direct)
    clusters = pipe.link()
    cl = pipe.cluster_of("e1", clusters)
    check(cl is not None and "p1" in cl.listing_ids, "Layer2: EURES + direct ATS cluster cross-board")
    check(cl.size == 2, "cluster has both listings")
    # Gender tag extracted as metadata on the EURES listing.
    check(eures.gender_tag == "(m/w/d)", "gender tag extracted to metadata")
    check(direct.gender_tag is None, "direct listing has no gender tag")
    # Layer 2 evidence present.
    check(any(e.layer == 2 for e in cl.evidence), "Layer2 normalized_block evidence recorded")


def test_layer2_does_not_merge_different_companies() -> None:
    pipe = dp.DedupPipeline()
    pipe.add_listing(_mk("a", "personio", "x", company="Acme", title="Engineer", loc="Berlin", nuts="DE300"))
    pipe.add_listing(_mk("b", "personio", "y", company="Other", title="Engineer", loc="Berlin", nuts="DE300"))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a"], "different companies do not cluster")


# ---------------------------------------------------------------------------
# Dedup: Layer 3 (token shingle + date window)
# ---------------------------------------------------------------------------


def test_layer3_token_shingle_merges_similar_titles() -> None:
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    # Same company + location, slightly different titles (high shingle overlap).
    pipe.add_listing(_mk("a", "personio", "x", company="Acme", title="Software Engineer Backend",
                         loc="Berlin", nuts="DE300", posted="2026-12-01T00:00:00Z"))
    pipe.add_listing(_mk("b", "teamtailor", "x", company="Acme", title="Software Engineer Backend Java",
                         loc="Berlin", nuts="DE300", posted="2026-12-05T00:00:00Z"))
    clusters = pipe.link()
    cl = pipe.cluster_of("a", clusters)
    check(cl is not None and "b" in cl.listing_ids, "Layer3: similar titles + same company/loc cluster")
    check(any(e.layer == 3 and e.score is not None for e in cl.evidence), "Layer3 evidence has similarity score")


def test_layer3_date_window_blocks_old_repost() -> None:
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=30)
    # Titles differ slightly (so Layer 2 does NOT merge) but are highly similar
    # (Layer 3 WOULD merge); the only thing stopping the merge is the date
    # window (posted ~5 months apart, window is 30 days).
    pipe.add_listing(_mk("a", "personio", "x", company="Acme", title="Software Engineer Backend",
                         loc="Berlin", nuts="DE300", posted="2026-01-01T00:00:00Z"))
    pipe.add_listing(_mk("b", "teamtailor", "x", company="Acme", title="Software Engineer Backend Java",
                         loc="Berlin", nuts="DE300", posted="2026-06-01T00:00:00Z"))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a"], "date window blocks far-apart repost at Layer3")


def test_layer3_low_similarity_not_merged() -> None:
    pipe = dp.DedupPipeline(sim_threshold=0.6, date_window_days=90)
    pipe.add_listing(_mk("a", "personio", "x", company="Acme", title="Software Engineer",
                         loc="Berlin", nuts="DE300", posted="2026-12-01T00:00:00Z"))
    pipe.add_listing(_mk("b", "teamtailor", "x", company="Acme", title="Sales Executive",
                         loc="Berlin", nuts="DE300", posted="2026-12-02T00:00:00Z"))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a"], "low title similarity not merged")


# ---------------------------------------------------------------------------
# Source preservation
# ---------------------------------------------------------------------------


def test_sources_never_deleted() -> None:
    pipe = dp.DedupPipeline()
    listings = [
        _mk("a", "eures", "eures", gid="V1", company="BWI GmbH", title="Engineer (m/w/d)", loc="Bonn", nuts="DE12B"),
        _mk("b", "personio", "bwi", gid="P1", company="BWI", title="Engineer", loc="Bonn", nuts="DE12B"),
        _mk("c", "teamtailor", "z", company="Other", title="Designer", loc="Wien"),
    ]
    pipe.add_listings(listings)
    before = set(pipe.listings.keys())
    clusters = pipe.link()
    after = set(pipe.listings.keys())
    check(before == after, "link() does not delete or add source listings")
    # Every listing id appears in exactly one cluster.
    clustered = [lid for c in clusters for lid in c.listing_ids]
    check(sorted(clustered) == sorted(before), "every listing is in exactly one cluster")
    # Raw + fields preserved on the source.
    check(pipe.listings["a"].company == "BWI GmbH", "source company preserved verbatim")
    check(pipe.listings["a"].title == "Engineer (m/w/d)", "source title preserved verbatim (gender tag kept on source)")


# ---------------------------------------------------------------------------
# P1 #1 regression tests: corroborating signals + conflicting-identity guards
# ---------------------------------------------------------------------------


def _sl(lid, **kw):
    kw.setdefault("provider", "personio")
    kw.setdefault("board_slug", "x")
    return dp.SourceListing(listing_id=lid, **kw)


def test_merge_allowed_guards() -> None:
    """P1 #1: _merge_allowed rejects conflicting requisition_id / distinct nuts / location."""
    a = _sl("a", company="Acme", title="X", location="Berlin", requisition_id="REQ-1", nuts_code="DE300")
    # conflicting requisition_id
    b = _sl("b", company="Acme", title="X", location="Berlin", requisition_id="REQ-2", nuts_code="DE300")
    check(not dp._merge_allowed(a, b), "P1#1: conflicting requisition_id blocks merge")
    # matching requisition_id + same nuts/location -> allowed
    c = _sl("c", company="Acme", title="X", location="Berlin", requisition_id="REQ-1", nuts_code="DE300")
    check(dp._merge_allowed(a, c), "P1#1: matching requisition_id allowed")
    # distinct nuts_code
    d = _sl("d", company="Acme", title="X", location="Berlin", nuts_code="DE212")
    check(not dp._merge_allowed(a, d), "P1#1: distinct nuts_code blocks merge")
    # distinct locations (no token overlap)
    e = _sl("e", company="Acme", title="X", location="Munich")
    f = _sl("f", company="Acme", title="X", location="Berlin")
    check(not dp._merge_allowed(e, f), "P1#1: distinct locations block merge")


def test_has_corroboration() -> None:
    """P1 #1: corroboration = matching requisition_id OR matching content_hash."""
    a = _sl("a", requisition_id="REQ-1", content_hash="H1")
    b = _sl("b", requisition_id="REQ-1", content_hash="H2")
    check(dp._has_corroboration(a, b), "P1#1: matching requisition_id corroborates")
    c = _sl("c", content_hash="H1")
    check(dp._has_corroboration(a, c), "P1#1: matching content_hash corroborates")
    d = _sl("d", requisition_id="REQ-2", content_hash="H9")
    check(not dp._has_corroboration(a, d), "P1#1: no matching signal -> no corroboration")


def test_undated_fuzzy_needs_corroboration() -> None:
    """P1 #1: an undated fuzzy match alone is NOT auto-merged."""
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    pipe.add_listing(_sl("a", company="Acme", title="Software Engineer Backend", location="Berlin", posted_at=None))
    pipe.add_listing(_sl("b", provider="teamtailor", company="Acme", title="Software Engineer Backend Java", location="Berlin", posted_at=None))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a"], "P1#1: undated fuzzy match NOT merged without corroboration")


def test_undated_fuzzy_with_corroboration_merges() -> None:
    """P1 #1: undated fuzzy + matching content_hash (corroboration) merges."""
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    pipe.add_listing(_sl("a", company="Acme", title="Software Engineer Backend", location="Berlin", posted_at=None, content_hash="HASH"))
    pipe.add_listing(_sl("b", provider="teamtailor", company="Acme", title="Software Engineer Backend Java", location="Berlin", posted_at=None, content_hash="HASH"))
    clusters = pipe.link()
    check("b" in pipe.cluster_of("a", clusters).listing_ids, "P1#1: undated fuzzy + corroboration merges")


def test_conflicting_requisition_id_blocks_layer2_merge() -> None:
    """P1 #1: even a normalized-block (Layer 2) match is blocked by conflicting requisition_id."""
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    # Identical company+title+location (Layer 2 block) + dated, but conflicting requisition_id.
    pipe.add_listing(_sl("a", company="Acme", title="Software Engineer", location="Berlin", nuts_code="DE300", posted_at="2026-12-01T00:00:00Z", requisition_id="REQ-1"))
    pipe.add_listing(_sl("b", provider="teamtailor", company="Acme", title="Software Engineer", location="Berlin", nuts_code="DE300", posted_at="2026-12-02T00:00:00Z", requisition_id="REQ-2"))
    clusters = pipe.link()
    check(pipe.cluster_of("a", clusters).listing_ids == ["a"], "P1#1: conflicting requisition_id blocks even a Layer-2 block match")


def test_transitive_merge_blocked_by_cluster_invariant() -> None:
    """P1-1: A(req=R1) - B(no req) - C(req=R2) must NOT merge into one
    VacancyCluster. B bridges A and C without a requisition, but the
    cluster-level invariant keeps the conflicting A/C pair apart."""
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    # All three share company+title+location+NUTS (Layer 2 block) and are dated;
    # only the requisition_ids differ (A=R1, B=None, C=R2).
    pipe.add_listing(_sl("A", company="Acme", title="Software Engineer", location="Berlin",
                         nuts_code="DE300", requisition_id="R1", posted_at="2026-12-01T00:00:00Z"))
    pipe.add_listing(_sl("B", provider="teamtailor", company="Acme", title="Software Engineer",
                         location="Berlin", nuts_code="DE300", requisition_id=None,
                         posted_at="2026-12-02T00:00:00Z"))
    pipe.add_listing(_sl("C", provider="personio", company="Acme", title="Software Engineer",
                         location="Berlin", nuts_code="DE300", requisition_id="R2",
                         posted_at="2026-12-03T00:00:00Z"))
    clusters = pipe.link()
    cl_a = pipe.cluster_of("A", clusters)
    cl_c = pipe.cluster_of("C", clusters)
    check(cl_a is not None and cl_c is not None, "transitive: A and C are both clustered")
    check("C" not in cl_a.listing_ids, "P1-1: A and C (conflicting reqs) NOT in the same cluster")
    check("A" not in cl_c.listing_ids, "P1-1: C and A (conflicting reqs) NOT in the same cluster")
    # The no-req bridge B must never unite A and C into one cluster.
    cl_b = pipe.cluster_of("B", clusters)
    check("A" not in cl_b.listing_ids or "C" not in cl_b.listing_ids,
          "P1-1: the bridging listing B does not unite A and C")
    # No single cluster contains all three.
    check(not any(set(c.listing_ids) >= {"A", "B", "C"} for c in clusters),
          "P1-1: no cluster contains A, B and C together")


def test_url_match_does_not_override_conflicting_requisition() -> None:
    """P1-1: a bare canonical-URL match (Layer 1) must NOT merge two
    listings with conflicting requisition_ids."""
    pipe = dp.DedupPipeline()
    url = "https://jobs.acme.de/job/123"
    pipe.add_listing(_sl("A", company="Acme", title="Engineer", location="Berlin",
                         url=url, requisition_id="R1"))
    pipe.add_listing(_sl("B", provider="teamtailor", company="Acme", title="Engineer",
                         location="Berlin", url=url, requisition_id="R2"))
    clusters = pipe.link()
    check(pipe.cluster_of("A", clusters).listing_ids == ["A"],
          "P1-1: conflicting reqs block a Layer-1 URL match (A alone)")
    check(pipe.cluster_of("B", clusters).listing_ids == ["B"],
          "P1-1: conflicting reqs block a Layer-1 URL match (B alone)")


def test_compatible_transitive_merge_still_allowed() -> None:
    """P1-1 control: when NO cross-pair conflicts, a transitive merge through an
    intermediate listing IS allowed (the invariant blocks conflicts, not bridges)."""
    pipe = dp.DedupPipeline(sim_threshold=0.4, date_window_days=90)
    # A and C share requisition R1; B has none. All compatible.
    pipe.add_listing(_sl("A", company="Acme", title="Software Engineer", location="Berlin",
                         nuts_code="DE300", requisition_id="R1", posted_at="2026-12-01T00:00:00Z"))
    pipe.add_listing(_sl("B", provider="teamtailor", company="Acme", title="Software Engineer",
                         location="Berlin", nuts_code="DE300", requisition_id=None,
                         posted_at="2026-12-02T00:00:00Z"))
    pipe.add_listing(_sl("C", provider="personio", company="Acme", title="Software Engineer",
                         location="Berlin", nuts_code="DE300", requisition_id="R1",
                         posted_at="2026-12-03T00:00:00Z"))
    clusters = pipe.link()
    check(any(set(c.listing_ids) >= {"A", "B", "C"} for c in clusters),
          "P1-1 control: compatible A-B-C merge through B is allowed")


# ---------------------------------------------------------------------------
# Run all
# ---------------------------------------------------------------------------


def main() -> int:
    tmp_json = Path(__file__).resolve().parent / "_tmp_roster_test.json"
    print("== incremental_state + dedup_pipeline tests ==")
    for fn in (
        test_roster_load_json_and_dict,
        lambda: test_roster_load_file(tmp_json),
        test_roster_validation,
        test_upsert_insert_touch_version,
        test_content_hash_deterministic_and_order_independent,
        test_reopen_sneaky_returning,
        test_conervative_closure_after_n_misses,
        test_explicit_closure_signals,
        test_apply_sweep_counts,
        test_apply_sweep_board_scoped_and_completion_gated,
        test_sweep_complete_defaults_false,
        test_cross_board_sighting_does_not_mutate_or_reassign,
        test_upsert_owner_immutable_after_insert,
        test_freshness_window_and_missing_date_modes,
        test_run_gate_passes,
        test_run_gate_empty_extraction_fails_fast,
        test_run_gate_execution_failure,
        test_run_gate_contract_count_shortfall,
        test_gender_tag_extraction_and_strip,
        test_legal_suffix_normalization,
        test_normalize_location_prefers_nuts,
        test_layer1_deterministic_and_url,
        test_layer1_cross_provider_same_url,
        test_layer2_cross_board_eures_direct_ats,
        test_layer2_does_not_merge_different_companies,
        test_layer3_token_shingle_merges_similar_titles,
        test_layer3_date_window_blocks_old_repost,
        test_layer3_low_similarity_not_merged,
        test_sources_never_deleted,
        test_merge_allowed_guards,
        test_has_corroboration,
        test_undated_fuzzy_needs_corroboration,
        test_undated_fuzzy_with_corroboration_merges,
        test_conflicting_requisition_id_blocks_layer2_merge,
        test_transitive_merge_blocked_by_cluster_invariant,
        test_url_match_does_not_override_conflicting_requisition,
        test_compatible_transitive_merge_still_allowed,
    ):
        print(f"\n{fn.__name__}:")
        fn()

    tmp_json.unlink(missing_ok=True)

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