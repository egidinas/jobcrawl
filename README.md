# jobcrawl

[![test](https://github.com/egidinas/jobcrawl/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/egidinas/jobcrawl/actions/workflows/test.yml)
[![licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
![Node 22](https://img.shields.io/badge/node-22-339933.svg)
![Python 3.9+](https://img.shields.io/badge/python-3.9%2B-3776ab.svg)

jobcrawl is a multitool for crawling public job boards. It reads the career pages of employers through about 125 source adapters
(applicant-tracking systems, research portals, config-driven readers for sites without an ATS), keeps a complete history of what each
board listed and when, and hands the result on as files, feeds or an MCP server. On top of that sit optional layers: a detector that
guesses which source reads an unknown careers page, a cross-board resolver, enrichment stages (embeddings, extraction), versioned data
packs, opt-in LLM hooks with guardrails, takedown tooling, and a static web app with three views (a searchable list, **Match me**, and
the **Atlas** map of roles grouped by meaning).

Status: **0.3.0** (tags `v0.1.0` to `v0.3.0`; `main` is the running version; see the [roadmap](docs/ROADMAP.md) to 1.0). Install a
release from its tag (`npm install github:egidinas/jobcrawl#v0.3.0`) or, from 1.0, from the tarball on its GitHub release; there is no npm
registry package. The code is MIT; the data files of the atlas pack are CC BY 4.0.

| | |
|---|---|
| what it reads | 143 providers ([table](#supported-sources)); the reference deployment polls about 5,000 enabled boards through 83 of them, one cycle every 20 to 40 minutes ([madenetwork.de/jobs.html](https://madenetwork.de/jobs.html)) |
| what it writes | per-board state and delta events (JSON files or one SQLite store), NDJSON, JSON Feed 1.1, RSS 2.0, the classic `scan-history.tsv` and `catalog.json`, the board files of the web app |
| how it runs | `jobcrawl run --due` from cron or a systemd timer, a daemon, or the classic `crawler/run.mjs` cycle; it never prompts, and exit codes and JSON logs are part of the contract |
| dependencies | none for the crawler and the CLI (Node 22 standard library, `node:sqlite`); the Python 3.9 standard library for the board build; numpy, onnxruntime and umap are optional extras for embedding and the map |
| tests | Node tests and the Python suite, offline (fixtures and local servers), on every push ([CI](.github/workflows/test.yml)) |
| fields | everything that depends on the field comes from a **profile** (`profiles/aerospace` is the reference, `profiles/minimal` the smallest example) |

Matching and the map run in the browser. Nothing you enter, no CV and no rating, is uploaded.

## Quickstart

Both toolchains install a command named `jobcrawl`. Use `node cli/jobcrawl.mjs` from the checkout
(or `npx --no-install jobcrawl` after npm installation) for crawling, feeds and MCP. The npm package
exposes ESM subpaths such as `@egidinas/jobcrawl/core/id`. The npm package omits the example profiles
and Python pipeline. From a current checkout, run `python -m pip install .` to install the Python CLI
and invoke it with `python -m jobcrawl` from any directory.
The wheel includes geographic lookup data. Supply your own profile directory or use one from the checkout.
After building a site, `python -m jobcrawl embed --site data/site --sample 2` previews work text without a model.

The Node CLI needs Node 22.5 or newer (for `node:sqlite`) and runs directly from a checkout.

```sh
# Optional for Node consumers who only need the library and binary
npm install github:egidinas/jobcrawl#v0.3.0

# The examples below use the current checkout and its profiles
git clone https://github.com/egidinas/jobcrawl && cd jobcrawl

# 1. a profile is a folder (profiles/minimal: three software employers in Germany); routing says which boards the new path may read
echo '{"schema":"routing/v1","default":"shadow"}' > routing.json
node cli/jobcrawl.mjs doctor --profile profiles/minimal --data ./data --routing routing.json      # read-only setup check

# 2. read every board that is due (each with its own cadence and time budget) into a SQLite store; repeat from cron or a timer
node cli/jobcrawl.mjs run --due --store sqlite --profile profiles/minimal --data ./data --routing routing.json

# 3. consume: a full snapshot, or the changes since a named consumer's bookmark, as NDJSON, JSON Feed or RSS
node cli/jobcrawl.mjs snapshot --data ./data --store sqlite --format jsonfeed --out jobs.json
node cli/jobcrawl.mjs feed --data ./data --store sqlite --consumer mysite --commit --format ndjson --out new.ndjson

# 4. let an AI agent query the folder (read-only MCP over stdio)
node cli/jobcrawl.mjs mcp --data ./data
```

`jobcrawl help` lists every command (it prints and exits before any network or file work). There is no `init` command yet: a profile is
written by hand ([docs/PROFILES.md](docs/PROFILES.md)). A live read needs the board routed `shadow` or `new` (see
[Routing and the strangler fig](#routing-and-the-strangler-fig)); `JOBCRAWL_ROUTE_KILL=1` sends everything back to `legacy` at once.
Unattended operation, systemd units and exit codes: [docs/HEADLESS.md](docs/HEADLESS.md). MCP client configuration: [docs/MCP.md](docs/MCP.md).

To see the web app with nothing but Python 3:

```sh
python3 scripts/serve.py --data demo/site
```

Open http://localhost:8000/. The demo holds 1,051 public aerospace roles in Bavaria with short excerpts of their descriptions (see
`demo/README.md`). Match me runs on keywords and statements without a model; a CV or free text needs the model (step 2 of
[The full pipeline](#the-full-pipeline)).

## What is in the box

| piece | what it does | where | docs |
|---|---|---|---|
| sources | one adapter per ATS family or portal: `detect(url)` recognises a careers URL, `fetch` returns postings; a board that cannot be read throws, it never returns an empty list | `crawler/providers*.mjs` | [Supported sources](#supported-sources), [CONTRIBUTING](CONTRIBUTING.md) |
| detector | which source reads this careers page: fingerprints and content signals, ranked candidates with evidence, proposals for custom boards (v2 is the default since 30 Nov 2026, `--detector v1` keeps the older cascade) | `core/detect/` | [docs/DETECT.md](docs/DETECT.md) |
| per-board store | each board has its own state and a delta log (`added`, `changed`, `departed`; idempotent replay, grace rules, leases); JSON files or one SQLite store with global event ids and consumer bookmarks | `core/delta/`, `core/state/` | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| resolver | one cross-board job over the store's events: cross-listing duplicates, admission, protected set, the 3-day sweep, `unknown`; writes the `resolved/v1` stream | `core/resolve/` | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| outputs | snapshot and feed as NDJSON, JSON Feed 1.1 or RSS 2.0, with a field allowlist (private fields are refused) | `core/outputs/` | [docs/OUTPUTS.md](docs/OUTPUTS.md) |
| headless runner | `run`, `run --due`, daemon, health and Prometheus metrics; resumable and SIGTERM-safe | `core/headless/` | [docs/HEADLESS.md](docs/HEADLESS.md) |
| MCP server | read-only tools (`detect_board`, `get_delta`, `search_postings`, `explain_board_health`, `similar_postings`); network tools only behind `--allow-crawl` | `core/mcp/` | [docs/MCP.md](docs/MCP.md) |
| stages | enrichment after the resolver, out of process, cache-keyed: `embed`, `extract`, your own | `core/stages/` | [docs/STAGES.md](docs/STAGES.md), [docs/EMBED.md](docs/EMBED.md) |
| packs | stage code plus data with `pack.json` and externally pinned digests; the `atlas` pack holds the 57 board functions and the atlasdb outbox | `core/packs/`, `packs/atlas/` | [docs/PACKS.md](docs/PACKS.md), [docs/ATLAS_PACK.md](docs/ATLAS_PACK.md) |
| LLM hooks | opt-in, localhost-only by default, budgets, recorded verdicts, verbatim-evidence extraction, `propose-config`; proposals are never applied automatically | `core/ai/` | [docs/LLM_HOOKS.md](docs/LLM_HOOKS.md) |
| takedown | `purge` (tombstones block re-admission), `compact`, retention (off by default) | `core/state/` | [docs/PURGE.md](docs/PURGE.md) |
| egress guard | every request and redirect hop is checked for public addresses (and the name is resolved again after the headers); the live crawl's switch is `crawl.egress_guard` | `core/fetch/` | [SECURITY.md](SECURITY.md), [Responsible crawling](#responsible-crawling) |
| board build and web app | `jobcrawl build`, `embed`, `publish`, `map` (Python) and `web/` (list, Match me, Atlas) | `jobcrawl/`, `web/` | [The full pipeline](#the-full-pipeline), [docs/METHODS.md](docs/METHODS.md) |

## Architecture

```mermaid
flowchart TB
  subgraph cfg["configuration"]
    PR[profile + companies.json]
    RT[routing.json]
  end
  subgraph leg["legacy crawl (writes the live history)"]
    CR["crawler/run.mjs, crawl.mjs<br/>triage, probation, lifecycle"] --> HI[("scan-history.tsv, jd/, catalog.json")]
  end
  subgraph new["new per-board path (core/)"]
    RB["run-board.mjs<br/>shared sources, budget, abort"] --> BS[("per-board state + deltas<br/>JSON or SQLite store")]
    BS --> RS["resolver<br/>dups, admission, sweep"] --> RV[("resolved/v1 stream")]
    RV --> ST["stages<br/>embed, extract, packs, LLM hooks"] --> SV[("stage outputs, vectors")]
    BS --> OUT["outputs<br/>NDJSON, JSON Feed, RSS"]
    RV --> OUT
    BS --> MCP["MCP server (read-only)"]
    SV --> OB["outbox sink<br/>(atlasdb)"]
  end
  PR --> CR
  PR --> RB
  RT -. "legacy / shadow / new<br/>kill switch" .-> CR
  RT -.-> RB
  CR -- "shadow hook: the same answers,<br/>no extra requests" --> RB
  RB -. "parity records" .-> LG[("migration ledger")]
  LG -. "wide_new: eligible" .-> RT
  HI --> BD["board build + web app"]
```

Two paths read the same boards. The **legacy crawl** (`crawler/`) writes the live history and the files the board is built from. The
**new path** (`core/`) keeps one state and one delta log per board; the CLI, the headless runner, the feeds and the MCP server use it.
The façade between them, `routing.json`, decides per board which one is authoritative. The shadow hook feeds the new path with the
legacy crawl's own answers, so the two run side by side without a second request to any employer. The parity records of that comparison
fill a ledger, and a board becomes eligible for the new path when its records pass.

### Routing and the strangler fig

The migration follows the strangler-fig pattern: the new path takes boards over one family at a time, and legacy code is deleted only
once its work has moved ([roadmap](docs/ROADMAP.md)). `routing.json` (schema `routing/v1`,
[schemas/routing-v1.schema.json](schemas/routing-v1.schema.json)):

| key | meaning |
|---|---|
| `default`, `providers`, `boards` | the route per board, resolved in this order: kill switch, board, provider, default. A route is `legacy` (the classic crawl only), `shadow` (legacy stays authoritative; the new path also runs into its own folder and is compared) or `new` (the new path decides the board's closes) |
| `allow_new` | a second, explicit switch; until it is `true` a board routed `new` runs as `shadow` |
| `kill_switch`, env `JOBCRAWL_ROUTE_KILL=1` | everything back to `legacy`; wins over every other key; no file edit is needed in an incident |
| `wide_new` | whether a `new` that comes from a provider route or from the default (not from a board's own entry) is taken: `off` (the default; such a board is refused and counted), `eligible` (the board must be eligible in the ledger, recomputed from its parity records now), `baseline` (any board with a shadow state) |
| `ledger` | path of the migration ledger that `eligible` reads (else env `JOBCRAWL_LEDGER`) |
| `own_boards`, `own_armed` | output authority "own" (in progress, never armed by default): for the listed boards (`"*"` = every board routed `new`) the live crawl reads with the new path and applies each board's step with `core/legacy/board-processor.mjs`; the cycle-wide writers stay in `crawl.mjs`. Rollback: `own_armed: false`, the kill switch, or remove the keys |

State of the migration: the new path decides the closes of the boards routed `new` (first batch live 28 Nov 2026); shadow and the
same-fetch ledger run for the API families; the own-path switch (reading and the per-board step) is being merged. What is still legacy:
the triage of listed roles, the cycle-wide history writers, the 3-day sweep and the lifecycle flush. The plan and the acceptance criteria
for retiring them are in [docs/ROADMAP.md](docs/ROADMAP.md).

## How the classic crawl works

The provider breaker writes and clears `<data>/health/CRAWL_PROVIDER_DOWN.flag`. Set `JOBCRAWL_HEALTH_DIR`
to redirect it. Use a separate directory for each independent crawl. `JOBCRAWL_LIFECYCLE` accepts
`off` (default), `shadow` (record observations) or `on` (use observations for closure decisions).
The legacy variables `MADE_HEALTH_DIR` and `MADE_LIFECYCLE` remain fallbacks.

The classic cycle is what the reference deployment still runs, and its files are what the board and the web app are built from.

```mermaid
flowchart LR
  P[profile + companies.json] --> C["crawl<br/>crawl.mjs + providers"]
  C --> T["triage<br/>filters, probation,<br/>cross-listing"]
  T --> H[("history<br/>scan-history.tsv, jd/")]
  C -. every response .-> R[("raw capture<br/>JOBCRAWL_RAW_DIR")]
  H --> D["detail backfill<br/>detail-backfill.mjs"]
  D -.-> R
  H --> K["catalog.mjs<br/>catalog.json"]
  K --> B["board build<br/>jobcrawl build"]
  B --> E["embed, map, publish<br/>(optional)"]
  B --> W["web app<br/>list, Match me, Atlas"]
  E --> W
```

1. **Crawl.** `crawler/crawl.mjs` polls every enabled board that is due (`interval_hours`, staggered), 8 boards at a time, each within a
   fetch budget (`timeout_ms`, default 35 s). A provider turns a board's public feed into postings (title, URL, location, date, and the
   description where the feed has it). A board that fails or answers empty three cycles in a row raises an alert in the cycle's notes,
   and a per-provider health line counts boards fetched, failed and empty.
2. **Triage.** Each posting gets a verdict: the title filter, the location filter (`allow`, `allow_country_codes`, `block_hard`, or
   `any_location` for in-scope employers), the probation gate for new boards (roles are held back until the board shows a relevant role;
   a board with only irrelevant roles is disabled), the relevance gate, and cross-listing (an aggregator copy of a role the employer's own
   board lists is a `dup`; the employer's board is the ground truth). Nothing is dropped silently: every verdict leaves a history row,
   the notes count the drops by reason and name the boards whose title-passing roles were dropped for their location.
3. **Detail backfill** (optional). `crawler/detail-backfill.mjs` fetches the detail page of every tracked posting, in or out of scope,
   through the same provider code, a budget of requests per run, one request at a time per host.
4. **Raw capture** (optional). With `JOBCRAWL_RAW_DIR` set, every response of the crawl and the backfill is stored byte for byte, once
   per content, with a daily index, so the board can be rebuilt from first-party data at any time.
5. **Board build.** `crawler/catalog.mjs` writes the open roles to `catalog.json`; `jobcrawl build` derives regions, field tags and
   seniority from the profile and writes the board files the web app reads. `embed`, `map` and `publish` add Match me and the Atlas.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has every stage with its inputs and outputs, the crawler's state files and every file format.

## Supported sources

<!-- provider-table:begin (generated by scripts/provider_table.mjs; do not edit by hand) -->
143 providers in 6 modules. The `provider` value of a companies-file entry is the id below; without one, the
first provider whose detect() recognises the entry's `careers_url` is used (registry order).

| module | what it covers | providers |
|---|---|---:|
| [`providers.mjs`](crawler/providers.mjs) | Applicant-tracking systems and career sites | 87 |
| [`providers-extra.mjs`](crawler/providers-extra.mjs) | Further ATS families (ported approaches, see NOTICE.md) | 48 |
| [`providers-research.mjs`](crawler/providers-research.mjs) | Research-organisation portals | 3 |
| [`providers-generic.mjs`](crawler/providers-generic.mjs) | Config-driven readers for sites without an ATS | 3 |
| [`providers-usajobs.mjs`](crawler/providers-usajobs.mjs) | Public-sector source (API key from the environment) | 1 |
| [`providers-eures.mjs`](crawler/providers-eures.mjs) | Aggregator (unofficial backend, attribution kept) | 1 |

<details><summary><b>Applicant-tracking systems and career sites</b> (<code>providers.mjs</code>, 87)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `greenhouse` | `(?:boards or job-boards)(?:.eu)?.greenhouse.io/(?:embed/job_board\?...` |  |
| `ashby` | `jobs.ashbyhq.com/([\w.%-]+)` |  |
| `lever` | `jobs(?:.eu)?.lever.co/([\w.-]+)` |  |
| `personio` | `([\w-]+).jobs.personio.(?:de or com)` | yes |
| `smartrecruiters` | `(?:jobs or careers).smartrecruiters.com/([\w-]+)` | yes |
| `teamtailor` | `careers.reorbit.space`, `careers.revolvspace.com` (+4) |  |
| `recruitee` | `([\w-]+).recruitee.com`, `career.quantum-systems.com` (+2) |  |
| `sitemap` | set by the entry (`slug` or `careers_url`) |  |
| `csod` | `https://[\w-]+.csod.com/ux/ats/careersite/\d+` | yes |
| `eightfold` | `https://[\w-]+.eightfold.ai/` |  |
| `softgarden` | `([\w-]+.softgarden.io)` |  |
| `rheinmetall` | `https://rheinmetall.com/` |  |
| `workable` | `apply.workable.com/([\w-]+)` |  |
| `workday` | `([\w-]+).(wd\d+).myworkdayjobs.com/(?:[a-z]{2}-[A-Z]{2}/)?([\w-]+)` | yes |
| `mycareersfuture` | `mycareersfuture.gov.sg` |  |
| `spacecareers` | `space-careers.com` | yes |
| `spaceindividuals` | `spaceindividuals.com` |  |
| `jobsinphotonics` | `jobs-in-photonics.com` |  |
| `dover` | set by the entry (`slug` or `careers_url`) |  |
| `jobvite` | `jobs.jobvite.com` |  |
| `phenom` | set by the entry (`slug` or `careers_url`) |  |
| `rippling` | `ats.rippling.com/([\w-]+)` | yes |
| `bamboohr` | `([\w-]+).bamboohr.com` | yes |
| `cailabs` | `cailabs.com` | yes |
| `spacecapital` | `jobs.spacecapital.com` | yes |
| `umantis` | `recruitingapp-(\d+).de.umantis.com`, `career.diehl.com` (+2) | yes |
| `successfactors` | `jobs.hensoldt.net`, `jobs.rohde-schwarz.com` (+10) | yes |
| `tkms` | `jobs.tkmsgroup.com` |  |
| `bwi` | `bwi.de` |  |
| `dassault` | `3ds.com` |  |
| `breezy` | `([a-z0-9-]+).breezy.hr` |  |
| `pinpoint` | `([a-z0-9-]+).pinpointhq.com` |  |
| `avature` | `avature.net`, `jobs.rohde-schwarz.com` | yes |
| `oraclecloud` | `([a-z0-9_.-]+.oraclecloud.com)[^\s]*/sites/([a-zA-Z0-9_-]+)` | yes |
| `mbda` | `mbda-careers.de` |  |
| `lucca` | `jobs.world.luccasoftware.com/([a-zA-Z0-9_-]+)` |  |
| `onlyfy` | `([\w-]+).onlyfy.jobs` | yes |
| `reachmee` | `web\d+.reachmee.com/ext/I\d+/\d+/main\?[^"'<>\s]*validator=[^"'<>\s...` | yes |
| `bite` | `data-bite-jobs-api-listing="([\w.-]+:[\w-]+)"`, `cs-assets.b-ite.com/([\w.-]+)/jobs-api/([\w-]+)(?:.min)?.js` |  |
| `lufthansagroup` | `lufthansagroup.careers` | yes |
| `concludis` | `careers.toptica.com` |  |
| `jazzhr` | `([\w-]+).applytojob.com` |  |
| `aerospacelab` | `aerospacelab.com/jobs` |  |
| `prospective` | `([\w-]+).prospective.ch` |  |
| `gilmourspace` | `gspace.com` |  |
| `tttech` | `tttech(?:-auto)?.com` |  |
| `cvwarehouse` | `companyGuid=([a-f0-9-]+)` |  |
| `factorial` | `([\w.-]+.factorial(?:hr)?.(?:com or it or es or de or io or pt))`, `([\w-]+).factorial.com` |  |
| `dsi` | `dsi(?:-as)?.space or dsi-as.de` |  |
| `hps` | `hps-gmbh.com` |  |
| `avilus` | `avilus.com` |  |
| `swissto12` | `swissto12.com` |  |
| `infiniteorbits` | `infiniteorbits.io` |  |
| `sybilla` | `sybillatechnologies.com` |  |
| `telesat` | `telesat.com` |  |
| `theva` | `theva.de` |  |
| `gomspace` | `gomspace.com` |  |
| `qascom` | `qascom.com` |  |
| `join` | `join.com/companies/([\w-]+)` | yes |
| `siigroup` | `sii-group.de` | yes |
| `hrlab` | `app.hrlab.de/(?:[a-z]{2}/)?jobs/([\w-]+)` | yes |
| `eso` | `recruitment.eso.org` |  |
| `adp` | `workforcenow.adp.com[^#]*[?&]cid=([0-9a-f-]{36})`, `[?&]ccId=([\w]+)` | yes |
| `ultipro` | `(recruiting\d*.ultipro.(?:com or ca))/([A-Za-z0-9]+)/JobBoard/([0-9...` | yes |
| `icims` | `([\w-]+.icims.com)` |  |
| `jibe` | `([\w.-]+)/(?:[\w-]+/)?jobs/[\w-]+\?lang=[a-z-]+` |  |
| `comeet` | `comeet.(?:com or co)/jobs/([\w-]+)/([0-9A-F.]+)` |  |
| `gem` | `jobs.gem.com/([\w-]+)` | yes |
| `deel` | `jobs.deel.com/(?:job-boards/)?([\w-]+)` |  |
| `paylocity` | `recruiting.paylocity.com/recruiting/jobs/(?:All or Details)/([0-9a-...` |  |
| `zohorecruit` | `([\w.-]+)/jobs/Careers` | yes |
| `odoo` | `([\w-]+.odoo.com)/jobs` |  |
| `jobscore` | `jobscore.com/(?:careers or jobs)/([\w-]+)` |  |
| `hrmanager` | `/vacancies/`, `/JobPortal.svc/([\w.-]{2,60})/(?:PositionList or Position)\b` |  |
| `talentech` | `(api or assets or static or login or job or jobs)` |  |
| `talentlink` | `/syndicated/`, `/apply-app/` (+2) |  |
| `dover_slug` | `.[a-z0-9]{2,4}` |  |
| `jobylon_embed` | set by the entry (`slug` or `careers_url`) |  |
| `recman` | `/(?:register.php or sign-up)(?:/ or $)` |  |
| `yobber` | set by the entry (`slug` or `careers_url`) |  |
| `verismo` | set by the entry (`slug` or `careers_url`) |  |
| `ripplehire` | `([a-z0-9][a-z0-9-]*).ripplehire.com`, `[A-Za-z0-9]{8,64}` |  |
| `homerun` | set by the entry (`slug` or `careers_url`) |  |
| `hireology` | `?#] or $))`, `(api or assets or static or login)` |  |
| `isolvedhire` | set by the entry (`slug` or `careers_url`) |  |
| `clearcompany` | `?#] or $)`, `(api or assets or static or login or careers)` |  |
| `keka` | `[a-z0-9][\w-]*` |  |

</details>

<details><summary><b>Further ATS families (ported approaches, see NOTICE.md)</b> (<code>providers-extra.mjs</code>, 48)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `jobylon` | set by the entry (`slug` or `careers_url`) |  |
| `taleo` | `.taleo.net/careersection` | yes |
| `radancy` | set by the entry (`slug` or `careers_url`) |  |
| `beesite` | `.beesite.de` |  |
| `pageup` | `careers.pageuppeople.com` |  |
| `consider` | set by the entry (`slug` or `careers_url`) |  |
| `applitrack` | `applitrack.com` |  |
| `neogov` | `(?:schooljobs or governmentjobs).com/careers` |  |
| `eploy` | set by the entry (`slug` or `careers_url`) |  |
| `flowxtra` | `(?:^ or // or .)flowxtra.com` |  |
| `amazon` | `(^ or .)amazon.jobs`, `/(?:[a-z-]+/)?jobs/\d+` |  |
| `trakstar` | `.hire.trakstar.com` |  |
| `traffit` | `.traffit.com` |  |
| `paradox` | `.paradox.ai` |  |
| `manatal` | `careers-page.com` |  |
| `appone` | `.appone.com` |  |
| `applicantstack` | `.applicantstack.com` |  |
| `careerplug` | `.careerplug.com` |  |
| `hiringthing` | `.hiringthing.com` |  |
| `paycor` | `recruitingbypaycor.com` |  |
| `opencats` | `index.php\?m=careers` |  |
| `hrmdirect` | `.hrmdirect.com` |  |
| `paycom` | `paycomonline.net/v4/ats` |  |
| `hireclick` | `.hireclick.com` |  |
| `tenstreet` | `pulse.tenstreet.com` |  |
| `hibob` | `.careers.hibob.com` |  |
| `harri` | `(?:^ or // or .)harri.com` |  |
| `higherme` | `higherme.com` |  |
| `edjoin` | `edjoin.org` |  |
| `workstream` | `workstream.us/j/` |  |
| `gupy` | `.gupy.io` |  |
| `dayforce` | `jobs.dayforcehcm.com` |  |
| `talentsoft` | `.talent-soft.com` |  |
| `rexx` | `.rexx-systems.com` |  |
| `taleobe` | `.tbe.taleo.net` |  |
| `applicantpro` | `.applicantpro.com` |  |
| `werecruit` | `careers.werecruit.io` |  |
| `candidateportal` | `.uhigher.com` |  |
| `varbi` | `.varbi.com` |  |
| `emply` | `.career.emply.com` |  |
| `easycruit` | `.easycruit.com` |  |
| `dvinci` | `.dvinci-hr.com` |  |
| `hirehive` | `.hirehive.com` |  |
| `digitalrecruiters` | `.digitalrecruiters.com` |  |
| `flatchr` | `careers.flatchr.io` |  |
| `intervieweb` | `.intervieweb.it` |  |
| `attrax` | set by the entry (`slug` or `careers_url`) |  |
| `successfactors_classic` | set by the entry (`slug` or `careers_url`) |  |

</details>

<details><summary><b>Research-organisation portals</b> (<code>providers-research.mjs</code>, 3)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `mpg` | `?#] or $)` |  |
| `desy` | `desy.de/(?:career/job_offers or karriere/stellenangebote)/` |  |
| `hzdr` | `hzdr.de/db/!JobList\b` |  |

</details>

<details><summary><b>Config-driven readers for sites without an ATS</b> (<code>providers-generic.mjs</code>, 3)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `careers_page` | set by the entry (`slug` or `careers_url`) | yes |
| `paginated_list` | set by the entry (`slug` or `careers_url`) |  |
| `jsonld_direct` | set by the entry (`slug` or `careers_url`) |  |

</details>

<details><summary><b>Public-sector source (API key from the environment)</b> (<code>providers-usajobs.mjs</code>, 1)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `usajobs` | `/api/search/?`, `(www.)?usajobs.gov` (+1) |  |

</details>

<details><summary><b>Aggregator (unofficial backend, attribution kept)</b> (<code>providers-eures.mjs</code>, 1)</summary>

| provider | recognises (from its detect()) | detail fetch |
|---|---|:---:|
| `eures` | `europa.eu`, `/eures/portal/jv-se/(?:search or advanced)/?` | yes |

</details>
<!-- provider-table:end -->

A board without an ATS can often still be read: `sitemap` (the site's sitemap plus each page's JobPosting markup), `jsonld_direct` (a
careers page that links JobPosting pages) and `paginated_list` (a JSON or HTML list described by a few fields in the entry). The
profiler below finds which of them fits a site.

## Profiles

A profile is a folder with a `profile.json` and a `companies.json`:

* `companies.json`: the boards to poll (`tracked_companies`: name, `provider` and `slug` or a `careers_url`, `interval_hours`,
  `probation`, `any_location`, `max_jobs`, `timeout_ms`, ...), the global `title_filter` and the `location_filter`;
* `profile.json`: the crawl settings (user agent, data folder, relevance keywords), the regions (`scopes`), the field tags (`fields`),
  the seniority bands (`levels`), the statements and personas of Match me, and the map settings.

Start from `profiles/minimal` (three software employers in Germany). [docs/PROFILES.md](docs/PROFILES.md) walks through writing a profile
for another field; [profiles/schema.md](profiles/schema.md) lists every key, its type and its default.

## Responsible crawling

The rules below are code, not intentions: `crawler/policy.mjs` applies them to every request of the commands that fetch from employer
sites (`crawl.mjs`, `detail-backfill.mjs`, `cc-harvest.mjs`, `ats-resolve.mjs`, `discover.mjs`; it wraps `fetch`, so the providers' own
requests pass through it), the career-site profiler applies the same rules in its network layer (`crawler/profiler/net.mjs`), and the
SuccessFactors tenant probe (`crawler/rmk.mjs`) follows the robots mode. `crawler/tests/policy.test.mjs` checks each rule against a
local server.

**Hard limits (no setting turns them off)**

* **Never logs in.** The crawler reads what employers publish for applicants without an account. It never requests a login, sign-in or
  authentication page (a path segment such as `login`, `signin`, `sso`, `oauth`, `auth`, `wp-login.php`, `my-account`) or a URL with
  credentials in it. Redirects of GET requests are followed hop by hop, so a redirect into a login page stops before that page is
  requested. A URL that answers 401 or 407, or that redirects into a login page, is recorded in `<data>/auth-walls.json` and never
  requested again. It does not bypass paywalls or CAPTCHAs and adds no credentials of its own to a request, with one exception: the
  USAJOBS provider sends the API key the operator was issued (see USAJOBS below). A few career sites hand every anonymous visitor a
  session token in the page itself (Cornerstone, Comeet, the BITE listing definition); those providers use it the way the page does.
* **deeplist.tech**: its `/api`, its sign-in and login pages and its members, admin and submit areas (`/my`, `/admin`, `/submit`) are never
  requested (the owner's account there is not used for crawling).
* **Explicit opt-outs are respected.** Hosts listed in `crawl.opt_out_hosts` (for example a site whose terms forbid automated access to
  its job data) are never requested; terms pages are not parsed automatically, so such a host is added by hand. A response carrying the
  TDM reservation header (`tdm-reservation: 1`, W3C TDMRep) flags its host in `<data>/optout-flags.json`, the cycle's notes name it,
  and the host is not requested again until the owner lists it in `crawl.opt_out_cleared`. The profiler also reads the TDMRep meta tag
  and never adds a flagged site (`profiler.mjs splice` lists it for the owner instead). A robots.txt `Content-Signal` with
  `ai-train=no` (contentsignals.org) is recorded per host in `<data>/content-signals.json` and counted in the notes: reading postings
  for the board goes ahead, and model training downstream can leave those hosts' postings out.
* **Rate limits and backoff.** HTTP 429 and 503 put the host on a cooldown: Retry-After (seconds or a date), else 30 s after a 429 and
  10 s after a 503. Every later request to that host waits the cooldown out, or fails at once when more than 20 s are left. The shared
  HTTP helper retries 429, 5xx and network errors at most twice, never before Retry-After; when Retry-After asks for more than 20 s the
  board fails for this cycle instead of retrying early.
* **Crawl-delay** (the robots.txt group naming the crawler's user-agent token, else `*`) is a floor between two request starts to that
  host, in both robots modes. A request that would wait more than 60 s for its slot fails instead of queueing; the profiler does not
  probe a site whose Crawl-delay is over 60 s.
* **Concurrency stays where it was**: at most 8 boards at a time; on one board, at most 4 posting pages in parallel for the `sitemap`
  provider (150 ms pause per worker) and 2 (at most 3) for `jsonld_direct` (300 ms pause); paging providers fetch one page at a time,
  most with a pause between pages (120 to 700 ms); the detail backfill sends one request at a time per host with 1.5 s between them, 4 hosts in parallel;
  the profiler one request per second per host; EURES at most one request per second across all processes.

**robots.txt is advisory by default** (`crawl.robots`, owner's decision of 2026-11-07). Every request through the policy reads the
robots.txt of its origin (once a day; `<data>/robots-cache.json`). Groups are combined as RFC 9309 says (every group naming the
crawler's token, else every `*` group; the longest match wins, Allow on a tie). In `advisory` mode the first request to an origin does
not wait for robots.txt (it is read alongside; its Crawl-delay counts from that first request), and a request that robots.txt
disallows for the crawler's token is made anyway and logged: one line in `<data>/robots-audit.jsonl` (time, host, URL, caller; at most 50 per host and
run) and a count per host in the cycle's notes. This covers employers' own career sites, ATS job boards and their posting pages, and
the SuccessFactors Career Site Builder search (`/services/recruiting/v1/jobs`) that many RMK sites disallow. In `strict` mode such a
request is refused (`robots.txt disallows ...`). `crawl.robots_hosts` sets the mode per host, e.g. `{ "example.com": "strict" }`. A
robots.txt that answers 5xx counts as "disallow everything" (RFC 9309): refused in strict mode, logged in advisory mode.

**EURES slow lane.** europa.eu's robots.txt asks for `Crawl-delay: 10`. With `crawl.eures_lane: true` the EURES boards leave the
crawl cycle: `node crawler/eures-lane.mjs --profile <dir> --minutes 25 --log <file>` (scheduled every 30 minutes, one run at a time)
reads them one board at a time at that gap, oldest answer first, and stores each answer in `<data>/eures-lane/`; the crawl reads the
newest answer and sends nothing to europa.eu. A board without an answer from the last 96 hours fails visibly; a partial answer marks
nothing gone.

**Conditional requests (off by default).** With `crawl.http_cache: { "enabled": true }` (optional `max_body_kb`, default 5120) every plain GET whose answer carried an `ETag` or `Last-Modified` and a text body is kept in `<data>/http-cache/`; the next GET of that URL sends `If-None-Match` / `If-Modified-Since`, and a `304 Not Modified` is handed to the provider as the stored body (`crawler/httpcache.mjs`, under the policy guard, so robots, cooldowns and Crawl-delay apply as before). Answers without a validator, POSTs and binary bodies are untouched. Unset, nothing changes.

**Generous with pages, within the cycle.** Pagination is followed to the end: every paging loop stops at an empty page, a page without
new postings or the stated total, with a safety stop at 500 pages (entry key `max_pages` caps it per board). A sitemap index is read
in full (up to 500 child sitemaps; it was 10). The providers that read one page per posting have higher defaults (`sitemap` 10000,
`jsonld_direct` 1000 postings) and a page budget: they stop starting page fetches 10 s before the board's fetch budget (`timeout_ms`,
default 35 s) runs out and keep what they read in the page cache, and the crawl makes such a board due again in the next cycle, so a
first fill of thousands of pages spreads over cycles instead of timing out. The notes of each cycle list the boards still filling and
the board fetch time (total and the slowest boards).

* **It says who it is.** Requests carry the profile's user agent (`crawl.user_agent`, default
  `Mozilla/5.0 (compatible; jobcrawl; +https://github.com/egidinas/jobcrawl)`), which names the project and where to read about it.
  Two exceptions, kept from the providers' origins: the Workday search API and the SuccessFactors Career Site Builder search are called
  with a browser user agent. robots.txt groups are matched against the profile's token in either case.
* **Each board only when due** (`interval_hours`, capped at 48 hours so a live role is confirmed before it would be marked gone; the
  reference profile polls most boards every 12 to 48 hours). LinkedIn is not crawled; Indeed, Glassdoor and XING are skipped as well.
* **Attribution.** Aggregator copies carry their source (`meta.source`, the company suffix `(via EURES)`), and the employer's own posting
  always wins over a copy.
* **Before you add a site**, read its terms of use; if they forbid automated access to job data, put the host in `crawl.opt_out_hosts`
  instead. Poll a site no more often than it needs.

## Data model

* **History** (`<data>/scan-history.tsv`): one row per posting ever seen, `url, company, title, location, first_seen, last_seen,
  status, posted`, with status `open`, `extra`, `filtered`, `dup` or `gone`. Rows change status, they are not deleted, so the history is
  a complete record of what each board listed and when.
* **Health and gates** (`source-health.json`, `probation-state.json`, `crawl-state.json`): per board, failure and empty streaks, the
  probation state and when it is next due.
* **Descriptions** (`<data>/jd/`), **metadata** (`job-meta.json`) and the **raw capture** store (`<raw>/objects`, `<raw>/index`).
* **Board files** (`jobs-index.json`, `jobs-desc-XX.json`, `jobs.json`), the match files and `config.json`, which the web app reads.

Every key is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## The full pipeline

Node 22 runs the crawler and the web app (no npm packages). The pipeline is Python 3.9 or newer.

```sh
# 1. crawl the employers of the profile into data/catalog.json, and build the board files in data/site (--build)
node crawler/run.mjs --profile profiles/aerospace --data data --build

# 2. optional, for CV and free-text matching: download EmbeddingGemma 2 into models/eg2 (not included; see NOTICE.md)
python3 scripts/fetch_model.py

# 3. optional: embed the roles (and the companies, when the profile names a catalogue) into data/vectors
#    needs requirements-embed.txt (numpy, onnxruntime, tokenizers, onnx)
python3 -m jobcrawl embed --site data/site --model-dir models/eg2 --profile profiles/aerospace

# 4. write the match files and config.json that the web app reads
python3 -m jobcrawl publish --site data/site --profile profiles/aerospace

# 5. optional, after step 3: the atlas layout (needs requirements-map.txt: umap-learn, leidenalg, igraph, scipy),
#    then publish again so the layout is copied into the match folder
python3 -m jobcrawl map --site data/site --profile profiles/aerospace
python3 -m jobcrawl publish --site data/site --profile profiles/aerospace

# 5b. optional: the geographic cartogram, areas swollen to their share of the roles (numpy; Natural Earth is downloaded once)
python3 -m jobcrawl geomap --site data/site --profile profiles/aerospace

# 6. explore (--models models only when step 2 was run)
python3 scripts/serve.py --data data/site --models models
```

The Makefile wraps these steps (`make crawl build embed publish map serve PROFILE=profiles/aerospace DATA=data`). Without steps 2
and 3 the site works on keywords alone, and there is no atlas. A scheduler runs step 1 every 20 minutes or so; each board is
fetched only when it is due.

Map images: the Atlas page has a "Save as image" button. For a large export of the whole role map and the company map:
`node scripts/export_atlas.mjs --data data/site --out exports --scale 5 [--theme neon|light]` (needs Playwright).

Publishing on a small machine (a router, a static host's build step) without numpy: build the neighbour lists where the vectors are
made (`python3 -m jobcrawl neighbours --site data/site`, written into the vectors folder); publish then copies them and needs only
the standard library.

History: `python3 -m jobcrawl traces --site data/site [--traces DIR]` after each crawl round (numpy) keeps a permanent trace of every
role that was on the board (title, company, location, URL, first and last seen, a 128-number fingerprint), in a folder best kept out of
version control, and derives the weekly trends and the atlas timeline; `publish --traces DIR` copies those two (titles and companies
only, no URLs) into the site.

### Raw capture

Set `JOBCRAWL_RAW_DIR` to keep every feed response the crawler receives, byte for byte (`crawler/rawcapture.mjs`): bodies are stored
once per content, gzipped and named by their SHA-256, and every response gets a line in a daily index (URL, method, status, content
type, hash, size, and the request body for POST calls). The board can then be rebuilt from first-party data at any time, including
the descriptions' HTML structure and provider fields the crawler does not extract. Unchanged boards cost one index line per crawl.

### Detail backfill

The crawl fetches a description only for roles that pass the title filter. `crawler/detail-backfill.mjs` fetches the detail of
every tracked posting, in or out of scope, through the same provider code, so the raw store keeps every response; nothing is
written to `jd/*.md`. `JOBCRAWL_RAW_DIR` is required (without it the fetches would be wasted).

```
node crawler/detail-backfill.mjs --profile <dir> --data <dir> [--budget 400] [--minutes 0] [--host-delay 1500] [--concurrency 4]
                                 [--host-fail-limit 5] [--statuses extra,filtered,open] [--vendors a,b] [--dry-run]
```

A run stops after `--budget` requests and is resumable: `<data>/detail-backfill.json` records every URL tried (ok, text length,
tries, next retry). The queue order is open roles without a saved text, then extra and filtered roles, then open roles whose
saved text is the clipped copy; newest first within each class. Vendors whose board response already carries every description
(Greenhouse, Ashby, Lever, Personio, Recruitee, Pinpoint, Breezy, Workable) are skipped unless named in `--vendors`. Hosts are
fetched one request at a time with `--host-delay` ms between requests (or the host's Crawl-delay when longer), `--concurrency` hosts in
parallel. `--minutes N` stops starting requests after N minutes, so a large `--budget` fits a cycle; a host whose last `--host-fail-limit`
requests of the run all failed (a vendor that times out) is left for the next run without counting those URLs as tries. A failed URL is retried
after 1, 7 and 30 days, then every 90 days. Only one run works a data directory at a time (`<data>/detail-backfill.lock`).

### USAJOBS

US federal roles come from USAJOBS itself (`crawler/providers-usajobs.mjs`), a first-party source: the Search API of data.usajobs.gov
returns every announcement of a query with its full text, so an employer entry is a query (`careers_url` of the form
`https://data.usajobs.gov/api/Search?Organization=NN&DatePosted=60`, agency codes as a semicolon list, or a www.usajobs.gov search
URL). The API needs a free key from https://developer.usajobs.gov: set `USAJOBS_API_KEY` and `USAJOBS_EMAIL` (the e-mail the key was
issued to) in the environment; without them the board fails loudly instead of reporting no roles. The announcements are public data
that may be redistributed; each role is attributed to USAJOBS (`meta.source`) and links to its announcement.

### EURES and other aggregators

EURES, the European Employment Services portal of the European Labour Authority (ELA), carries the vacancies of the national public
employment services: `crawler/providers-eures.mjs` calls the portal's own search backend. That backend is undocumented and unofficial,
so it can change or close without notice; what was observed is in [docs/sources/eures-api.md](docs/sources/eures-api.md). The
vacancies are copyright ELA, re-use authorised with ELA acknowledged as the source (https://eures.europa.eu/legal-notice_en): every
EURES role carries `meta.source = "EURES (ELA)"` and the company suffix `(via EURES)`, so the cross-listing rules treat it as a copy of
the employer's own posting. A tracked EURES board is a portal search (`provider: "eures"`, `slug: "<keyword>|<country codes>"`), read 50
vacancies per page, one page per second, newest first, at most 2,000 per crawl. In employer mode (`slug: "employer:<name>|<codes>"`;
`crawler/eures-employer-boards.mjs` writes one such board per directly tracked employer) a board collects the EURES copies of that
employer's own postings for their richer metadata, keeping only the vacancies whose employer name matches.

## Finding boards

A direct poll of an employer's own board is always preferable to an aggregator copy. The discovery tools write lists for a human to
review; none of them changes what is crawled until an entry is added to the companies file (the profiler's `splice` adds entries on
probation).

| tool | what it does |
|---|---|
| `crawler/discover.mjs` | finds boards not tracked yet from URLs you have (the history's apply links, careers pages, names), probes each live feed and prints a ready-to-paste entry |
| `crawler/ats-resolve.mjs` | finds a named employer's board by probing the slug conventions of the common ATS vendors |
| `crawler/profiler.mjs` | for sites without a known ATS: tries JSON-LD, sitemaps, RSS, repeated link groups, the page's own XHR (headless browser, optional) and a local model; follows the crawl policy (robots.txt advisory or strict, Crawl-delay, no login pages, opt-outs flagged); verifies with the provider's own fetch before it writes an entry |
| `crawler/cc-harvest.mjs` | enumerates ATS tenants from the Common Crawl index (Greenhouse, Lever, Ashby, Workday, Personio, Recruitee, Teamtailor, JOIN, BambooHR, SmartRecruiters, Workable, d.vinci, umantis, rexx, onlyfy, BITE, and SAP SuccessFactors tenants via `crawler/rmk.mjs`), probes each board once and scores it against the profile |
| `crawler/aggregator-employers.mjs` | groups the history's aggregator rows by employer and lists the ones without a direct board |

## Testing

```sh
make test                                   # both suites
node --test 'crawler/tests/*.test.mjs' 'core/tests/*.test.mjs'   # crawler (providers on fixtures, full crawls against a local server) and core
python3 -m unittest discover tests          # pipeline: board, classification, index, publish, map, traces
```

The tests use no network: provider tests run on fixtures (captured pages with personal data replaced, or synthetic ones) with `fetch`
stubbed, and the crawl tests serve their boards from `127.0.0.1`. CI ([.github/workflows/test.yml](.github/workflows/test.yml)) runs
the Node suite (crawler and core) on Node 22 and the Python suite on Python 3.9 and 3.12 on every push and pull request.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) (adding a provider with a fixture test, running the suite,
commit style) and [SECURITY.md](SECURITY.md) (egress guard, LLM endpoint rules, how to report a problem).

## Reference implementations

* https://madenetwork.de/jobs.html: the aerospace board, with Match me and the Atlas, built from the reference profile.
* https://jobs.jmeyer.space: the same data in another layout.

This repository is a standalone version of the pipeline behind the first of these. Their branding, pages and the other things
that belong to those sites are not included.

## Not included

* the site builders and the branding of the reference sites, and their event, partner and people pages;
* the private job-search pipeline that uses the crawl as its first stage;
* the LLM classifiers (the heads trained on the classified roles);
* the company enrichment scripts and the ATS intelligence page;
* model weights: `scripts/fetch_model.py` downloads them under the Gemma Terms of Use, they are never committed;
* full job texts in the demo (the demo carries 300-character excerpts only).

## Documentation

| file | what it covers |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | the stages, the crawler's state and every file format |
| [docs/ROADMAP.md](docs/ROADMAP.md) | what is done, what is left to 1.0, with acceptance criteria |
| [docs/HEADLESS.md](docs/HEADLESS.md) | unattended runs: exit codes, `run --due`, logs, metrics, systemd |
| [docs/OUTPUTS.md](docs/OUTPUTS.md) | snapshot and feed renderers (NDJSON, JSON Feed, RSS), field allowlist |
| [docs/MCP.md](docs/MCP.md) | the read-only MCP server and its tools |
| [docs/DETECT.md](docs/DETECT.md) | the detector (v1 default, v2 opt-in) and its benchmarks |
| [docs/STAGES.md](docs/STAGES.md) | the stage contract, the runner, caching, the exec adapter |
| [docs/EMBED.md](docs/EMBED.md) | the embed stage, backends, vector storage, `similar`, the optional sqlite-vec index |
| [docs/SCHEMAS.md](docs/SCHEMAS.md) | the schema reference (generated from `schemas/`); which schemas are frozen |
| [docs/PACKS.md](docs/PACKS.md) | the pack format and pinned digests |
| [docs/ATLAS_PACK.md](docs/ATLAS_PACK.md) | the atlas pack (57 board functions, encoder preset, atlasdb outbox) |
| [docs/LLM_HOOKS.md](docs/LLM_HOOKS.md) | LLM hooks, budgets, recorded verdicts, `propose-config`, `extract` |
| [docs/PURGE.md](docs/PURGE.md) | takedown, retention and compaction |
| [docs/PROFILES.md](docs/PROFILES.md) | writing a profile; [profiles/schema.md](profiles/schema.md) lists every key |
| [docs/METHODS.md](docs/METHODS.md) | the methods behind Match me and the Atlas, and what was measured |
| [docs/sources/eures-api.md](docs/sources/eures-api.md) | the EURES search backend as observed |
| [demo/README.md](demo/README.md) | the demo data, the excerpt rule and how to rebuild it |
| [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) | how to contribute; the security model and how to report |
| [CHANGELOG.md](CHANGELOG.md) | what changed, by release |
| [NOTICE.md](NOTICE.md) | third-party code, data and model terms |

## Licences

* The code is MIT licensed ([LICENSE](LICENSE), copyright 2026 jobcrawl contributors).
* Third-party code and data, and the terms of the model, are listed in [NOTICE.md](NOTICE.md).
* The demo data is public job postings; see `demo/README.md` for the terms of the excerpts and how to ask for a removal.

### Data licence

The MADE taxonomy and the title-word classifier data are public under **CC BY 4.0** ([LICENSE-DATA](LICENSE-DATA)): the 57 board functions
(`packs/atlas/data/functions.json`), the title-word model (`packs/atlas/data/function-title-model.json`) and the made-ext extensions
(`packs/atlas/data/made-ext/*.ttl`). Credit them as:

> MADE in Bavaria taxonomy (MADE Atlas, madenetwork.de contributors), CC BY 4.0

The code licence is unchanged: all code, the code that reads these files included, stays MIT. made-ext's ESCO and NACE parts keep their
own terms (see LICENSE-DATA).
