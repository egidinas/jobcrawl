# Changelog

Numbered releases start with 0.1.0 (git tag + GitHub release; the packed tarball is attached to the release, nothing goes to the npm registry). Between releases `main` is the running version.
This file groups the history by period, newest first. The commit log has the details of each change.

## Unreleased

- **Python hydration package (`jobcrawl/hydration/`, stdlib only, Python >= 3.9)**: provider adapters (the long tail beyond the JS crawler), the 45-key CanonicalJob exporter `adapters/canonical45.py`, the lossless merger `hydration_merger.py`, incremental state, and the `scale_dedup_v2` modules (`scheduler_pool`, `shard_staging`, `boilerplate`, `cluster_dedup`, `batch_orchestrator`). Python-side metadata lives under `raw.__hydration__` (constant `DEFAULT_META_KEY`); the outbound User-Agent is one constant `USER_AGENT`, overridable with `JOBCRAWL_USER_AGENT`. `tests/hydration/` holds the offline suites and a live JS/Python contract test (`gen_js_contract.mjs` runs this checkout's `crawler/canonical.mjs`; `js_contract.golden.json` is the node-less fallback). New CI job `hydration` (3.9 and 3.12). Attribution in `NOTICE.md`.
- **Place ladder (2026-12-10; docs/PLACES.md)**: every role records the rung that gave its place (`place_source`: field, page, text, model, inferred). Rung 1: the readers keep every place field their system offers (Greenhouse offices, Ashby addresses, Lever allLocations, Personio additionalOffices, Recruitee and Workable locations), raw, first place first; a name the geocoder does not know is kept and flagged (`u`). Rung 2: `crawler/place-backfill.mjs` (and `run.mjs --places`) reads the job's own page or detail endpoint (Workday detail locations and country, JobPosting JSON-LD, microdata, labelled text) under the crawl policy, with a per-cycle budget and a carried-over queue. Rung 3: known place names in title and description (`jobcrawl/geo/ladder.py`, word-boundary phrase index, measured on held-out roles). Rung 5: the dominant site of the employer's placed roles, flagged inferred and probable. **A role now counts for the first place it names**: `geo.compact` emits `p` (one place) and `a` (the others), and `region_of`, `scopes_of` and `classify.scopes.scope_ids` read the first place only (before: any place in Bavaria, or the union of all places).
- **Five providers adopted from kalil0321/ats-scrapers (MIT), 138 -> 143** (`crawler/providers-adopt-a.mjs`, shared helpers `crawler/adopt-util.mjs`, fixtures `crawler/tests/fixtures/adopt-a-*`, attribution in `NOTICE.md`; each verified against a live public board on 2026-12-09):
  - `homerun`: Atom feed `feed.homerun.co/<company>` (open applications left out; a missing company throws); live `dopper` 2 postings, `afix` 2.
  - `hireology`: `api.hireology.com/v2/public/careers/<tenant>`, paged to the count (a repeated or early-empty page throws); live `1sthonda` 4.
  - `isolvedhire`: isolved Hire (`<tenant>.isolvedhire.com`, ApplicantPro platform) domain id + `/core/jobs/<id>`; live `andpizza` 60.
  - `clearcompany`: `apply.clearcompany.com/<site>` site id + `careers-api.clearcompany.com`, 0-based pages to `totalCount`; live `1aautoinc` 11.
  - `keka`: `<tenant>.keka.com/careers[/<portal>]` identifier + `/careers/api/embedjobs/<portal>/active/<id>`; live `7edge.keka.com` 1.
  - Recruiterbox is not added: `trakstar` already reads it. Not shipped: see the PR description.
- **Escalating per-host hold** (`crawler/hostbackoff.mjs`, from freehire's `hostbackoff.go`): a host that refuses with 429/503 and no Retry-After is held 30 s (429) / 10 s (503), doubled up to 4x for each refusal after the previous hold ran out; refusals of one burst count once; a served response resets it. jobcrawl's per-host cooldown and Crawl-delay slot pacing (`policy.mjs`) already covered the rest of freehire's pacer.
- **Mass read failure guard** (`massReadFailure` in `crawler/relevance.mjs`, idea from jobseek): a cycle in which at least 5 boards and 40% of them failed to read leaves every probation state unchanged.
- **Review round (CodeRabbit, PR 24)**: Homerun entries with attributes or a namespace prefix are parsed (an unrecognized entry start throws); a malformed row throws `<id>: unreadable job row` in all five readers (deliberately dropped rows stay skipped); `walkPages` throws on an invalid, zero-with-rows or shrinking total and returns only when the rows equal the total; descriptions are mapped; breaker-skipped boards leave the mass-failure ratio; owned boards honour the gate; the back-off state resets with the policy state; the provider-null Homerun fingerprint row is gone (it hid the provider).
- **Fingerprint rows**: the nine rows added on 2026-12-09 had lost the backslashes of their regexes (`[w-]` for `[\w-]`); restored.

- **Nine providers from the Nordic/German engineering-employer discovery rounds (2026-12)** (`crawler/providers-fw-nordic-a.mjs`, `-b.mjs`, `-c.mjs`; fixtures in `crawler/tests/fixtures/fw-nordic-*`; registry 129 -> 138, one fingerprint row each, `talentlink` moves from reader-less to a provider):
  - `hrmanager`: HR Manager (hr-manager.net) JobPortal API `PositionList/json`; slug = customer alias (`olofsfors_tr`), also read from `?customer=` on a `/vacancies/` link.
  - `talentech`: Talentech career sites; slug = board path on jobs.talentech.com (`elcarenordic`) or `feed:<tenant-uuid>[:<domain-uuid>]` for the careersites-api feed.
  - `talentlink`: Lumesse TalentLink front-office REST (guest login); slug = `<host>.recruitmentplatform.com|<SITEID>` (`emea3.recruitmentplatform.com|Q4GFK026203F3VBQB7VV4F6SL`), or a tenant `index.html` URL.
  - `dover_slug`: Dover careers pages by company slug (`jobs.dover.com/<slug>`, `app.dover.com/jobs/<slug>`; `avigna`), through the slug-to-board-id lookup.
  - `jobylon_embed`: Jobylon embed widget (cdn.jobylon.com embed script, emp.jobylon.com); slug = `companies/<n>` or `company-groups/<n>` (`companies/3156`).
  - `recman`: Recman career sites via sitemap plus one page per job (`max_jobs` caps the requests); slug = host (`mkmanning.recman.io`).
  - `yobber`: Yobber (Sweden) company boards through the public client config of the site; slug = company slug (`ica-maxi-stormarknad-lulea`).
  - `verismo`: Verismo (Croatia) `/jobs` list page; slug = subdomain (`rmsswe`).
  - `ripplehire`: RippleHire career sites; slug = `<tenant>:<token>` (`ltimindtree:xviyQvbnyYZdGtozXoNm`, `max_pages` caps the read).
  Fixtures: recorded for hrmanager, talentech, jobylon_embed, recman, yobber, ripplehire; synthetic (robots.txt disallows the endpoint) for talentlink, dover_slug, verismo.
- **Teamtailor detection fix**: the login hosts `app.teamtailor.com` and `tt.teamtailor.com` are no tenant and no longer resolve to a Teamtailor board slug.
- **Shared careers words with Nordic forms** (`crawler/career-words.mjs`): one list (karriär, ledige tjänster, rekruttering, jobb, stillinger, ...) used by `ats-resolve`'s site scan and by `careers-page.mjs`.
- **ats-resolve lists the employer's own careers page**: a careers page whose extractor (`careers-page.mjs`) reads at least 3 postings becomes a `careers_page` entry in the results.
- **jobs2web RMK map**: a SAP jobs2web (RMK) site now carries the link to its SuccessFactors origin.
- **ats-resolve exits after writing its results** instead of waiting for open handles.
- **ats-resolve finds branded SuccessFactors boards** (careers.dachser.com, jobs.tuigroup.com): a page that runs the RMK `j2w` scripts
  from `rmkcdn` is the board (provider `successfactors`, slug = its origin; `isRmkPage` in `providers-fw-nordic-c.mjs`). The site scan
  also reads `careers.<domain>` and `jobs.<domain>` and follows careers./jobs. subdomain links first. On a 168-company holdout with
  hidden known boards (site scan only), a board was found for 38.1% of the companies instead of 25.6% (21 gained, 0 lost); the
  known board itself for 23.2% instead of 16.7% (SuccessFactors 0 -> 7 of 28).
- **ats-resolve site-scan cache is versioned** (`SITE_SCAN_VERSION`): misses were cached as `[]` forever, so companies scanned
  before a detector change were never read again. A version bump drops the cached scans once.

- **Places map: shared borders, finer core, key outlines, lakes** (`jobcrawl/map/geomap.py`, `geo_base.py`, `water.json`, `scripts/build_water_data.py`, tests `tests/test_geomap_borders.py`).
  The shared place module's county file (`levels_l3.json`) is simplified county by county, so neighbouring districts no longer shared border vertices and the
  map showed thin wedges between them (the overlay counties were additionally simplified ring by ring). Counties now come from the BKG's VG250 outlines
  (`geo_base.load_vg250`; GISCO 1:1M where VG250 is unavailable), which share every border vertex; the districts and the overlay counties go through one
  `weld_rings` call, so a border between two areas is one polyline used by both and triple points stay. Arcs of the Munich planning region and of Augsburg,
  Nuremberg and Ingolstadt use a finer tolerance (`CORE_FINE`), the neighbours share those arcs. Output rows of the city of Munich, the Munich county, Augsburg,
  Nuremberg and Ingolstadt carry `"key": 1`. New output key `lakes` (named polygons with rank and km2, own layer) and, in the Bavaria scope, the small rivers
  (Isar, Amper, Wuerm, Loisach, Lech, Regnitz, Altmuehl, Mangfall; ranks 9 to 12). Sources: Natural Earth (public domain), OpenStreetMap (ODbL, credit
  "(c) OpenStreetMap contributors"), BKG VG250 (dl-de/by-2-0, "(c) BKG"); recorded in the scope file's `water_source`.

- **paginated_list `json_from_html`** (`crawler/providers-generic.mjs`): a JSON list embedded in a server-rendered page, `"next_data"` (Next.js `__NEXT_DATA__`) or a regex with one capture group. Reads Ectro Space's careers page (79 roles). WordPress REST job lists (`wp-json/wp/v2/job-listings`) and server-rendered HTML lists already fit `paginated_list`; tests in `crawler/tests/provider-readers-20261202.test.mjs`.
- **Policy: Dayforce `/api/auth/csrf`** (`crawler/policy.mjs`): the anonymous anti-forgery token endpoint of jobs.dayforcehcm.com is not a login page; the Dayforce reader was refused before its first request.

- **Data licence** (`LICENSE-DATA`, README "Data licence"): the MADE taxonomy (57 board functions), the title-word classifier data and the made-ext
  extensions in `packs/atlas/data/` are CC BY 4.0, listed file by file, with the attribution line "MADE in Bavaria taxonomy (MADE Atlas,
  madenetwork.de contributors), CC BY 4.0". The code licence (MIT) is unchanged. The data files themselves are unchanged (their sha256 pins hold);
  the licence travels in `packs/atlas/pack.json` (`licence`, `attribution`) and the two LICENSE-DATA files.
- **JSON-LD pay and contract type** (`jsonLdMeta`, `crawler/providers-generic.mjs`): a JobPosting's `baseSalary` (currency, min/max or value, unit YEAR/MONTH/WEEK/HOUR),
  `employmentType` and `jobLocationType: TELECOMMUTE` become the role's board metadata (`job.meta.salary` as `"EUR 70000 85000 year"`, `employment`, `workplace`), the same
  shape the ATS providers give. Pay that the markup does not state clearly (no currency or unit, a day rate, min above max, a non-numeric value) is left out.

- **Own-site careers pages** (`careers_page`, `crawler/careers-page.mjs`): a company's own careers page read structurally every cycle:
  schema.org JobPosting JSON-LD and microdata, job arrays in embedded JSON (script blobs, HTML-escaped `data-*` / Inertia `data-page`
  attributes), posting links titled by their own text or the heading they sit under (root-level detail slugs too), and postings written
  on the page under an open-positions heading (stable `#fragment` URLs, the text under the heading as description). Lists of one or two
  roles count when they are roles (person nouns or a gender marker, 13 languages) on a careers page; anything else is "no list".
  The profiler pins the verified extractor in the entry (`method`).
- **Profiler discovery that does not give up**: a website from the company name when the input has none, the home page retried over
  www/http, careers links onto a related domain (it links back to the company or names it), the sitemap's careers page, common paths by
  language and careers subdomains, on `DISCOVERY_EXTRA` requests above the site budget; new cascade step `page`.
- Recruitee boards on the employer's own host are recognised (markup, slug = origin).

## 0.3.0 (2026-11-30): the new path owns the crawl

Install: `npm install github:egidinas/jobcrawl#v0.3.0` (Node 22.5+). No store change from 0.2 (`user_version` 2); new routing keys are
ignored by older code.

- **Strangler-fig end state**: `routing.json` `default: new`, provider routes `new`, `wide_new: off|eligible|baseline` (ledger eligibility
  recomputed from parity records with cadence-aware windows); per-board fallback to the legacy rule, kill switch on top.
- **Own path** (`own_boards`, `own_armed`): the new path reads each owned board itself and writes the legacy-format outputs through
  `core/legacy/` (writer, board-processor, replay); live in the reference deployment since 30 Nov 00:44 UTC with identical history rows.
- **Detector v2 is the default** (three frozen hold-outs tie; `--detector v1` remains).
- **Providers**: 127 with fixture tests incl. the unreadable-board-throws case (62 providers now refuse a maintenance page instead of
  returning an empty success); `docs/PROVIDERS.md` with ledger parity; `jobcrawl smoke` nightly status.
- **Similarity**: optional `sqlite-vec` sidecar index (identical top-k, ~9.6x at 1M vectors), JS scan fallback.
- **Frozen interfaces**: `Source`, `posting/v1`, `delta/v1` pinned by a contract test; `docs/SCHEMAS.md` generated; 0.1/0.2 stores migrate.
- **Hardening**: egress guard on in the reference deployment; source-abort test over all providers (3 abort faults fixed); alert actions
  (webhook, exec, flag file); raw capture indexes unstored answers; producer stamp = package version.
- **Docs**: README rewrite, ROADMAP to 1.0, CONTRIBUTING, SECURITY, RELEASING; CI green on Linux.

### Detail (was Unreleased)

Changes since 0.2.0, grouped by area (the commit log has the detail). Targeted for 0.3.0.

### Routing and the strangler fig
- **Wide routes** (`routing.json` `wide_new`: `off` (default), `eligible`, `baseline`): a `new` that comes from a provider route or from the
  default is taken by the authority path only when the ledger says so (eligibility recomputed from the parity records, never the stored
  flag) or when the board has a shadow state; a board that is not taken falls back to the legacy rule, counted, and keeps shadowing.
- **Ledger**: the age limit of parity records follows the board's cadence (weekly boards could never become eligible).
- **Own authority** (`own_boards`, `own_armed`; NOT armed by default, unarmed output is byte-identical): the live crawl reads an owned board
  with `core/run-board.mjs` and applies the per-board step with `core/legacy/board-processor.mjs`; `"*"` and listed boards follow the route
  the authority takes (pins and wide routes). The cycle-wide writers stay in `crawl.mjs`. `ops/own-arm` arms it after the first green
  own-shadow cycles and disarms it on a red one.
- **Own shadow** (`core/legacy/`): a replay of a captured cycle through the own path, compared output by output with the legacy files
  (per-transition counts, lifecycle lines, `title-released.tsv`, EURES lane answers, budget-cut pages, redirects followed hop by hop,
  conditional-cache 304 lines, synthetic 404 for a request the capture lacks, a rotated triage log).

### Hardening and release prep (R6, R7)
- **Egress guard on in the reference deployment** (`crawl.egress_guard`): measured first with `bench/ops/egress-dns.mjs` (no added latency at the crawl's
  concurrency, no refusals on 400 live hosts). A guard refusal (`SsrfError`) is classed `POLICY`: it never feeds the breaker or the provider stats.
- **Source-abort test** for every provider (`core/tests/source-abort.test.mjs`). Fixes it found: a board whose abort fired was still retried with
  backoff sleeps in `request()` (up to 17 s late); pauses (`sleep`) now end at once on the ambient signal; `hrmdirect` cancels the body on its error paths.
- **Alert actions for headless runs** (`alerts` in the profile or `--alerts <file>`): webhook (POST JSON), exec (argv, no shell), flag file, on
  `run-failed`, `breaker-open` and `guard-refusals`; a failing action never changes the exit code. Failed `board` log lines now carry `error`. docs/HEADLESS.md.
- **npm-ready package** (still `private` until 1.0): `files` without tests and bench (1.4 MB to 0.68 MB packed), `publishConfig` provenance, `prepublishOnly`,
  `release.yml` on `v1.*` tags, docs/RELEASING.md.

### Crawl and capture
- **Raw capture** records answers it does not store (error status, redirect with `Location`, binary) and failed requests, without a body
  (`nobody: true`); readers of bodies skip lines without `sha256`.
- **Shadow hook** cost per board 52 to 30 ms (lease WAL `synchronous=NORMAL`, `state.prev.json` by hard link).
- **`paginated_list`**: `url_from: "anchor"` for on-page jobs without their own URL (tabs, accordions).

### Packs and licences
- **atlas pack 0.1.2: data licence** (owner decision 2026-11-29): the pack's data files (57 board functions, title-word function model, made-ext
  TTL files) are licensed CC BY 4.0, code stays MIT; `packs/atlas/LICENSE-DATA` added. New digest
  `sha256:d2ccce86b867c8381764ca95ab1c68c6d230cf0a203543af5e9ad1aeee68e3bb`; re-pin `atlas@0.1.2` in your `packs.lock.json`.

### Interfaces frozen (R5) and the compatibility promise
- **Frozen for 1.x:** `Source` (the provider shape of `crawler/providers.mjs`), `posting/v1` and `delta/v1`. `core/tests/contract-frozen.test.mjs` pins
  them in CI: both schemas against committed copies (only new OPTIONAL properties are allowed; no new required field, no removed or retyped
  property, no changed enum, const or pattern), the real writers (`applyRun`, `toPosting`) against goldens and the frozen schemas, the shape of every
  registry source, the run result `readBoard` builds around a source, and the exported names of the modules a consumer imports.
- **Schema reference** [docs/SCHEMAS.md](docs/SCHEMAS.md), generated from `schemas/` by `scripts/gen-schema-docs.mjs` (a test fails while it is stale).
- **Store migration test** (`core/tests/store-compat.test.mjs`): committed fixtures written by the 0.1.0 (`user_version` 1) and 0.2.0 (`user_version` 2)
  code open under the current code, upgrade `user_version`, keep every row of every table byte for byte, and keep working (ids and board sequence
  continue, a takedown stays a takedown, read-only open). A store newer than the code is refused.
- **Compatibility promise.** For every 1.x release:
  1. **Data contracts.** A consumer written against `posting/v1`, `delta/v1` or the `Source` shape keeps working. Changes to them only add
     optional properties; consumers must ignore properties they do not know. A break is a new version (`posting/v2`, `delta/v2`) written
     beside the old one, never in its place.
  2. **Posting ids.** The id of a posting (`ID_VERSION` `jc1`) is computed the same way, so ids stored by a consumer keep matching.
  3. **Imports.** The entry points `core/id`, `core/delta`, `core/schema`, `core/run-board` and `core/store-sqlite` stay in the package
     `exports` map with the names they export today; new exports may be added.
  4. **Stores.** A SQLite store written by any 0.x or 1.x release opens in every later release. `PRAGMA user_version` is upgraded on the
     first open, which is the only migration; data is never dropped or rewritten. A store newer than the running code is refused with a clear
     error, never opened half-way.
  5. **Runtime.** Node 22.5 or newer is enough for all of 1.x.
  6. **Everything else may change in a minor release**, with a changelog entry and, where something is removed, a deprecation note one
     minor release before: the other schemas, CLI flags and output text, MCP tool arguments, the stage and pack contracts, routing and
     `core/legacy`, and the provider list (providers are added, and retired when a source goes away).

  Points 1 to 3 are checked in CI by `core/tests/contract-frozen.test.mjs`, point 4 by `core/tests/store-compat.test.mjs`. Breaking any of
  points 1 to 5 means 2.0.

### Similarity index (R4)
- **sqlite-vec acceleration** (optional, never required): `jobcrawl vec-index --data <dir>` builds or updates `<data>/vec-index.sqlite`, a rebuildable
  sidecar cache with one vec0 table per stage, model and dimension (incremental: added, changed and removed vectors only; `--status`, `--rebuild`).
  `jobcrawl similar` and MCP `similar_postings` use it when a fresh index exists and fall back to the JS scan otherwise (no extension, no index, stale
  index, Matryoshka `dims`, `--accel off`); candidates come from the index and are rescored exactly from the stored vectors, so ids, order and scores
  equal the scan's. The extension is found through `JOBCRAWL_SQLITE_VEC`, the npm `optionalDependencies` package `sqlite-vec`, or common library
  folders. A takedown (`purge`) deletes the sidecar, so no purged vector stays on disk. New narrow index `vectors_sm` on the vectors table (the
  staleness check must not read the blobs). Numbers at 1M vectors: docs/EMBED.md. Tests: `core/tests/vec-index.test.mjs`; benchmark `bench/vec-bench.mjs`.

### Detection
- **Detector v2 is the default** (owner decision 30 Nov 2026: v2 ties v1 on the hold-outs of rounds 2, 4 and 6): `jobcrawl detect`, `jobcrawl mcp` and
  the MCP `detect_board` / `detect_page` tools use v2 unless `--detector v1` (MCP option `detector: 'v1'`). `detect_board` answers now always carry `detector`.
  `detect --json` keeps its `hits` list (now with `confidence`, `kind` and v2 evidence) and adds `detector`, `candidates` and `fetched`.
- **Detector v2, round 6** (fresh frozen hold-out, 215 rows, protocol before any page was fetched): two-page macro-F1 v1 0.322, v2 0.326, gap
  95 % [-0.017, +0.018]. The rule (lower bound above 0, no major with 10 or more rows dropping beyond noise) is not met: **v1 stays the default**
  (docs/DETECT.md, `bench/detect/split-v6.meta.json`).

### Provider coverage and smoke (R2)
- **Fixtures for all 127 providers** (`crawler/tests/fixtures/providers/<id>.json.gz`, tapes of one public board each, recorded by `scripts/record_provider_fixtures.mjs`:
  robots.txt strict, the crawler's User-Agent, about one request a second, no credentials; trimmed to a few postings) read through `core/run-board.mjs`
  with no network (`crawler/tests/provider-fixtures.test.mjs`). 103 are recordings (11 of them from the live crawl's saved answers, `scripts/tape_from_raw.mjs`); 24 are synthetic with an explicit reason (robots.txt disallows the
  endpoint, WAF or login wall, API key, no board with postings). `scripts/provider_coverage.mjs` lists the gaps.
- **An unreadable board throws**: the same test serves a 200 HTML maintenance page for every request; the read must fail. 62 providers returned an empty
  list as success and now check the platform's markup first (`crawler/parse-guard.mjs`); a genuine empty board still reads `[]`.
- **Provider table** `docs/PROVIDERS.md` (generated by `scripts/providers_doc.mjs`, test that it is current): fixture status and ledger parity verdict per
  provider (`docs/provider-ledger.json`, a snapshot of the live ledger by `scripts/ledger_snapshot.mjs`).
- **`jobcrawl smoke`** (`crawler/smoke.mjs`, `crawler/smoke-boards.json`, `docs/PROVIDER_SMOKE.md`): one public board per provider, polite, a status JSON per
  provider (healthy, flaky, degraded; 3 failures demote, 3 passes promote) with history; systemd user unit and timer examples in `examples/systemd/`.

### Compatibility notes
- **Producer stamp**: `delta/v1` events and envelopes now carry `producer` / `jcproducer` = `@egidinas/jobcrawl@<package.json version>` (was the
  fixed literal `@egidinas/jobcrawl@0.0.0-phase0`; `0.0.0-unknown` if package.json is not beside the code). Consumers keyed on the old literal must
  accept any version (the schemas only require a string). The count of providers in README, ROADMAP and DETECT.md is checked against the registry
  by `core/tests/doc-counts.test.mjs` (127; DETECT.md said 124).

### Docs, project files and CI
- README rewritten (what it is, quickstart, architecture diagram, routing and strangler-fig status, a table of every doc);
  new [docs/ROADMAP.md](docs/ROADMAP.md) to 1.0, [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), issue and pull request templates.
- CI: the authority test compares `sitemap-cache-*.json` with sorted keys (its key order is a write race of concurrent detail fetches and
  made the Linux run flaky); `make test` runs the core tests too.

## 0.2.0 (2026-11-29): enrichment, embeddings, packs, LLM hooks, takedown

Install: `npm install github:egidinas/jobcrawl#v0.2.0` (Node 22). Everything new is opt-in; the legacy crawl is unchanged. The store
moves to `user_version` 2 on first open (purge tables); older jobcrawl versions refuse a v2 store.

- **Takedown and retention** (2B.5): `jobcrawl purge` (tombstones block re-admission), `jobcrawl compact` with `retention.closed_days`
  / `retention.events_days` (default off), expired bookmarks fail loudly (docs/PURGE.md).
- **Stages** (2B.1): one Stage contract, out-of-process runner with per-stage timeouts and crash resume, cache keys over upstream keys,
  declared inputs and corpus version, argv-only exec adapter (docs/STAGES.md).
- **Embeddings** (2B.2): `embed` stage (http or persistent exec backend), vectors f32/f16/int8 with Matryoshka truncation, `jobcrawl
  similar` and MCP `similar_postings` (docs/EMBED.md).
- **Packs** (2B.4): pack format with externally pinned digests (`packs.lock.json`); the `atlas` pack (board functions, encoder preset,
  atlasdb outbox with lineage) (docs/PACKS.md, docs/ATLAS_PACK.md).
- **LLM hooks** (2B.3): localhost-default client with budgets and recorded verdicts, `extract` with verbatim evidence, `propose-config`
  behind deterministic checks and the crawl policy; proposals are never applied automatically (docs/LLM_HOOKS.md).
- **Detection**: round 4/5 benchmarks and recall fixes; v1 stays the default until a fresh hold-out win (docs/DETECT.md).
- **Shadow routing**: shadow + same-fetch ledger for ashby, lever, personio, teamtailor.
- **Not yet**: npm publication (after 1.0), detector v2 as default, sqlite-vec acceleration (the last two landed after 0.2.0, see Unreleased).

### Detail (was Unreleased)

- **LLM hooks with guardrails (row 2B.3; nothing runs by default; docs/LLM_HOOKS.md)**: an OpenAI-compatible chat client (`core/ai/llm.mjs`,
  zero dependencies, the model is always an external endpoint): loopback only by default, a non-loopback endpoint only with `allowRemote`
  (`--llm-allow-remote`) and then the fetch guard's address rules (LAN needs `allowPrivate` too, link-local/metadata never), the name resolved
  before every request, redirects refused, no token over cleartext to a remote host, the token from a named environment variable and never
  logged; a circuit after endpoint-down. `callHook` (`core/ai/hook.mjs`): request hash, recorded verdicts first, budgets per board and global
  (calls and tokens per UTC day, reserved in a committed transaction before the call, failed calls counted), modes auto/replay/live/off,
  every outcome audited; a degrade never throws. Ledger tables `llm_budget`, `llm_verdicts`, `llm_audit` in the store file, created on first
  use: store `user_version` stays 2; purge and `compact --closed-days` remove recorded responses (they can quote posting text). Untrusted text
  (`core/ai/untrusted.mjs`): comments, scripts and hidden elements (markup, inline CSS, hiding classes) stripped, invisible characters removed,
  one delimited data block per call whose marker the content cannot forge. New built-in stage **`extract`**: model fields kept only with a
  verbatim evidence span found in the cleaned text the model saw and tied to the value (strings inside the span, numbers as digits, enum
  keywords); a degrade is a skip (retried by the next pass, never a failure). **`propose-config`** (`jobcrawl llm propose-config`, MCP
  `propose_config` behind `--allow-crawl`, model only with `--llm`): page through the egress guard, detector v2 first, then the model, whose
  links must be visible same-site links (the config is built by the profiler's code) and whose ATS tenant must be referenced by the page;
  every candidate passes shape (allowlist, no request options, same site), a guarded dry-run and structural checks (>= 3 items, same site or
  known ATS host, common URL pattern, no navigation links, job-like titles); a replay re-runs the checks; the output is a proposal file, never
  applied to companies.json. MCP marks model-derived fields (`llm_derived`, untrusted). `jobcrawl llm status|verdicts export|import`.
  `core/fetch/guard.mjs` exports `baseFetch()` (the fetch under the installed guard, for the loopback-only LLM client); the stage runner passes
  `storeFile` in the stage ctx. Tests with a local fake endpoint, injection fixtures and a JSONL replay fixture (`core/tests/llm-hooks.test.mjs`).
  Coordinator follow-up: propose-config requests (page, hops, robots.txt, dry-run) pass the crawl policy (`crawler/policy.mjs`) over the
  egress guard, like a crawl; `--profile` brings robots mode, per-host modes and opt-outs; a robots-disallowed list URL fails the proposal in
  either mode. A skip may carry `transient: true` (extract's fallback); `stage_outputs` gains `input_hash` (ALTER TABLE on first use, store
  `user_version` stays 2); the outbox retracts on a transient skip only when the inputs changed, so a version bump with a fallback keeps the
  sent value until a successful run replaces it.
- **Packs and the atlas pack (row 2B.4; nothing runs by default; docs/PACKS.md, docs/ATLAS_PACK.md)**: a pack is a folder or tarball with
  `pack.json` (name, version, licence, attribution, stages, sinks, sha256 and size of every file); its digest is the sha256 of the `pack.json` bytes.
  `jobcrawl packs build|digest|install|verify|list`: install only when the consumer's `packs.lock.json` pins `name@version` to that digest
  (`--pin` writes a missing pin, never changes one); a strict zero-dependency tar reader (no links, `..`, absolute paths) and a deterministic
  writer. Stage refs `{ "pack": "atlas@0.1.1", "stage": ... }`: the loader verifies the pack (every file re-hashed, every run) before importing any
  of its code; the runner refuses a stage whose pack (or declared `packs`) does not verify, with its dependents, runs the others, holds the
  cursor and exits 2 (closes 2B.1 open question 7). The **atlas pack** holds MADE's 57 board functions and made-ext (the core stages carry none of it):
  `board_function` (the board's title-only function model, golden-tested: exact function / second function / confidence agreement with
  `jobcrawl/classify/functions.py` on 53,344 of 53,344 public catalogue titles, 120 committed), `embed_atlas` (encoder preset) and the
  `atlasdb` outbox sink (a post-commit exporter, not a stage: it reads committed outputs only). The embed `http` backend gains `"format": "atlas"` (exactly `{texts, dim, kind}`, at most 32 texts and 256 KiB per request,
  `model_id` and `dim` checked; the default format is unchanged). New `jobcrawl outbox run|status` (`core/stages/outbox.mjs`): committed stage
  values and vectors of added or changed postings as NDJSON with posting id, stage@version, cache key, basis and generation; at least once
  (`row_id`), one file per ~5,000 rows committed as it goes (bounded memory; `bench/outbox-rss.mjs`); a purge scrubs the sink's files and sends a delete by hash. `examples/systemd/jobcrawl-stages.service` runs the stage runner with
  `--max-old-space-size=32 --max-semi-space-size=1` as node arguments. New tables (`outbox_emitted`, `outbox_deletes`) are created on first use:
  store `user_version` stays 2.
  atlas@0.1.1 (coordinator answers): `embed_atlas` model `ax_b03` (the live service's model_id), no revision in the pack (the deployment sets it),
  bearer key from an environment variable named by `http.authEnv` (EnvironmentFile in the example unit); data files' licence "not declared (all
  rights reserved) until the owner decides", code MIT; refuse + hold cursor + exit 2 kept and documented as a change to §3.10; `held_out` stays
  null (the importer decides); the outbox sends a retraction delete (`{op: "delete", posting_id_sha256, stage, cache_key}`) when a stage later
  skips a posting whose value it had sent (embed: its vector removed).
- **Embed stage, persistent exec, vector storage (row 2B.2; SQLite store, nothing runs by default; docs/EMBED.md)**: `embed` is a built-in stage with two
  pluggable backends, both outside the core process (no in-process ONNX): `http` (POST batches to a configured encoder endpoint; token from a named
  environment variable, never logged or stored; retries, no redirects) and `exec` (a persistent program speaking JSON lines; a reference script and
  configs in `examples/embed/`). `model@revision` is in every cache key (a model change re-embeds everything, a changed title or description only that
  posting). The exec adapter gained a **persistent mode** (`persistent: true`, class `ExecProcess`): one long-lived child per stage per run, request
  ids, restart on crash, per-request timeout (+ a first-request start-up allowance), restart-storm limit, same argv-only / env-allowlist / scrubbing
  rules. Vectors live in a new `vectors` table (f32, f16 or int8 with a per-vector scale, Matryoshka-truncatable on read), written in the stage's
  checkpoint transaction, removed by `purge` (registered with `purgeHooks`) and **kept** by `compact --closed-days` (a vector is not text). New
  `jobcrawl similar --id` and a read-only MCP tool `similar_postings`: streamed brute-force cosine. Store `user_version` stays 2 (tables created on first
  use). `bench/embed-rss.mjs` measures the runner's memory.
- **Enrichment stage contract and runner (row 2B.1; SQLite store, nothing runs by default; docs/STAGES.md)**: one `Stage` interface (the
  design's Enricher and Stage merged): id, version, declared inputs, deps, corpus dependence, packs/model, basis, optional output schema. The
  runner computes the cache key (stage id+version, upstream stage keys, packs, model, corpus version where declared, hash of the declared
  inputs), so a version bump re-runs only that stage and its dependents and a corpus bump only corpus-dependent ones. `jobcrawl stages
  list|run|status`: reads the resolved stream from a consumer cursor (or `--all` over every current posting), runs stages in a worker process
  (a throwing, hanging or exiting stage fails its postings, never the runner; per-stage timeout), one short checkpoint transaction per batch
  (crash/resume), outputs in `stage_outputs` with provenance `stage@version`; purge removes them. `exec` stages run external programs with
  argv only (no shell), JSON lines over stdin/stdout, an environment allowlist and scrubbed stderr. Reference stages: built-in `title_norm`.
  New tables are created on first use; the store schema version stays 2. `compact --closed-days` drops text-bearing stage outputs
  (`textOutput`, default on for exec stages) of closed postings; a dead same-host lease holder is taken over at once; `core/stages` is
  exported.
- **Takedown, retention, compaction (row 2B.5; SQLite store, nothing runs by default; docs/PURGE.md)**: `jobcrawl purge --url|--id|--board
  [--reason] [--dry-run]` removes a posting from the posting rows, stored text, ids/aliases, event bodies and resolver rows (so from every output and
  the search index), leaves a content-free tombstone (hashes, time, reason) that suppresses re-admission unless `run --allow-readmit`, and appends a
  `purged` delta event so bookmarked consumers see the removal. `jobcrawl compact` applies `retention.closed_days` (text of old closed postings) and
  `retention.events_days` (old events into a baseline: an older bookmark gets `BOOKMARK_EXPIRED`, never a silent gap), then vacuums and reports bytes
  before/after. Schema version 2 (tables `purged`, `store_meta`; new stores use incremental auto-vacuum). Vector-store hook: `purgeHooks` (2B.2).

## 0.1.0 (2026-11-28): first release of the multitool core

Install: `npm install github:egidinas/jobcrawl#v0.1.0` (Node 22). The legacy crawl (`crawler/`) runs as before; everything new is
opt-in and off by default on the legacy path.

- **Engine**: per-board state + delta (posting/v1, delta/v1), strangler-fig façade with kill switch, SQLite store (global `event_id`,
  consumer bookmarks, stored ids + aliases, posting text/excerpts), resolver (resolved/v1), `run --due` per-board cadence with shared
  host slots, cooldowns and breaker.
- **Headless**: `jobcrawl run` with documented exit codes, JSON-lines logs, `/health` + metrics, systemd examples (docs/HEADLESS.md).
- **Outputs**: snapshot NDJSON, JSON Feed 1.1, RSS 2.0 with a field allowlist (private fields refused) (docs/OUTPUTS.md).
- **AI**: read-only MCP server (docs/MCP.md); egress guard against private targets on every new path.
- **Detection**: detector v2 as data (`core/detect/fingerprints.json`, 125+ providers), opt-in `--detector v2` (docs/DETECT.md).
- **Providers**: 124 sources incl. hrlab (rewritten), ApplicantPro, WeRecruit, CandidatePortal.
- **Not yet**: enrichment/embedding hooks (0.2), npm publication (after 1.0), detector v2 as default (needs a fresh hold-out win).

## 2026-11-28: MCP server (row 2A.4, branch feat/mcp-2a4)

- **`jobcrawl mcp --data <dir> [--store] [--allow-crawl]`** (`core/mcp/`, docs/MCP.md): a read-only MCP server over stdio, no dependency.
  Revision 2026-07-28 plus the legacy `initialize` handshake. Tools: `detect_board` (offline), `get_delta`, `search_postings` (in-memory
  FTS5), `explain_board_health`. Output is cleaned of invisible characters, marked `untrusted`, capped, and built from the field
  allowlist. `--allow-crawl` adds `detect_page` behind the egress guard (private targets refused) and unsupported stubs.

## 2026-11-28: resolver job (row 1.4, branch feat/resolver-1-4; default off)

- **Resolver** (`core/resolve/`): the cross-board logic of the legacy cycle (crosslist dups and the direct-over-aggregator swap, admission
  with its 48 h hold, the protected employer set, the 3-day sweep and `unknown`) as one consumer of the SQLite store's event log. It keeps a
  member per (board, posting id) and a group per posting id, and writes the **resolved/v1** stream (`schemas/resolved-v1.schema.json`,
  its own `seq`). Legacy modules are imported unchanged (`crawler/crosslist.mjs`, `relevance.mjs`); admission is checked against
  `crawler/admission.mjs` by a differential test.
- **Lease + checkpoints**: one lease row (board `*`, token-fenced); per batch one `BEGIN IMMEDIATE` commit of members, groups, resolved
  records, derived set and bookmark (compare-and-swap), so a crash resumes with no double records. Records are applied by global
  `event_id` only (seq-null `refreshed` records included). A store with imported boards starts from a silent baseline epoch.
- **CLI**: `jobcrawl resolve --data <dir> [--store sqlite] [--profile <dir> | --companies <file>] [--legacy-data <dir>] [--rules legacy|lifecycle]`,
  `jobcrawl resolved` (stream, `--groups`, `--derived`), `jobcrawl run --resolve` (opt-in). JSON stores are refused (exit 2).
- **Replay acceptance**: `scripts/resolver-replay.mjs` replays a copy of the legacy history through the per-board path and compares dup,
  admission and protected-set verdicts with the legacy files.
- `SqliteStore.withTransaction / readTransaction` (additive seam).

## 2026-11-28: SQLite state store (row 1.1, branch feat/store-sqlite-1-1; JSON stays the default)

- **SQLite backend** (`core/state/sqlite-store.mjs`, one `<data>/store.sqlite`): WAL, `busy_timeout` set first, `synchronous=FULL`, every
  write one `BEGIN IMMEDIATE` transaction. A run (state, postings, events, new ids) commits atomically; a writer whose base seq moved gets
  a StateError and writes nothing. Backend errors surface as StateError (exit 4), never as a board failure.
- **Global `event_id`** over all boards (commit order) beside the per-board `seq`; `events({ after, limit })`, named consumer bookmarks
  (`bookmarkGet/Set`, `jobcrawl bookmark`), `feed --store sqlite --after <id> | --consumer <name> [--commit]`. Snapshot changes that have no
  delta event (URL variant, description hash filled in, baseline row refreshed) are logged as `refreshed` records (event_id, seq null), so a
  snapshot plus the records after its `event_id` equals the later snapshot (last_seen excluded).
- **Ids as stored facts** (`ids` + `id_alias`): assigned at first sight, kept across a change of the key rule.
- **Shared host slots, cooldowns and a time-window breaker** in the store (API only; the live crawl's policy is not wired to them).
- **One interface, two backends** (`core/state/store.mjs`); `jobcrawl run|snapshot|feed --store json|sqlite` (default json; `JOBCRAWL_STORE`).
  A folder holds one backend; `jobcrawl store-import` moves the JSON states into SQLite with 0 events. node:sqlite's ExperimentalWarning is
  filtered (that warning only).

## 2026-11-28: multitool phase 1 (branch feat/jobcrawlx-phase1; everything off by default)

- **Shadow hook in the crawl** (`core/route/shadow-hook.mjs`, 6 lines in `crawler/crawl.mjs`): with `JOBCRAWL_SHADOW=1` and a routing file
  in `JOBCRAWL_ROUTING`, the cycle's own answers of the boards routed `shadow` are applied to the new per-board path in
  `<data>/jcx-shadow` (or `JOBCRAWL_SHADOW_DATA`): state and deltas, no extra request, nothing published. The kill switch wins; without the
  arm switch the module is not even loaded. A test runs the crawl with and without it: the legacy history is identical.
- **Baseline import** (`jobcrawl import`, `core/route/baseline.mjs`): the legacy history becomes the new path's starting state as an epoch
  without events, so the first shadow read emits only real changes.
- **Recording replay + parity**: `jobcrawl dual-run --replay <recording> --companies <file>` names the boards that failed in the recording.
- **Conditional requests** (`core/fetch/conditional.mjs`): off unless `crawl.conditional_cache.hosts` lists hosts; a 304 is turned back
  into the cached 200 body, so sources parse the same bytes.
- **`bench/analyse.mjs`**: wire bytes, true 304 rate per provider and host, change rates from the live index, projected list bytes per day
  and the hosts to switch on.

## 2026-11-27: multitool phase 0 (branch feat/jobcrawlx-phase0; additive, the crawl is unchanged)

- `package.json` as `@egidinas/jobcrawl` (private until the first release), `cli/jobcrawl.mjs` (`providers`, `detect`, `route`,
  `crawl`, `dual-run`, `snapshot`, `feed`, `doctor`; `--json`; help exits before any network use).
- `core/`: stable posting ids (`id.mjs`), per-board state and deltas with the departure grace rule (`delta/board-delta.mjs`), a files
  store with leases, crash repair and snapshots (`state/board-store.mjs`), the strangler-fig routing façade with a kill switch
  (`route/router.mjs`), parity reports and the migration ledger (`route/parity.mjs`, `route/ledger.mjs`), an SSRF guard for
  user-given URLs (`fetch/ssrf.mjs`).
- `schemas/`: posting/v1, delta/v1, snapshot/v1, board-state/v1, routing/v1, parity/v1.
- `bench/record.mjs`: the benchmark recording run (responses with ETag/Last-Modified, one conditional probe per board, parsed lists for
  replay); `core/tests/`.

## 2026-11-28: Higher CandidatePortal (uhigher.com)

- **`candidateportal`** (Angular app "CandidatePortal", `<tenant>.uhigher.com`, route `/<lang>/jobs`): the page holds no data; the app reads
  `api.uhigher.com/api/v1` without a key. `companies/context/company_landing_page/<tenant>` gives the company id, then
  `jobs_and_alternative_jobs?company=<id>&publishOnHigher=1&status=active&limit=100&page=N` answers title, place, category, full text and
  application deadline (no posting date). A closed tenant answers 403 "Company is not active" and reads as an empty board. Live: SOVA 14.

## 2026-11-28: ApplicantPro, WeRecruit, hrlab repaired

- **`applicantpro`** (isolved Talent Acquisition, `<tenant>.applicantpro.com`): board = the tenant; the jobs page gives the domain id, and
  `/core/jobs/<domainId>?getParams={}` answers every vacancy as JSON (place, department, posting date). Descriptions come from the posting
  page JSON-LD through the detail fallback. Live: X-Bow Systems 55 jobs in 2 requests.
- **`werecruit`** (`careers.werecruit.io/<lang>/<tenant>`, France): offer cards (title, place) on the page behind the tenant short-id link;
  spontaneous applications dropped; no dates. Live: Unseenlabs 4 offers.
- **`hrlab`**: rewritten for the current card layout. The old reader split the card text on " - " (cutting titles) and defaulted every
  place to Garching. Now: title from the h3; place, date ("Online since") and text from the posting page (60 postings a cycle at most). The
  JSON-LD is not read (invalid JSON, different title). Live: HOLM 3 postings in Frankfurt, Swagelok B.E.S.T. 3 in Garching.

## 2026-11-27: Taleo Business Edition, Jobylon, places for SuccessFactors classic

- **`taleobe`** (Oracle Taleo Business Edition, `*.tbe.taleo.net`): slug = the careers search URL with `org` and `cws`; pages of 10 in the
  session the first answer sets. Detected from careers and requisition links.
- **`jobylon`**: a preset of `jsonld_direct` for employer careers pages that list `emp.jobylon.com/jobs/<id>-...` postings (as links or in
  the page's inline JSON); each posting page carries JobPosting JSON-LD. No Jobylon API or feed is read. Generic readers take links from
  inline JSON state only with `json_links: true` (the preset sets it).
- **`successfactors_classic`**: places from each posting page's microdata, read once per posting into the page cache within the board's
  page budget (`detail_places: false` turns it off); German dotted dates; the first filter value as department.
- **`workday`**: opt-in `workday_session: true` reads the board page once and sends its cookies, origin and referer with the search calls
  (a tenant that answers 429 to bare API calls).
- **rexx**: posting links with a session id (`.html?sid=...`) and div-based table rows; the session id is dropped from the URL.
- Named Latin letter entities (`&eacute;` ...) are decoded by the extra providers.

## 2026-11-27: SuccessFactors classic career sites (opt-in)

- **`successfactors_classic`** (`crawler/providers-sfclassic.mjs`): the classic career site `career<N>.successfactors.eu|com/career?company=<ID>`,
  read the way the anonymous search page reads it (session cookie and CSRF key from the page, then its DWR search calls, 50 per page).
  Opt-in: `detect()` never claims a URL; an entry sets the provider and slug = the career URL or `<host>|<company>`. Never logs in: a
  login page or a non-DWR answer fails the board. Approach from career-ops (MIT), written afresh.
- Detector v2 names it (`fingerprints.json` row `successfactors-classic`, slug = the link) instead of reading the career host as an RMK
  site.

## 2026-11-27: junk gate for probation boards

- **`crawler/junkgate.mjs`**: a not-yet-promoted probation board read by a generic reader (paginated_list, jsonld_direct, sitemap) whose
  list does not look like a job list (titles mostly not job-like, or navigation/product link text) is recorded in `probation-state.json`
  (`junk`) and in the cycle notes. Profile setting `crawl.junk_gate`: `report` (default, nothing else changes), `hold` (a relevant title
  no longer promotes such a board) or `off`. Calibrated on the 14 junk boards of the PROVIDERS review (13 held) and 3 good link-group
  boards (0 held).

## 2026-11-27: board detection v2 and the PROVIDERS review fixes

- **Detector v2** (`crawler/profiler/platforms.mjs` over `crawler/profiler/fingerprints.json`): page/redirect host, CNAME, embeds, links and
  markup scored per platform; makes the slug for boards on the employer's own host; in the profiler cascade and in `jobcrawl detect --page`
  (`crawler/profiler/detect-page.mjs`, through the SSRF guard). `crawler/profiler/eval-detect.mjs` scores it on the companies file.
- **SSRF guard on every hop** of the profiler (`profiler/net.mjs`) and of `eval-detect --fetch`, not only of `detect --page`.
- **Profiler hold rule for link-group boards**: no job-like URL token, titles mostly not job-like, or the list on the site root ->
  reason `link_group_held` (stays on the watchlist, never spliced).
- **rexx**: a row whose first job link is an image link takes its next link with text.
- **`crawl.http_cache`** (off by default): conditional GET (ETag / Last-Modified) under the policy guard, bytes kept as received.

## 2026-11-27: rexx on employer domains, discover notes

- **`rexx`**: the slug may be the host of a rexx portal on the employer's own domain (`karriere.n3eos.com`, `career.schiebel.net`), not only the
  `<tenant>-portal.rexx-systems.com` label. Rows are read by the job-link shape (`-<lang>-j<id>.html`) inside the listing, so the table and
  `joboffer_container` themes work beside the article cards; posting dates come from the portal's Atom feed when the listing links one.
- **`discover.mjs --sites`**: a careers page that links a board we already track now says so instead of "uses <ATS> - not supported yet", and
  systems with a provider that needs a hand-set slug (Phenom, rexx, Avature, Radancy, d.vinci, Breezy, iCIMS, SuccessFactors) say which
  provider and slug to use. The stale list had made the 2026-11-27 seed run file supported companies as "no provider yet".

## 2026-11-22: geography pills and pins

- **`web/assets/atlas-geo-pills.js`** (loaded by `atlas.js` beside the place data): country pills zoomed out, city pills zoomed in (only roles with a real
  place, each to its nearest city of its own country), company pins for verified exact sites only (`side/company-pins.json`) at street level; counts follow
  the field chips. A region header (worldwide, Europe, one country, Bavaria) and a list beside the map (a bottom sheet on a phone) whose rows add up to the
  header. "Hiring now" shows or hides the pinned companies without open roles; the status words come from `side/company-status.json`. The view, the chips,
  the toggles and an open card live in the address (`#v=lat,lon,deg&f=..&hn=0&pin=slug`).
- On when `config.json` has `geo_pills: true` or on the internal (preview) build; `?pills=1` / `?pills=0` decide one visit. Off, or a module that does not
  load, keeps the classic labels. While on, the canvas leaves out its own area names, clusters and company dots.

## 2026-11-12: aggregator follow-ups

- **`aggregator: true`** on a registry entry makes a board on a generic provider (sitemap, paginated_list, jsonld_direct) an aggregator
  (`isAggregatorEntry` in crosslist.mjs): its rows are aggregator rows, the cross-listing step applies, the direct row stays.
- **`employer_from_jsonld: true`** (sitemap provider): the employer comes from the posting's JSON-LD `hiringOrganization`, written
  `<employer> (via <board>)`.
- **Startup sweep**: every open aggregator copy is checked against all open direct rows (posting key and description fingerprint) when the
  crawl starts, so a match no longer waits for a new direct row to arrive (indexed by key and title token, linear in the aggregator rows).

## 2026-11-11: descriptions that the list call does not carry

- **Detail backfill keeps the text it fetches**: for an open role whose saved description is missing or thin (under 1,200 characters)
  the text of the detail page is written to the description store (`jdAfterFetch`: a missing file is written, a thin one replaced with
  its header kept when the page gives at least 200 characters more, a normal one left alone). It used to be read for the posting's
  facts only and thrown away. Open roles fetched before this change are queued once more; `--retry-failed` lifts the wait after a
  failed fetch (use it with `--vendors` after a provider learned a description call).
- **Description calls** (`fetchDescription`) for Oracle Recruiting Cloud (the `recruitingCEJobRequisitionDetails` call: description,
  responsibilities, qualifications) and UKG Pro / UltiPro (the `CandidateOpportunityDetail` script object of the detail page). Both
  have no text in the list call and a detail page the generic reader cannot read; the crawl's lazy description path and the backfill
  use the calls.
- `crawler/jdclean.mjs`: helpers for the description file layout (`jdDocument`, `jdBody`, `jdHeader`, `clipDescription`) and
  `stripContactSection`: the "Application and contact" section of an EURES detail document and `Contact:` lines are recruiting
  contacts and are cut before the backfill saves a fetched text.
- Tests: `crawler/tests/detail-description.test.mjs`, additions to `crawler/tests/detail-backfill.test.mjs`.

## 2026-11-07: crawl policy (robots.txt advisory), generous page budgets

- **Crawl policy in one place** (`crawler/policy.mjs`, owner's decision: "keep ambitious with probing and be generous with pages, small
  print in robots.txt aside"). robots.txt is **advisory by default** (`crawl.robots: advisory|strict`, per-host `crawl.robots_hosts`):
  a disallowed request to a career site, an ATS job board or a posting page is made and logged (`robots-audit.jsonl`, a count per host
  in the notes); strict refuses it. It used to be enforced by the `sitemap` and `jsonld_direct` providers, the profiler and the RMK
  probe only; the policy now reads robots.txt for every request of the crawl, the backfill, the harvest and the profiler.
- **Hard limits, enforced by the same guard and tested**: no login, sign-in or authentication page is ever requested, a redirect into
  one stops before it, a 401/407 URL is never asked again (`auth-walls.json`); deeplist.tech's `/api` and login are never requested;
  explicit opt-outs (`crawl.opt_out_hosts`, the TDMRep `tdm-reservation: 1` header, flagged in `optout-flags.json`) are not crawled;
  HTTP 429/503 put the host on a cooldown that honours Retry-After (the providers' retry never comes earlier; more than 20 s fails the
  board for the cycle); Crawl-delay is a floor in both modes. Concurrency per host is unchanged. Hosts whose robots.txt says
  `Content-Signal: ai-train=no` are recorded (`content-signals.json`) so model training can leave their postings out.
- **Generous with pages**: pagination is followed to the end (fixed caps of 10 to 150 pages replaced by "stop at an empty page, a page
  without new postings or the total", safety stop 500, `max_pages` per board); a sitemap index is read in full (was 10 children);
  defaults `sitemap` max_jobs 10000 (was 3000), `jsonld_direct` 1000 (was 300), Radancy 10000; the profiler writes entries with higher
  caps. `sitemap` and `jsonld_direct` have a page budget (default `timeout_ms` minus 10 s) and keep what they read, and the crawl makes
  an incomplete fill due again next cycle instead of letting it time out and lose its work. Paging providers in `providers-extra.mjs`
  page for the board's own `timeout_ms` instead of a fixed 28 s.
- **EURES slow lane** (`crawler/eures-lane.mjs`, `crawl.eures_lane`): europa.eu asks for Crawl-delay 10 s, so EURES boards are read
  outside the cycle, one at a time at that gap, and the crawl reads the lane's answers.
- A partial answer (page or time budget ended the walk) marks nothing gone; due boards are spread by provider over the cycle.
- **Detail backfill**: `--minutes` (time limit) and `--host-fail-limit` (a host whose last 5 requests failed is left for the next run).
- The crawl's notes name the board fetch time (total, slowest boards), the boards still filling, and the policy's counts.
- Tests: `crawler/tests/policy.test.mjs` (advisory vs strict and overrides, Crawl-delay, 429 and Retry-After, the no-login rule,
  opt-outs, page budgets, pagination past the old caps, the backfill limits); the jsonld_direct and RMK tests cover both robots modes.

## 2026-11-07: audit follow-up, documentation

- **Location filter, reported per board.** Each cycle's notes name the boards whose title-passing roles were dropped for their location,
  largest first, on top of the reason counts; covered by a crawl test against a local server (country-code tokens, US ZIP codes, word
  fragments, `any_location`, a history row for every drop).
- **JOIN.** A company page that reports postings (page count or facet counts) but lists none is a failure, not "0 jobs"; tests for both
  page shapes, pagination, empty boards and the failure cases.
- **SAP SuccessFactors RMK tenants** are enumerated: `cc-harvest` lists tenant ids from the Common Crawl index, and `crawler/rmk.mjs`
  follows each to its RMK site and counts the job pages of its sitemap (robots rules applied); new boards become `sitemap` entries.
- Four providers (`join`, `concludis`, `factorial`, `oraclecloud`) were defined twice in `providers.mjs`; the dead first copies are
  removed and a test keeps every provider id unique.
- README rewritten (architecture, responsible crawling, data model, testing, contributing); the provider table is generated from the
  code (`scripts/provider_table.mjs`) and checked by a test. `docs/ARCHITECTURE.md` documents the crawler's state files and statuses;
  `profiles/schema.md` the new entry keys.
- Privacy: test fixtures carry synthetic contact data only; no machine-specific default paths.
- ReachMee provider (Nordic ATS); probation keeps an entry whose board names another employer (`employer_mismatch`) and names it in every
  cycle's notes; the Atlas timeline shows Berlin time.

## 2026-11-06: crawler audit fixes and new sources

- **No silent drops.** Every role a filter drops is kept as a `filtered` history row with its reason counted in the notes;
  `location_filter.allow_country_codes` passes "<City>, DE" without the town on the allow list; `any_location` keeps an in-scope
  employer's roles anywhere.
- **JOIN** reads the new `pageData` page shape and paginates.
- New providers: BITE (jobs-api v5), the research portals of Max Planck, DESY and HZDR, and two config-driven readers for sites
  without an ATS, `paginated_list` and `jsonld_direct`. The sitemap provider reads gzipped sitemaps and filters by organisation.
- `cc-harvest` enumerates the German mid-market ATSs (d.vinci, umantis, rexx, onlyfy, BITE).
- **Career-site profiler** (`crawler/profiler.mjs`): finds how to read a site without a known ATS (JSON-LD, sitemap, RSS, repeated link
  groups, the page's XHR, a local model), honours robots.txt and Crawl-delay, verifies with the provider's own fetch, and splices
  entries on probation; the crawl flags boards whose yield drops for re-profiling.
- Crawl: per-board fetch budget `timeout_ms`, `--force-due`, a progress line per 50 boards, a per-provider health line.
- Geography: roles pinned at their employer's site.

## 2026-11-01 to 2026-11-03: first-party data and aggregators

- **Raw capture** (`JOBCRAWL_RAW_DIR`): every feed response byte for byte, content-addressed, with a daily index.
- **Detail backfill**: the detail of every tracked posting, in or out of scope, into the raw store; resumable, one run per data folder.
- **EURES** provider on the portal's search backend (unofficial; ELA attribution), with employer mode, one request per second across
  all processes, backoff on HTTP 429, and the employer detail sweep for the official NACE class.
- **USAJOBS** provider (US federal announcements, API key from the environment).
- Teamtailor on its JSON feed merged with RSS, Rippling on its board API, softgarden on its Frontend API where a public client id
  exists, Radancy sites fail loudly and read JSON-LD.
- `collect_only` boards (kept as `extra`, never published); aggregator-employer review lists; recruiting contacts kept with a posting
  where it publishes them; history pruning only when a profile asks for it; sitemap page budget and concurrency per entry.

## 2026-10-26 to 2026-10-31: the Atlas, history and geography

- `jobcrawl traces`: a permanent trace of every role, weekly trends and the Atlas timeline; descriptions dropped 90 days after a role
  was last seen, old rows archived, not deleted.
- Atlas: role and company maps linked, a time scrubber, hot and cold spots, image export, a page per view.
- Geography: a role-sized cartogram, then one zoomable map (Web Mercator levels of detail, rivers, islands), company dots by type.
- Job functions, domains and levels as a stable two-level nomenclature; companies classified on the same axes (type, domain, stage,
  hiring); the company graph and re-embedding upstreamed from the reference site.
- Match me: CV scoring with orthogonal rating reasons.

## 2026-10-24 to 2026-10-25: first public version

- The profile-driven Node crawler, the Python pipeline (profile, text, geo, classification, board), embedding, index and map, the web
  app (list, Match me, Atlas) and `serve.py`, demo data (1,051 roles in Bavaria), docs and CI (Node 22, Python 3.9 and 3.12).
- The crawler refuses to start on a nearly full disk (`crawl.min_free_mb`); the keyword index streams the description shards.
