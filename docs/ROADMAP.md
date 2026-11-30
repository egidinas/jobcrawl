# Roadmap to 1.0

jobcrawl is turning from the crawler behind one job board into a general multitool for crawling job boards. The work follows the
**strangler-fig pattern** in this one repository: a new per-board path (`core/`) grows beside the legacy crawl (`crawler/`), takes boards
over one family at a time when their parity passes, and the legacy code goes only when its work has moved. This file lists what is done,
what is left and when each item counts as done. The row numbers (1.4, 2B.1, ...) are those of the design the work follows; commit
hashes are in the git history and tags.

Releases: `v0.1.0` (core, headless, read-only MCP), `v0.2.0` (enrichment, embeddings, packs, LLM hooks, takedown), 0.3.0 next (the own
path, see below), 1.0 when the criteria at the end hold. Install from a tag or from the release tarball; there is no npm registry package.

## Done

### 0.1.0: the new path beside the cycle

| row | what | state |
|---|---|---|
| 0.1-0.4 | CLI (`providers`, `detect`, `route`, `crawl`, `dual-run`, `snapshot`, `feed`, `doctor`), schemas (`posting/v1`, `delta/v1`, `snapshot/v1`, `board-state/v1`, `routing/v1`, `parity/v1`), per-board state with deltas (grace rules, idempotent replay, crash repair, leases), the routing façade with kill switch, dual-run from a recording, parity reports and the ledger | done |
| 0.5-0.6 | recording run (5,247 boards, 13,445 requests, 402 MB) and `bench/analyse.mjs` (bytes, 304 rates, per-provider cost) | done |
| 1.1 | SQLite store: WAL, busy timeout, `BEGIN IMMEDIATE`, stored ids with an alias table, global `event_id` and consumer bookmarks, shared host slots, cooldowns and breaker | done |
| 1.2 | `import` of the legacy history as a baseline epoch without events | done |
| 1.3 | raw-capture tee: the live cycle's own answers feed the new path (shadow hook), no extra employer request | done (shadow hook, `core/route/shadow-hook.mjs`) |
| 1.4 | resolver job (crosslist duplicates, admission, protected set, 3-day sweep, `unknown`), lease and checkpoints, `resolved/v1` stream | landed; live shadow compares it with the legacy verdicts, not yet the authority for them |
| 1.5 | engine-wide egress guard in the fetch backend, `ctx.signal` honoured so a board budget really aborts | done (live crawl switch `crawl.egress_guard` on in the reference deployment since 2026-11-30) |
| 1.7 | first batch routed `new` (5 Greenhouse boards, 28 Nov 2026), then shadow plus same-fetch ledger for Ashby, Lever, Personio, Teamtailor | batch 1 live; wide routes via `wide_new` (`eligible`, `baseline`) landed |
| 1.8 | byte win in the cycle: conditional cache (ETag, If-Modified-Since), detail-on-change, `changeProbe` | live in steps (two batches of providers) |
| 2A.1 | `run --due`: short processes, a cadence per board, hard budget, host slots, cooldown, breaker | done |
| 2A.2 | outputs: snapshot NDJSON, JSON Feed 1.1, RSS 2.0 with a field allowlist, `feed` with bookmarks | done |
| 2A.3 | headless pack: exit codes, JSON logs, `/health` and metrics, systemd examples | done |
| 2A.4 | MCP over stdio, read-only tools, network tools behind `--allow-crawl` | done |
| 2A.5 | detector v2 (fingerprints, content signals, ranked candidates, custom-board proposals) | done; **default since 30 Nov 2026** (`--detector v1` stays available) |
| 2A.6 | tag `v0.1.0` | done |

### 0.2.0: enrichment and data

| row | what | state |
|---|---|---|
| 2B.1 | one Stage contract, out-of-process runner, per-stage timeouts, cache keys over upstream, pack and model versions | done |
| 2B.2 | `embed` stage (http and persistent exec backends), vectors f32/f16/int8 with Matryoshka truncation, `similar`, MCP `similar_postings` | done; optional sqlite-vec index since 30 Nov 2026 (R4) |
| 2B.3 | LLM hooks: localhost-default client, budgets, recorded verdicts, `extract` with verbatim evidence, `propose-config` behind deterministic checks | done |
| 2B.4 | packs with externally pinned digests; the `atlas` pack (57 board functions, encoder preset, atlasdb outbox with lineage); atlas pack 0.1.2 with CC BY 4.0 data files | done |
| 2B.5 | `purge`, tombstones, `compact`, retention (off by default); store `user_version` 2 | done |

### Since 0.2.0 (becomes 0.3.0)

* `wide_new` provider and default routing for the authority path, with ledger eligibility recomputed from parity records and cadence-aware age limits.
* The shadow hook costs less per board (52 to 30 ms).
* The legacy writer, the per-board processor and the replay moved under `core/legacy/`; an own-path shadow replays a cycle through them and
  compares every output with the legacy files.
* The raw capture records answers it does not store (errors, redirects, binaries) and failed requests.
* The own-authority switch (`own_boards`, `own_armed`): the new path reads and applies the per-board step for the boards it owns; not armed
  by default; `ops/own-arm` arms it after the first green own-shadow cycles and disarms on a red one.
* The atlas pack's data files are CC BY 4.0.

## What is left

Each item has an acceptance criterion; an item is done only when it holds and a test or a measured run shows it.

### R1. The own runner retires the legacy parser and writers

Today `crawler/crawl.mjs` still holds the cycle-wide writers (`saveHistory`, `last-new.json`, job metadata, the lifecycle flush, admission
save, the 3-day sweep, description retention) and the triage of listed roles.

* **Work:** merge the own-authority branch; run own shadow green across a full cycle of every board family; arm own for the batch-1
  family, watch one cadence, then provider by provider; move the cycle-wide writers behind `core/` (or retire the file formats they write
  where the consumers have moved); make the resolver the authority for duplicates and admission.
* **Done when:** (a) every board routes `new` with own armed; (b) the own shadow shows 0 differing outputs (history, `last-new.json`,
  health, lifecycle lines) for 14 consecutive days; (c) no kill-switch use in that time; (d) the rollback drill passed against the new
  path (switch a batch back, `crawl-state.json` and `scan-history.tsv` consistent, 0 false departures); (e) a grep of the known consumers
  (madenetwork.de, the private pipeline) finds no importer of a module to be deleted.
* **Then:** delete `core/legacy/` writers and the legacy parser paths in `crawler/` (each module only when all of (a) to (e) hold for it);
  `crawler/run.mjs` becomes a thin wrapper over `jobcrawl run --due`.

### R2. Provider coverage and per-provider parity

* **Work:** every provider in the registry reads through the shared source interface (`core/run-board.mjs`) with a fixture test; extend
  shadow plus ledger from the four API families (Ashby, Lever, Personio, Teamtailor) and Greenhouse to the rest, family by family;
  split `providers*.mjs` into one file per provider behind shims (deferred until the own path is the only reader); document the provider
  status (healthy, flaky, degraded) from a nightly live smoke.
* **Done when:** each of the 128 providers has (a) a fixture test that includes the unreadable-board-throws case; (b) a parity verdict
  `pass` in the ledger on at least one real board (or an explicit exemption: an API-key source, or a provider no deployed employer uses), recorded in the provider table;
  (c) a nightly smoke that reads one public board per provider and promotes or demotes its status automatically.
* **Status:** done for 1.0 (30 Nov 2026). (a): all 127 providers have a fixture tape read through `core/run-board.mjs` and a maintenance-page case that must fail
  (103 recordings, 11 of them from the live crawl's saved answers where robots.txt strict refuses the polite recorder; 24 synthetic with a stated reason); 62 providers
  returned an empty list on an unreadable answer and now throw (guards checked against real answers where one exists; `opencats` and `hrmdirect` throw only when the page
  is empty and not theirs). (b), `docs/PROVIDERS.md`: 83 providers pass in the ledger on a real board; 44 are exempt: 1 for an API key (`usajobs`), 43 as
  "untracked: no employer in the reference deployment uses it; fixture + unreadable-throws test cover it; live verdict when a board is tracked". (c): `jobcrawl smoke` and the NUC
  timer `jcx-provider-smoke.timer` (03:30, named-commit checkout `~/atlas/jcx/smoke-2337663`); first full run 30 Nov: 92 healthy, 35 without a board (reasons in `crawler/smoke-boards.json`).

### R3. Detector default: v2

Three frozen hold-outs (rounds 2, 4, 6) all came out as a tie: round 4 two-page 0.421 vs 0.395, interval [-0.025, +0.057]; round 6
(215 rows, 29 Nov 2026) 0.326 vs 0.322, interval [-0.017, +0.018]. v2 is not worse and not proven better. The owner decided on 30 Nov 2026
to switch to the new detector since it ties the old one: v2 is the default of `jobcrawl detect` and the MCP `detect_board` / `detect_page`
tools; `--detector v1` stays available ([docs/DETECT.md](DETECT.md)).

* **Status:** done (switched to v2 default 30 Nov 2026 on the owner's call; ties on three hold-outs).

### R4. `sqlite-vec` for similarity

`similar` and MCP `similar_postings` use the optional `sqlite-vec` extension through a rebuildable sidecar index (`jobcrawl vec-index`), with the JS
scan as the fallback ([docs/EMBED.md](EMBED.md), "Acceleration").

* **Done when:** results are identical to brute force on the test corpus (same top-k), a benchmark at 1 million vectors shows the
  speedup, memory stays inside the stage runner's budget, and a missing extension changes nothing but the speed.
* **Status:** done (30 Nov 2026). Identical top-k on a mixed-dtype corpus (`core/tests/vec-index.test.mjs`); 1M x 384 on the NUC: 14.5 s scan vs 1.5 s
  index per query (9.6x warm, 7.5x first pass), top-10 identical on 5 of 5 queries, peak RSS 139 MB; a missing or stale index or extension falls back to
  the scan. `sqlite-vec` is an `optionalDependencies` entry; CI installs it.

### R5. Interfaces frozen and documented

* **Work:** freeze `Source`, `posting/v1` and `delta/v1` (other interfaces stay 0.x-versioned); a compatibility test that a 1.x consumer
  reads a 1.0 store; CONTRIBUTING with the source note (done), the schema reference generated from `schemas/`.
* **Done when:** a contract test pins the frozen interfaces in CI; the changelog states the compatibility promise; a store from 0.2 migrates
  to 1.0 without data loss (`user_version` upgrade test).
* **Status:** done (30 Nov 2026). `core/tests/contract-frozen.test.mjs` pins the schemas (against committed copies), the real writers, the shape of all
  127 sources and the exported names; [docs/SCHEMAS.md](SCHEMAS.md) is generated from `schemas/` (`scripts/gen-schema-docs.mjs`, a test keeps it
  current); `core/tests/store-compat.test.mjs` opens committed 0.1.0 (`user_version` 1, upgraded) and 0.2.0 (`user_version` 2) stores under the
  current code with no row lost; the CHANGELOG has the "Compatibility promise". Remaining at 1.0: re-run the store test with a 1.0 fixture.

### R6. Live crawl hardening

* **Work:** turn the live crawl's egress guard on (`crawl.egress_guard`) after measuring its DNS cost under concurrency; a daemon mode only
  after every routed source honours `ctx.signal`; alert actions for headless runs (webhook, exec, flag file); a container image is
  deliberately out of scope for now.
* **Done when:** the guard is on in the reference deployment for 14 days with no false refusal; the full suite runs a source-abort test per provider family.
* **Status (2026-11-30):**
  * Guard cost measured on the NUC (`bench/ops/egress-dns.mjs`, 400 hosts of the live companies file, concurrency 8): resolution p50 12.7 ms / p95 51 ms
    with a warm resolver cache (the crawl's steady state), p50 503 ms / p95 1.3 s cold; HEAD requests through the guard against plain fetch, arms interleaved:
    p50 -12 ms, p95 -23 ms, 0 refusals, no extra failures. Accepted.
  * `crawl.egress_guard: true` in madenetwork.de `jobcrawl-profile/profile.json` (commit 6c43213862, 2026-11-30 00:13 Berlin). **14-day clock: ends 2026-12-14
    00:13** if no false refusal shows (a refusal of a public host in `~/atlas/logs/cycle/cycle_*.log`: triage `POLICY SsrfError` / "non-public address"); a false
    refusal rolls the profile line back and restarts the clock. An egress-guard refusal is now classed `POLICY` (no breaker, no provider stat).
  * First two guarded cycles (`cycle_2026-11-30_00-14`, `_01-09`): crawl phase 3.4 and 1.7 min, triage classes identical to the cycle before (POLICY 8, all `NoFetchError`),
    0 guard refusals, cycle result OK. Clock keeps running.
  * Source-abort test (`core/tests/source-abort.test.mjs`): all 127 providers, two stall modes (no headers, headers then no body), abort at 150 ms: every source stops
    within 2.5 s and closes its connection; a run through the store leaves no state. It found three faults, fixed: `request()` retried an aborted board with
    backoff sleeps (3 to 17 s after the abort), `sleep` ignored the signal, and `hrmdirect` left an unread body open on its error paths.
  * Alert actions: `core/headless/alerts.mjs`, docs/HEADLESS.md "Alerts" (webhook, exec by argv, flag file; run-failed, breaker-open, guard-refusals).
  * Open: the 14 days; the daemon mode is now allowed by the abort evidence.

### R7. Release and distribution

* **Work:** keep a GitHub release per tag; distribute the package as the release's packed tarball (no npm registry account needed); announce at 1.0.
* **Done when:** `npm install <release tarball URL>` followed by `jobcrawl doctor` works on a clean machine with Node 22.5 or newer.
* **Status (2026-11-30, done except the 1.0 tag):** the `release` workflow runs on every `v*` tag: suite, `npm pack`, install of the packed tarball in
  an empty folder plus `jobcrawl doctor`, then the tarball and its `.sha256` go onto the GitHub release (GITHUB_TOKEN only, no secret). `files` ships
  `cli/ core/ crawler/ schemas/ docs/` and the top-level docs without tests, fixtures or bench (161 files, 0.68 MB packed). `"private": true` stays,
  so nothing reaches npmjs by accident. Decided 2026-11-30: no npm registry for now; it can be added later without changing the package.

## Criteria for the 1.0 tag

1. R1, R3 (decided) and R5 done as above (R4 and R6 may slip to 1.x if they are documented as open).
2. CI green on Linux (Node 22, Python 3.9 and 3.12) for 14 days of pushes; the suite runs offline.
3. The reference deployment (madenetwork.de) runs from the tag with every board on the new path.
4. Every doc in `docs/` matches the code: each CLI flag in `jobcrawl help` appears in its doc, each routing key is in the README table.
5. [SECURITY.md](../SECURITY.md) reviewed against the code; the egress guard on in the live crawl.
6. [CHANGELOG.md](../CHANGELOG.md) has the 1.0 entry with the migration notes.

## After 1.0: board discovery (from the board-discovery benchmark v1)

Benchmark of 2026-11-30: 160 companies from European space-industry lists, ground truth checked by hand (madenetwork.de ESA ecosystem
sweep; rows in the Jobsearch repository, `Research/eval/board_discovery_bench_v1/`). The tools were right on all 6 boards they reported,
but found only 6 of 47 real boards on their own (0.13). Classes 1 and 2 of the misses (website missing from the list, 20; already tracked
under a name variant, 7) and the generic-slug rule are on main (`crawler/resolve-match.mjs`). Still open, with the counts from the 41 missed boards:

* **D1. Careers on a group or other domain (7).** A subsidiary's jobs live on the parent's careers site, or the ATS host is not linked from the
  pages the site scan reads. Work: the ats-resolve site scan follows off-domain career links one more hop; the profiler accepts a link group on a
  related domain (owner or redirect chain) instead of `domain_mismatch` / `link_group_held`. Expected: 3 to 5 of the 7.
* **D2. Own-site job list not recognised (7).** WordPress and Wix pages with 1 to 5 job links. Work: a lower item threshold in the profiler's
  DOM step for small sites, job-word anchors in German, Italian, French, Czech and Spanish (`stellenangebote`, `posizioni aperte`,
  `offres d'emploi`, `volná místa`, `ofertas de empleo`), the browser step for JS-only pages. Expected: 4 to 6 of the 7, few roles each.
* **D3. Home page unreachable for the tools (2).** TLS errors, `www` only, redirect loops across hosts. Work: retry over http and with or without
  `www`, follow cross-host redirects once. Expected: small.
* **D4. A correct careers-page link rejected by the integrating gate (1 in the sample, 6 in the full sweep).** Hash slugs (Paycom, Paycor) and
  names with long legal suffixes. Work: accept a careers-page link when the probed board's own name matches the company, not only the slug;
  more legal forms in `resolve-match.mjs`. Expected: about 6 boards per 3,000 companies.
* **Status 2026-12-01** (jobcrawl `feat/careers-page`): D2 by the `careers_page` provider and the profiler's `page` step; D1 in the profiler
  (careers links onto a related domain, careers subdomains; the ats-resolve site scan itself is unchanged); D3 in the profiler (www/http
  retry; the browser step for JS-only pages stays open). Half-B numbers in the Jobsearch benchmark folder.
* **D5. Throughput.** Workable answers 429 to a few parallel probes and stalled whole runs; fuzzing found a board for about 2 % of companies at
  about 24 requests each. Work: Workable in its own slow lane; skip providers whose slug guess is a common word.

## Not planned

Hosted service, MCP over HTTP, a PyPI wrapper, a container image, bundled anti-blocking measures. Third parties can plug into the
extension points (sources, stages, outputs, the fetch backend); the repository ships none of these first-party.
