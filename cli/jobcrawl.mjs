#!/usr/bin/env node
// jobcrawl: one command line for the multitool (design §5.1). Phase 0: additive. The live crawl keeps running on crawler/crawl.mjs;
// the commands here use the new per-board path (core/) only on their own data folders, or read files.
//
// Contract: no arguments, `help`, `--help` or `-h` print the usage and exit 0 before any module that can touch the network is loaded.
// `--json` puts machine output on stdout and nothing else there. Never prompts. Exit codes: 0 ok, 1 some boards failed, 2 usage or
// config error, 3 lease held by another run.
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
const rest = argv.slice(cmd === 'help' && argv[0] !== 'help' ? 0 : 1);
const flag = (n) => rest.includes(`--${n}`);
const opt = (n, d) => (rest.includes(`--${n}`) ? rest[rest.indexOf(`--${n}`) + 1] : d);
const JSON_OUT = flag('json');

const USAGE = `jobcrawl <command> [options]

commands (phase 0):
  providers [--json]                         list the sources (ATS adapters and readers)
  smoke --out <dir> [--providers all|a,b] [--one-board] [--boards <file>] [--fail-on-degraded] [--json]
                                             read one public board per provider (crawler/smoke-boards.json), robots strict, ~1 request/s;
                                             writes <dir>/status.json (healthy, flaky, degraded, with history) and <dir>/runs/
  detect <url> [--page] [--json]             which source reads this URL; --page also fetches the page (public addresses only) and
                                             scores platform signals (fingerprints.json: hosts, CNAME, embeds, markup)
         [--detector v1|v2] [--html <file>]  detector v2 is the default (core/detect, docs/DETECT.md; v1 = the older cascade): ranked candidates with confidence and evidence,
                                             custom-board proposals (jsonld_direct, sitemap, paginated_list); --html reads a saved page
                                             (offline); --page fetches the page plus at most one follow, through the egress guard
  route [--routing <file>] [--board <name>] [--provider <id>] [--json]
                                             the strangler-fig route of a board (legacy | shadow | new)
  crawl --board <name> --profile <dir> --data <dir> [--replay <recording>] [--routing <file>] [--json]
                                             one board on the new per-board path, into its own data folder (never a live one);
                                             a live read (no --replay) needs the board routed shadow or new and the kill switch off
  dual-run --profile <dir> --data <dir> --legacy-data <dir> --replay <recording> [--routing <file>] [--ledger <file>]
           [--boards all|routed] [--companies <file>] [--lifecycle <state.json> | --no-lifecycle] [--skew-min 60] [--report <file>] [--json]
                                             shadow run from a recording (no second live crawl), compared with the legacy history
  import --profile <dir> --data <dir> --legacy-data <dir> [--companies <file>] [--boards all|routed] [--routing <file>] [--replace] [--json]
  ledger-shadow --shadow <store> --lifecycle <state.json> --ledger <file> [--routing <file>] [--companies <file>] [--max-gap-min 90] [--json]
                                             per-cycle same-fetch parity of the shadow store into the migration ledger
                                             baseline epoch from the legacy history, without events (read-only on the legacy side)
  snapshot --data <dir> [--status open|departed|all] [--store json|sqlite]
           [--format ndjson|jsonfeed|rss [--from delta|resolved] [--fields a,b] [--out <file>] [--title t] [--link url] [--feed-url url]]
                                             a full snapshot, rendered (default fields: title, company, location, url, date_posted, first_seen,
                                             excerpt; description only by naming it in --fields; private fields are refused)
                                             full read as NDJSON (header with per-board watermarks, then postings; sqlite adds the
                                             global event_id watermark)
  feed --data <dir> [--since <board=seq,...> | --since-json '{"board": seq}'] [--store json|sqlite]   committed delta events as NDJSON
  feed --data <dir> --store sqlite [--after <event_id> | --consumer <name> [--commit]] [--limit <n>]
       [--format ndjson|jsonfeed|rss [--from delta|resolved] [--fields a,b] [--out <file>]]
                                             with --format: the additions after the bookmark, rendered; --commit moves the consumer's
                                             bookmark only after the file is written (resolved stream: its own seq cursor)
                                             records after a global event_id (or a consumer's bookmark; --commit moves the bookmark
                                             to the last record written)
  bookmark get|set|list --data <dir> [--consumer <name>] [--event-id <n>] [--json]   named consumer bookmarks (sqlite store)
  store-import --data <dir> [--from <json data dir>] [--replace] [--json]
                                             JSON board states -> <data>/store.sqlite, without events (read-only on the JSON side)
  run [--profile <dir>] [--data <dir>] [--routing <file>] [--board <name>] [--replay <recording>] [--max-minutes <n>] [--every-min <n>]
      [--daemon [--interval-min <n>]] [--due [--max-boards <n>] [--board-minutes <n>] [--concurrency <n>] [--per-host <n>] [--now <iso>]
      [--isolate none|worker] [--default-interval-hours <n>]] [--metrics [host]:port] [--log-format json|text] [--log-file <file>] [--strict] [--stale-hours <n>] [--alerts <file>]
      [--store json|sqlite] [--resolve [--legacy-data <dir>]] [--json]
                                             headless run of every routed board on the new path; resumable, SIGTERM-safe, never prompts
                                             (profile and data may come from JOBCRAWL_PROFILE and JOBCRAWL_DATA); see docs/HEADLESS.md;
                                             --due (sqlite store): only the boards whose own cadence (interval_hours, next_due, failure backoff)
                                             says due, each with a hard time budget; shared host slots/cooldowns/breaker across processes
                                             --resolve (default off): then one resolver run over what the boards committed (sqlite)
  resolve --data <dir> [--store sqlite] [--profile <dir> | --companies <file>] [--legacy-data <dir>] [--rules legacy|lifecycle]
          [--batch <n>] [--max-events <n>] [--json]
                                             the cross-board resolver job (row 1.4): crosslist dups, admission, protected set, the
                                             3-day sweep and unknown, over the store's per-board events from its bookmark; one lease,
                                             one checkpoint per batch, writes the resolved/v1 stream (sqlite store only)
  resolved --data <dir> [--after <seq>] [--limit <n>] | [--groups [--status open|dup|hidden|departed|unknown]] | [--derived]
                                             the resolved/v1 stream as NDJSON, the resolver's groups, or its derived protected set
  stages list|run|status --data <dir> [--stages <file.json> | --profile <dir>] [--consumer stages] [--json]
         run [--stage <id>[,<id>]] [--since-bookmark | --all] [--corpus-version <v>] [--status open[,dup]] [--batch <n>] [--max-postings <n>]
                                             the enrichment stages (row 2B.1, docs/STAGES.md) after the resolver, in a worker process:
                                             run reads the resolved stream from the consumer's cursor (--since-bookmark, the default) or
                                             reconciles every current posting (--all: after a version or corpus bump); only stages whose
                                             cache key changed re-run; outputs go to stage_outputs with provenance stage@version (sqlite)
         [--lock <packs.lock.json>]          a stage from a pack ({ "pack": "atlas@0.1.2", "stage": ... }) or one that declares packs runs only
                                             when the pack is pinned in the lock (default: packs.lock.json beside profile.json or the stages
                                             file) and its copy in <data>/packs verifies; otherwise it and its dependents are refused (exit 2,
                                             the others run, the cursor is held). docs/PACKS.md
  packs build <dir> [--out <file.tar.gz>] | digest <dir|tar.gz>
        install <dir|tar.gz> --data <dir> (--profile <dir> | --lock <file>) [--pin] | verify [<name@version> ...] | list
                                             packs (row 2B.4, docs/PACKS.md): stage code + data with pack.json (sha256 of every file); installed
                                             into <data>/packs only when the consumer's lock pins name@version to the pack.json digest (--pin
                                             writes a missing pin, never changes one); verify re-hashes every installed file
  outbox run --data <dir> --dir <out> (--name <sink> --stages <id>[,<id>] [--no-vectors] | --pack <name@version> --sink <name>)
             [--max-rows <n>] [--json] | status --data <dir> --name <sink>
                                             the lineage outbox (row 2B.4): committed stage values (and vectors) of added or changed postings as
                                             NDJSON files with posting id, stage@version, cache key, basis; deletes for purged postings; at least
                                             once (row_id). The atlas pack's sink "atlasdb" feeds the atlasdb importer (docs/ATLAS_PACK.md)
  similar --data <dir> --id <id> [--k <n>] [--stage <id>] [--dims <n>] [--status open|all|<list>] [--accel auto|off] [--json]
                                             nearest postings by stored vectors; uses the optional sqlite-vec index when a fresh one exists
  vec-index --data <dir> [--stage <id>] [--rebuild] [--status] [--json]
                                             build or update the optional sqlite-vec index (<data>/vec-index.sqlite, a rebuildable cache;
                                             needs the sqlite-vec extension: npm optionalDependency, or JOBCRAWL_SQLITE_VEC=<path>)
                                             the k nearest postings by cosine over the stored vectors (row 2B.2, docs/EMBED.md): brute force in
                                             JS, streamed; --dims compares on the first n values (Matryoshka). Read-only; needs an embed stage run
  mcp --data <dir> [--store json|sqlite] [--allow-crawl] [--detector v1|v2] [--llm <llm.json> [--llm-allow-remote]]
                                             MCP server over stdio (JSON-RPC, newline-delimited), read-only: detect_board, get_delta,
                                             search_postings, explain_board_health; --allow-crawl adds the network tools behind the egress
                                             guard (detect_page, propose_config; discover and crawl_board answer unsupported); --llm lets
                                             propose_config ask that model (session budget in memory, the store stays read-only); docs/MCP.md
  llm propose-config <url> [--llm <llm.json>] [--llm-allow-remote] [--data <dir>] [--out <file>] [--mode auto|replay|live|off]
                     [--min-items <n>] [--profile <dir>] [--json]
                                             a provider config for an unknown careers page (row 2B.3, docs/LLM_HOOKS.md): deterministic detection
                                             first, then the model (localhost only unless --llm-allow-remote); accepted only after shape, dry-run
                                             (guarded fetch, the profile's crawl policy: robots.txt, opt-outs, Crawl-delay) and structural
                                             checks; writes a proposal file (--out, or <data>/proposals/), never
                                             companies.json. Exit 0 proposed, 1 no proposal, 2 usage, 4 store
  llm status --data <dir> [--json] | verdicts export --data <dir> [--hook <h>] [--out <file>] | verdicts import <file.jsonl> --data <dir>
                                             today's budgets per scope, recorded verdicts per hook, audit outcomes (24 h); verdicts as JSONL for
                                             replays (--mode replay never calls a model)
  purge --data <dir> (--url <url> | --id <id> | --board <name>) [--reason <text>] [--dry-run] [--json]
                                             takedown (sqlite store): removes the posting (or every posting of a board) from the posting rows,
                                             stored text, ids and aliases, event bodies, resolver rows and so from every output and the search
                                             index; records a tombstone (hashes, time, reason; no content) and a 'purged' delta event. A later
                                             run that lists it again is suppressed unless started with --allow-readmit. docs/PURGE.md
  compact --data <dir> [--profile <dir>] [--closed-days <n>] [--events-days <n>] [--vacuum auto|incremental|full|none] [--dry-run] [--json]
                                             applies retention (profile.json "retention": { "closed_days", "events_days" }; default OFF):
                                             drops the text of postings closed > n days ago, compacts events older than n days into a
                                             baseline (a bookmark older than that gets "bookmark expired, resync"), then returns freed
                                             pages; prints bytes before/after. Safe beside readers (WAL, busy timeout, BEGIN IMMEDIATE)
  doctor [--profile <dir>] [--data <dir>] [--routing <file>] [--json] [--strict]
                                             read-only checks: Node, node:sqlite, profile, user agent, data folder, routing;
                                             --strict exits 5 when a check warns

  --allow-readmit                            (run) admit postings (or boards) a takedown (purge) suppressed, lifting their tombstones
  --no-excerpt                               (crawl, run) do not store the description excerpt (stored by default for these two; opt-in elsewhere:
                                             JOBCRAWL_STORE_TEXT=1 or "store": { "excerpt": true } in profile.json)
  --keep-description                         (crawl, run, import and the store commands) also keep the full description beside the stored excerpt;
                                             same as JOBCRAWL_KEEP_DESCRIPTION=1 or "store": { "keep_description": true } in profile.json; default off

  --help, -h, help                           this text (no network, no writes)
exit codes: 0 ok, 1 some boards failed, 2 usage or config error (or a live read the routing does not allow), 3 lease or run lock held,
            4 state store error, 5 --strict found a warning (doctor, run), 130/143 interrupted by SIGINT/SIGTERM with the state consistent
environment: JOBCRAWL_ROUTE_KILL=1|true|yes|on sends every board to legacy (no live read by this tool); JOBCRAWL_ROUTING=<file>`;

const out = (obj, text) => { if (JSON_OUT) process.stdout.write(JSON.stringify(obj) + '\n'); else console.log(text ?? JSON.stringify(obj, null, 1)); };
const fail = (msg, code = 2) => { if (JSON_OUT) process.stdout.write(JSON.stringify({ error: msg }) + '\n'); else console.error(`jobcrawl ${cmd}: ${msg}`); process.exit(code); };

if (cmd === 'help' || flag('help') || rest.includes('-h')) { console.log(USAGE); process.exit(0); }
for (const name of ['data', 'profile']) {
  if (flag(name) && (!opt(name)?.trim() || opt(name).startsWith('--'))) fail(`--${name} <dir> is required`);
}
// node:sqlite (leases, the SQLite store, the queue) prints one ExperimentalWarning on Node 22; the CLI drops that warning only
(await import('../core/state/sqlite-load.mjs')).quietSqliteWarning();

const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
const { join, dirname, resolve: pathResolve } = await import('node:path');
const { fileURLToPath } = await import('node:url');
// store.keep_description: the flag, the environment or the profile; the stores and runBoard read the environment variable
// The description excerpt is opt-in: on for run and crawl (unless --no-excerpt), or with store.excerpt in the profile, or JOBCRAWL_STORE_TEXT=1.
if (flag('keep-description')) process.env.JOBCRAWL_KEEP_DESCRIPTION = '1';
let profileStore = {};
if (opt('profile')) { try { profileStore = JSON.parse(readFileSync(join(pathResolve(opt('profile')), 'profile.json'), 'utf8')).store ?? {}; } catch {} }
if (!process.env.JOBCRAWL_KEEP_DESCRIPTION && profileStore.keep_description === true) process.env.JOBCRAWL_KEEP_DESCRIPTION = '1';
if (!flag('no-excerpt') && (cmd === 'run' || cmd === 'crawl' || profileStore.excerpt === true)) process.env.JOBCRAWL_STORE_TEXT ||= '1';
const { gunzipSync } = await import('node:zlib');

function guardDataDir(dir) {
  if (!dir) fail('--data <dir> is required');
  const d = pathResolve(dir);
  if (existsSync(join(d, 'scan-history.tsv')) || existsSync(join(d, 'crawl-state.json'))) fail(`${d} holds a legacy crawl state (scan-history.tsv / crawl-state.json); the new path never writes into a legacy data folder`);
  return d;
}
function loadRecordedRun(recDir, board, boardKey) {
  const f = join(recDir, 'lists', `${boardKey(board)}.json.gz`);
  if (!existsSync(f)) return null;
  const l = JSON.parse(gunzipSync(readFileSync(f)).toString('utf8'));
  return { ok: true, items: l.items, complete: l.complete !== false, emptyOk: l.emptyOk === true, provider: l.provider, recorded_at: l.t };
}
function companiesOf(profileDir) {
  const { loadProfile } = PROFILE_MOD;
  const p = loadProfile(profileDir);
  if (!p) fail('--profile <dir> is required');
  const file = opt('companies') ? pathResolve(opt('companies')) : p.companiesFile;
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const seen = new Set();
  return { profile: p, companies: (cfg.tracked_companies ?? []).filter((e) => e.enabled !== false && e.name && !seen.has(e.name) && seen.add(e.name)) };
}
/** The per-board outcome lines of a recording (bench/record.mjs boards.jsonl): Map(board -> line). */
function recordedOutcomes(recDir) {
  const f = join(recDir, 'boards.jsonl'), m = new Map();
  if (existsSync(f)) for (const l of readFileSync(f, 'utf8').split('\n')) { try { const o = JSON.parse(l); m.set(o.board, o); } catch {} }
  return m;
}
let PROFILE_MOD;
const storeKind = () => { const k = opt('store', process.env.JOBCRAWL_STORE || 'json'); if (k !== 'json' && k !== 'sqlite') fail(`--store expects json or sqlite (got "${k}")`); return k; };
/** Where packs are installed and the lock that pins them: --lock, else packs.lock.json beside --profile's profile.json, else in baseDir. */
function packsConfig(baseDir = null) {
  const lockFile = opt('lock') ? pathResolve(opt('lock')) : opt('profile') ? join(pathResolve(opt('profile')), 'packs.lock.json') : baseDir ? join(baseDir, 'packs.lock.json') : null;
  const d = opt('data') ?? process.env.JOBCRAWL_DATA ?? null;
  return { lockFile, dataDir: d ? pathResolve(d) : null };
}
async function openStoreOr(data, kind, code = 4) {
  const { openStore } = await import('../core/state/store.mjs');
  try { return await openStore(data, { kind, keepDescription: /^(1|true|yes|on)$/i.test(process.env.JOBCRAWL_KEEP_DESCRIPTION ?? ''), storeText: /^(1|true|yes|on)$/i.test(process.env.JOBCRAWL_STORE_TEXT ?? '') }); } catch (e) { fail(e.message, code); }
}

/** Resolver config: the registry entries (aggregator boards, providers, probation) and the catalogue names, from --profile or --companies. */
async function resolverConfig() {
  let companies = [], catalogue = [];
  if (opt('profile')) {
    PROFILE_MOD ??= await import('../crawler/profile.mjs');
    let p;
    try { ({ profile: p, companies } = companiesOf(opt('profile'))); } catch (e) { fail(`profile: ${e.message}`); }
    catalogue = (await import('../crawler/relevance.mjs')).loadCatalogueNames(p.catalogueFile);
  } else if (opt('companies')) {
    try { companies = JSON.parse(readFileSync(pathResolve(opt('companies')), 'utf8')).tracked_companies ?? []; } catch (e) { fail(`--companies: ${e.message}`); }
  }
  return { companies, catalogue };
}
/** Resolver facts: from a legacy data folder (read-only) with --legacy-data, else from the events' own fields. */
async function resolverFacts(config) {
  const f = await import('../core/resolve/facts.mjs');
  if (!opt('legacy-data')) return f.defaultFacts;
  const dir = pathResolve(opt('legacy-data'));
  if (!existsSync(join(dir, 'scan-history.tsv'))) fail(`--legacy-data ${dir} has no scan-history.tsv`);
  const { isAggregatorEntry, isAggregatorRow } = await import('../crawler/crosslist.mjs');
  const boardNames = new Set(config.companies.filter(isAggregatorEntry).map((c) => c.name));
  return f.legacyFacts(dir, { isAggregator: (row) => isAggregatorRow(row, boardNames) });
}

/** Output options of snapshot/feed --format: format, source stream, field allowlist (private fields refused, exit 2), render options. */
async function outputOptions() {
  const { FORMATS } = await import('../core/outputs/render.mjs');
  const { parseFields, FieldError } = await import('../core/outputs/fields.mjs');
  const { SOURCES } = await import('../core/outputs/source.mjs');
  const format = opt('format');
  if (!FORMATS.includes(format)) fail(`--format expects ${FORMATS.join(', ')} (got "${format}")`);
  const from = opt('from', 'delta');
  if (!SOURCES.includes(from)) fail(`--from expects ${SOURCES.join(' or ')} (got "${from}")`);
  let fields;
  try { fields = parseFields(opt('fields')); } catch (e) { if (e instanceof FieldError) fail(e.message); throw e; }
  const now = opt('now') ? new Date(opt('now')) : new Date();
  if (Number.isNaN(now.getTime())) fail(`--now expects an ISO time (got "${opt('now')}")`);
  const r = { fields, from, now };
  for (const [k, n] of [['title', 'title'], ['link', 'link'], ['feedUrl', 'feed-url'], ['description', 'description']]) if (opt(n)) r[k] = opt(n);
  return { format, from, out: opt('out'), render: r };
}
function writeOutput(file, text) {
  if (!file) { process.stdout.write(text); return; }
  const f = pathResolve(file);
  try { writeFileSync(f, text); } catch (e) { fail(`--out ${f}: ${e.message}`, 4); }
}

switch (cmd) {
  case 'providers': {
    const { providers } = await import('../crawler/providers.mjs');
    const rows = Object.entries(providers).map(([id, p]) => ({ id, detail: typeof p.fetchDescription === 'function', detects: typeof p.detect === 'function' }));
    out(JSON_OUT ? { providers: rows } : null, `${rows.length} sources\n` + rows.map((r) => `${r.id}${r.detail ? ' (detail)' : ''}`).join('\n'));
    break;
  }
  case 'detect': {
    const url = rest.find((a) => !a.startsWith('--'));
    if (!url) fail('detect <url>');
    const detector = opt('detector') ?? 'v2';
    if (!['v1', 'v2'].includes(detector)) fail(`--detector expects v1 or v2 (got "${detector}")`);
    if (detector === 'v2') {
      const { detect } = await import('../core/detect/index.mjs');
      let html;
      if (opt('html')) { try { html = readFileSync(opt('html'), 'utf8'); } catch (e) { fail(`--html: ${e.message}`); } }
      const res = await detect({ url, html, allowFetch: flag('page') && !html, follow: 1 });
      const shown = res.candidates.slice(0, 10);
      // `hits` keeps the shape `detect --json` had under v1 ({ url, hits }), so a consumer of the old output keeps working; `candidates` is the full v2 record
      const hits = res.candidates.slice(0, 20).map((c) => ({ provider: c.provider, slug: c.slug, confidence: c.confidence, kind: c.kind, ...(c.platform ? { platform: c.platform } : {}), evidence: c.evidence.map((e) => ({ type: 'v2', kind: e.kind, value: e.value })), ...(c.config ? { config: c.config } : {}) }));
      out({ url, detector, hits, candidates: res.candidates.slice(0, 20), fetched: res.fetched, ...(res.error ? { error: res.error } : {}) },
        shown.length ? shown.map((c) => `${c.provider ?? `(${c.platform})`}:${c.slug ?? '-'}  ${c.confidence}  [${c.evidence.map((e) => e.kind).join(',')}]${c.config ? '  proposed config' : ''}`).join('\n') : (res.error ? `no source recognised (${res.error})` : 'no source recognised'));
      break;
    }
    // crawler/profiler/detect-page.mjs: URL match, and with --page the page through the SSRF guard, link fingerprints and detector v2
    const { detectPage } = await import('../crawler/profiler/detect-page.mjs');
    const res = await detectPage(url, { page: flag('page') });
    out(res, res.hits.length ? res.hits.map((h) => `${h.provider}:${h.slug} (${h.evidence.map((e) => e.type).join(',')})`).join('\n') : 'no source recognised');
    break;
  }
  case 'mcp': {
    if (!opt('data')) fail('--data <dir> is required');
    if (opt('store') && !['json', 'sqlite'].includes(opt('store'))) fail(`--store expects json or sqlite (got "${opt('store')}")`);
    const { runMcp } = await import('../core/mcp/serve.mjs');
    if (opt('detector') && !['v1', 'v2'].includes(opt('detector'))) fail(`--detector expects v1 or v2 (got "${opt('detector')}")`);
    let llm = null;
    if (opt('llm')) {
      const { loadLlmFile } = await import('../core/ai/llm.mjs');
      try { llm = await loadLlmFile(pathResolve(opt('llm'))); } catch (e) { fail(e.message); }
      if (flag('llm-allow-remote')) llm = { ...llm, allowRemote: true };
      if (!flag('allow-crawl')) console.error('jobcrawl mcp: --llm is used only by propose_config, which needs --allow-crawl');
    }
    try { await runMcp({ data: pathResolve(opt('data')), store: opt('store'), allowCrawl: flag('allow-crawl'), detector: opt('detector') ?? 'v2', llm }); } catch (e) { fail(e.message, 4); }
    break;
  }
  case 'llm': {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : null;
    if (!['propose-config', 'status', 'verdicts'].includes(sub)) fail('llm propose-config <url> | status | verdicts export|import (docs/LLM_HOOKS.md)');
    const L = await import('../core/ai/ledger.mjs');
    // the ledger lives in an EXISTING SQLite store (its tables are created on first use); a folder without store.sqlite is never turned into one
    const ledgerAt = async (required) => {
      const d = opt('data') ?? process.env.JOBCRAWL_DATA;
      if (!d) { if (required) fail('--data <dir> is required'); return null; }
      const data = guardDataDir(d);
      const file = join(data, 'store.sqlite');
      if (!existsSync(file)) { if (required) fail(`${data} has no SQLite store (store.sqlite); the LLM ledger lives in one`, 4); console.error(`jobcrawl llm: ${data} has no store.sqlite: budgets and recorded verdicts are kept for this process only`); return { data, ledger: null }; }
      try { return { data, ledger: await L.openLedger(file) }; } catch (e) { fail(`ledger in ${data}: ${e.message}`, 4); }
    };
    if (sub === 'status') {
      const { ledger } = await ledgerAt(true);
      const st = ledger.status();
      ledger.close();
      out(st, [`llm budget ${st.day} (UTC):`, ...(st.budget.length ? st.budget.map((b) => `  ${b.scope}\tcalls ${b.calls}\ttokens ${b.tokens}`) : ['  (no calls today)']),
        'recorded verdicts:', ...(st.verdicts.length ? st.verdicts.map((v) => `  ${v.hook}\t${v.model}\t${v.n}`) : ['  (none)']),
        'audit (24 h):', ...(st.audit.length ? st.audit.map((a) => `  ${a.hook}\t${a.outcome}\t${a.n}`) : ['  (none)'])].join('\n'));
      break;
    }
    if (sub === 'verdicts') {
      const op = rest[1];
      if (!['export', 'import'].includes(op)) fail('llm verdicts export|import');
      const { ledger } = await ledgerAt(true);
      if (op === 'export') {
        const rows = ledger.exportVerdicts({ hook: opt('hook') ?? null });
        ledger.close();
        writeOutput(opt('out'), L.verdictsToJsonl(rows));
        if (opt('out')) console.error(`jobcrawl llm: ${rows.length} verdict(s) written to ${pathResolve(opt('out'))}`);
        break;
      }
      const file = rest[2] && !rest[2].startsWith('--') ? rest[2] : fail('llm verdicts import <file.jsonl> --data <dir>');
      let rows;
      try { rows = L.readVerdictsJsonl(pathResolve(file)); } catch (e) { ledger.close(); fail(e.message); }
      for (const r of rows) ledger.putVerdict(r);
      ledger.close();
      out({ imported: rows.length }, `${rows.length} verdict(s) imported`);
      break;
    }
    // propose-config
    const VALUED = new Set(['--llm', '--data', '--out', '--mode', '--min-items', '--profile']);
    const url = rest.slice(1).find((a, i, arr) => !a.startsWith('--') && !(i > 0 && VALUED.has(arr[i - 1])));
    if (!url) fail('llm propose-config <url>');
    const { MODES } = await import('../core/ai/hook.mjs');
    if (opt('mode') && !MODES.includes(opt('mode'))) fail(`--mode expects ${MODES.join(', ')} (got "${opt('mode')}")`);
    const minItems = opt('min-items') ? Number(opt('min-items')) : 3;
    if (!(Number.isInteger(minItems) && minItems >= 2 && minItems <= 50)) fail('--min-items expects a whole number 2..50');
    let client = null, cfg = null;
    if (opt('llm')) {
      const { loadLlmFile, createLlmClient } = await import('../core/ai/llm.mjs');
      try { cfg = await loadLlmFile(pathResolve(opt('llm'))); if (flag('llm-allow-remote')) cfg = { ...cfg, allowRemote: true }; client = createLlmClient(cfg); } catch (e) { fail(e.message); }
    }
    const mode = opt('mode') ?? cfg?.mode ?? 'auto';
    if (!MODES.includes(mode)) fail(`llm config: mode must be one of ${MODES.join(', ')}`);
    const at = await ledgerAt(false);
    const ledger = at?.ledger ?? new L.MemoryLedger();
    if (!at) console.error('jobcrawl llm: no --data: budgets and recorded verdicts are kept for this process only');
    const { proposeConfig } = await import('../core/ai/propose-config.mjs');
    // the crawl policy of the profile (robots mode, per-host modes, opt-out hosts), memory only (no audit or cache files written)
    let policy = {};
    if (opt('profile')) {
      PROFILE_MOD ??= await import('../crawler/profile.mjs');
      const { policyFromProfile } = await import('../crawler/policy.mjs');
      try { policy = { ...policyFromProfile(PROFILE_MOD.loadProfile(opt('profile')), null), httpCache: null }; } catch (e) { ledger.close(); fail(`profile: ${e.message}`); }
    }
    let r;
    try { r = await proposeConfig(url, { client, ledger, mode, policy, budget: cfg?.budget ?? null, minItems, log: (m) => console.error(m) }); }
    finally { ledger.close(); }
    let file = opt('out') ? pathResolve(opt('out')) : null;
    if (!file && at && r.status === 'proposed') {
      const { mkdirSync } = await import('node:fs');
      const { createHash } = await import('node:crypto');
      const dir = join(at.data, 'proposals');
      mkdirSync(dir, { recursive: true });
      const host = (() => { try { return new URL(r.final_url ?? url).hostname.replace(/[^a-z0-9.-]+/gi, '_'); } catch { return 'page'; } })();
      file = join(dir, `${host}-${createHash('sha256').update(JSON.stringify(r.entry)).digest('hex').slice(0, 10)}.json`);
    }
    if (file) { try { writeFileSync(file, JSON.stringify(r, null, 1) + '\n'); r.file = file; } catch (e) { fail(`--out ${file}: ${e.message}`, 4); } }
    out(r, r.status === 'proposed'
      ? `proposed (${r.method}, ${r.from}): ${r.entry.provider}${r.entry.slug ? `:${r.entry.slug}` : ''}; ${r.checks.n} item(s), ${r.checks.job_like} job-like; e.g. ${r.samples.slice(0, 3).map((s) => s.title).join(' | ')}${file ? `\nproposal: ${file} (not applied)` : ''}`
      : `no proposal (${r.status}${r.error ? `: ${r.error}` : ''})${r.llm?.degraded ? `; model: ${r.llm.degraded}` : ''}${(r.tried ?? []).length ? `\ntried: ${r.tried.map((x) => `${x.from} ${x.provider} ${x.stage}${x.reasons?.length ? ` (${x.reasons[0]})` : ''}`).join('; ')}` : ''}`);
    process.exit(r.status === 'proposed' ? 0 : r.status === 'refused' ? 2 : 1);
  }
  case 'route': {
    const { loadRouting, routeFor } = await import('../core/route/router.mjs');
    let routing;
    try { routing = loadRouting(opt('routing')); } catch (e) { fail(e.message); }
    const r = routeFor(routing, { board: opt('board'), provider: opt('provider') });
    out({ ...r, routing: opt('routing') ?? null }, `${r.route} (${r.why})`);
    break;
  }
  case 'crawl': {
    const board = opt('board');
    if (!board) fail('--board <name> is required');
    const data = guardDataDir(opt('data'));
    PROFILE_MOD = await import('../crawler/profile.mjs');
    const { profile, companies } = companiesOf(opt('profile'));
    const entry = companies.find((e) => e.name === board);
    if (!entry) fail(`no enabled board named "${board}" in ${profile.companiesFile}`);
    const { boardKey } = await import('../core/state/board-store.mjs');
    let read;
    if (opt('replay')) { read = loadRecordedRun(pathResolve(opt('replay')), board, boardKey); if (!read) fail(`board "${board}" is not in the recording ${opt('replay')}`); }
    else {
      // a live read obeys the strangler-fig façade: kill switch off and the board routed shadow or new
      const { loadRouting, routeFor } = await import('../core/route/router.mjs');
      let routing;
      try { routing = loadRouting(opt('routing') ?? process.env.JOBCRAWL_ROUTING); } catch (e) { fail(e.message); }
      const { resolve: resolveEntry } = await import('../crawler/providers.mjs');
      const rt = routeFor(routing, { board, provider: resolveEntry(entry)?.provider ?? null });
      if (rt.route === 'legacy') fail(`board "${board}" is routed legacy (${rt.why}): no live read on the new path (use --replay, or route it shadow)`);
      (await import('../crawler/useragent.mjs')).setUserAgent(profile.userAgent);
      const pol = await import('../crawler/policy.mjs');
      pol.configurePolicy({ ...pol.policyFromProfile(profile, data) });
      pol.installGuard({ egress: true });   // new path: the egress guard sits inside the policy guard, so robots.txt and policy redirects pass it (JOBCRAWL_ALLOW_PRIVATE_TARGETS=1 opts out)
      (await import('../crawler/providers.mjs')).setCacheDir(join(data, 'cache'));
    }
    const { runBoard } = await import('../core/run-board.mjs');
    const r = await runBoard(data, entry, { read });
    if (r.skipped) fail(r.skipped, 3);
    const counts = {};
    for (const e of r.events) counts[e.op] = (counts[e.op] ?? 0) + 1;
    out({ board, ok: r.run.ok, error: r.run.error ?? null, seqFrom: r.seqFrom, seqTo: r.seqTo, counts },
      `${board}: ${r.run.ok ? 'ok' : `failed (${r.run.error?.cls})`}; events ${JSON.stringify(counts)}; seq ${r.seqFrom}..${r.seqTo}`);
    process.exit(r.run.ok ? 0 : 1);
  }
  case 'dual-run': {
    const data = guardDataDir(opt('data'));
    const legacy = opt('legacy-data'), rec = opt('replay');
    if (!legacy || !rec) fail('--legacy-data <dir> and --replay <recording> are required (shadow runs replay a recording; they never crawl live)');
    if (pathResolve(legacy) === data) fail('--data must differ from --legacy-data');
    PROFILE_MOD = await import('../crawler/profile.mjs');
    const { companies } = companiesOf(opt('profile'));
    const { loadRouting, routeFor } = await import('../core/route/router.mjs');
    const { legacyRowsByBoard, compareBoard, byProvider, PARITY_SCHEMA, lifecycleIndex, lifecycleFirstSeen, historyRowsForUrls } = await import('../core/route/parity.mjs');
    const { loadLedger, saveLedger, recordParity, ledgerSummary } = await import('../core/route/ledger.mjs');
    const { boardKey } = await import('../core/state/board-store.mjs');
    const { runBoard } = await import('../core/run-board.mjs');
    const { openPostings, LEGACY_RULES } = await import('../core/delta/board-delta.mjs');
    const { resolve } = await import('../crawler/providers.mjs');
    let routing;
    try { routing = loadRouting(opt('routing')); } catch (e) { fail(e.message); }
    const all = opt('boards', 'routed') === 'all';
    const picked = companies.map((e) => ({ e, provider: resolve(e)?.provider ?? null }))
      .filter(({ e, provider }) => all || routeFor(routing, { board: e.name, provider }).route !== 'legacy');
    const t0 = Date.now();
    console.error(`[dual-run] start boards=${picked.length} replay=${rec} legacy=${legacy} data=${data}`);
    const outcomes = recordedOutcomes(pathResolve(rec));
    // The legacy side: with --lifecycle (or <legacy data>/lifecycle/state.json when present) the legacy crawl's latest answer of the SAME
    // board, attributed by url, with its fetch time (the gap to the replayed answer is reported; a differing board with a gap over
    // --skew-min minutes is 'skew', not 'fail'); otherwise the history rows of the board's company name (the first method).
    const lcFile = opt('lifecycle') ? pathResolve(opt('lifecycle')) : join(pathResolve(legacy), 'lifecycle', 'state.json');
    const useLc = !flag('no-lifecycle') && existsSync(lcFile);
    const skewMin = Number(opt('skew-min', 60));
    let legacyRows, fetches = null, urlBoard = null, firstSeen = null;
    try {
      if (useLc) {
        const idx = lifecycleIndex(lcFile);
        urlBoard = idx.urlBoard;
        fetches = new Map(picked.map(({ e }) => [e.name, idx.fetches.get(e.name)]).filter(([, f]) => f));
        firstSeen = lifecycleFirstSeen(join(dirname(lcFile), 'events'), [...fetches.values()].flatMap((f) => f.urls));
        const rowsByUrl = await historyRowsForUrls(join(pathResolve(legacy), 'scan-history.tsv'), [...fetches.values()].flatMap((f) => f.urls));
        legacyRows = new Map([...fetches].map(([b, f]) => [b, f.urls.map((u) => rowsByUrl.get(u) ?? { url: u, title: '', location: '' })]));
      } else legacyRows = await legacyRowsByBoard(join(pathResolve(legacy), 'scan-history.tsv'), picked.map(({ e }) => e.name));
    } catch (e) { fail(e.message); }
    console.error(`[dual-run] legacy side: ${useLc ? `lifecycle state ${lcFile} (latest fetch per board)` : 'history by company name'}`);
    const reports = [];
    let k = 0;
    for (const { e, provider } of picked) {
      const read = loadRecordedRun(pathResolve(rec), e.name, boardKey);
      const recLine = outcomes.get(e.name);
      if (!read && recLine && !recLine.ok) reports.push({ board: e.name, provider, error: `recorded failure ${recLine.cls ?? 'OTHER'}` });
      else if (!read) reports.push({ board: e.name, provider, error: 'not in the recording' });
      else {
        const r = await runBoard(data, e, { read, rules: LEGACY_RULES });
        if (r.skipped) reports.push({ board: e.name, provider, error: r.skipped });
        else {
          const f = fetches?.get(e.name);
          const c = compareBoard(legacyRows.get(e.name) ?? [], openPostings(r.state), { sameFetch: useLc, ownBoard: e.name, urlBoard, complete: read.complete !== false, newAt: read.recorded_at ? Date.parse(read.recorded_at) : null, firstSeen });
          if (useLc && !f && c.verdict !== 'empty') c.verdict = 'no-legacy';   // the legacy crawl has no answer of this board (probation-disabled, not due, ...)
          const gap = f && read.recorded_at ? Math.round(Math.abs(Date.parse(read.recorded_at) - f.at) / 60000) : null;
          if (useLc && (c.verdict === 'fail' || c.verdict === 'near') && gap != null && gap > skewMin) c.verdict = 'skew';
          reports.push({ board: e.name, provider, ...c, ...(useLc ? { gap_min: gap, legacy_fetch: f ? new Date(f.at).toISOString() : null } : {}) });
        }
      }
      if (++k % 100 === 0) console.error(`[dual-run] ${k}/${picked.length} boards, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
    const report = { schema: PARITY_SCHEMA, t: new Date().toISOString(), source: `replay:${rec}`, boards: reports, providers: byProvider(reports) };
    if (opt('report')) writeFileSync(pathResolve(opt('report')), JSON.stringify(report, null, 1));
    let summary = null;
    if (opt('ledger')) {
      const lf = pathResolve(opt('ledger'));
      const ledger = recordParity(loadLedger(lf), reports, routing);
      saveLedger(lf, ledger);
      summary = ledgerSummary(ledger);
    }
    const v = { pass: 0, near: 0, fail: 0, skew: 0, incomplete: 0, 'no-legacy': 0, empty: 0, error: 0 };
    for (const r of reports) v[r.error ? 'error' : r.verdict]++;
    console.error(`[dual-run] result boards=${reports.length} ${JSON.stringify(v)} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    out({ verdicts: v, ledger: summary, report: opt('report') ?? null }, `verdicts ${JSON.stringify(v)}${summary ? `; ledger ${JSON.stringify(summary)}` : ''}`);
    process.exit(v.error ? 1 : 0);
  }
  case 'import': {
    const data = guardDataDir(opt('data'));
    const legacy = opt('legacy-data');
    if (!legacy) fail('--legacy-data <dir> is required (read-only: its scan-history.tsv)');
    if (pathResolve(legacy) === data) fail('--data must differ from --legacy-data');
    PROFILE_MOD = await import('../crawler/profile.mjs');
    const { companies } = companiesOf(opt('profile'));
    let boards = companies.map((e) => e.name);
    if (opt('boards', 'all') === 'routed') {
      const { loadRouting, routeFor } = await import('../core/route/router.mjs');
      const { resolve } = await import('../crawler/providers.mjs');
      let routing;
      try { routing = loadRouting(opt('routing') ?? process.env.JOBCRAWL_ROUTING); } catch (e) { fail(e.message); }
      boards = companies.filter((e) => routeFor(routing, { board: e.name, provider: resolve(e)?.provider ?? null }).route !== 'legacy').map((e) => e.name);
    }
    const { importBaseline } = await import('../core/route/baseline.mjs');
    let sum;
    try { sum = await importBaseline({ historyFile: join(pathResolve(legacy), 'scan-history.tsv'), root: data, boards, replace: flag('replace'), log: (m) => console.error(m) }); }
    catch (e) { fail(e.message); }
    out(sum, `imported ${sum.imported} boards, replaced ${sum.replaced} (${sum.rows} rows), kept ${sum.kept}, lease busy ${sum.busy}, without rows ${sum.empty}`);
    if (sum.busy) process.exit(3);
    break;
  }
  case 'ledger-shadow': {
    // Per-cycle parity of the shadow store against the legacy crawl's answer of the SAME fetch (lifecycle state), into the ledger: a
    // board earns a pass when the postings the shadow saw in its last read equal the urls of the legacy fetch of that cycle (shared
    // postings excluded). Only a legacy fetch at most --max-gap-min (90) minutes before the shadow's read and newer than the last one
    // recorded for the board counts, so each fetch is recorded once. Read-only on the shadow store and the lifecycle state.
    const store = opt('shadow'), lc = opt('lifecycle'), lf = opt('ledger');
    if (!store || !lc || !lf) fail('--shadow <store> --lifecycle <state.json> --ledger <file> are required');
    const maxGap = Number(opt('max-gap-min', 90)) * 60000;
    const { lifecycleIndex, compareBoard } = await import('../core/route/parity.mjs');
    const { loadLedger, saveLedger, recordParity, ledgerSummary } = await import('../core/route/ledger.mjs');
    const { loadRouting } = await import('../core/route/router.mjs');
    const { listBoards, boardKey } = await import('../core/state/board-store.mjs');
    let routing;
    // the routes the ledger records come from this file: without it every board would be rewritten to 'legacy' (and its since reset)
    const routingFile = opt('routing') ?? process.env.JOBCRAWL_ROUTING;
    if (!routingFile) fail('ledger-shadow needs --routing <file> (or JOBCRAWL_ROUTING): the ledger records the route of each board from it');
    try { routing = loadRouting(routingFile); } catch (e) { fail(e.message); }
    const idx = lifecycleIndex(pathResolve(lc));
    const ledger = loadLedger(pathResolve(lf));
    // the provider of each board (for the provider routes in the ledger), from --companies when given. Only enabled entries count (the
    // crawl reads no other; a disabled duplicate used to win as the last entry: "Agility Robotics" greenhouse + disabled pinpoint was
    // recorded as pinpoint/legacy). A name with enabled entries of two providers is ambiguous: the lifecycle state keys urls by board
    // name, so its last fetch may be either entry's and same-fetch parity is undefined; such a board is skipped (counted), never recorded.
    // The board's crawl interval sets the age limit of its parity records (ledger.mjs cadenceMaxAgeH): a board read every 48 h can
    // never show 3 passes within 72 h.
    const { cadenceMaxAgeH } = await import('../core/route/ledger.mjs');
    const providerOf = new Map(), ambiguous = new Set(), maxAgeOf = new Map();
    if (opt('companies')) {
      const { resolve: resolveEntry } = await import('../crawler/providers.mjs');
      for (const e of JSON.parse(readFileSync(pathResolve(opt('companies')), 'utf8')).tracked_companies ?? []) {
        if (!e?.name || e.enabled === false) continue;
        const p = resolveEntry(e)?.provider ?? e.provider ?? null;
        if (providerOf.has(e.name) && providerOf.get(e.name) !== p) ambiguous.add(e.name);
        providerOf.set(e.name, p);
        maxAgeOf.set(e.name, cadenceMaxAgeH(e.interval_hours));
      }
    }
    const reports = [], skipped = { no_read: 0, no_fetch: 0, gap: 0, recorded: 0, ambiguous: 0 };
    for (const board of listBoards(pathResolve(store))) {
      if (ambiguous.has(board)) { skipped.ambiguous++; continue; }
      // read-only: state.json as committed (openBoard could repair a log a running shadow hook is just committing)
      let st;
      try { st = JSON.parse(readFileSync(join(pathResolve(store), 'boards', boardKey(board), 'state.json'), 'utf8')); } catch { skipped.no_read++; continue; }
      const readAt = Date.parse(st.last_ok ?? '');
      if (!readAt) { skipped.no_read++; continue; }
      const f = idx.fetches.get(board);
      if (!f) { skipped.no_fetch++; continue; }
      if (f.at > readAt || readAt - f.at > maxGap) { skipped.gap++; continue; }
      if ((ledger.boards[board]?.last_fetch ?? 0) >= f.at) { skipped.recorded++; continue; }
      const seen = Object.entries(st.postings).filter(([, p]) => p.status === 'open' && Date.parse(p.last_seen) === readAt).map(([id, p]) => ({ id, ...p }));
      const c = compareBoard(f.urls.map((u) => ({ url: u, title: '', location: '' })), seen, { sameFetch: true, ownBoard: board, urlBoard: idx.urlBoard });
      reports.push({ board, provider: providerOf.get(board) ?? null, ...c, legacy_fetch: new Date(f.at).toISOString(), max_age_h: maxAgeOf.get(board) ?? null });
      (ledger.boards[board] ??= { provider: providerOf.get(board) ?? null, route: 'legacy', since: new Date().toISOString(), parity: [] }).last_fetch = f.at;
    }
    recordParity(ledger, reports, routing);
    saveLedger(pathResolve(lf), ledger);
    const v = {};
    for (const r of reports) v[r.verdict] = (v[r.verdict] ?? 0) + 1;
    const summary = ledgerSummary(ledger);
    console.error(`[ledger-shadow] recorded ${reports.length} board(s) ${JSON.stringify(v)}; skipped ${JSON.stringify(skipped)}; ledger ${JSON.stringify(summary)}`);
    out({ recorded: reports.length, verdicts: v, skipped, ledger: summary, failing: reports.filter((r) => r.verdict !== 'pass' && r.verdict !== 'empty').map((r) => ({ board: r.board, verdict: r.verdict, only_legacy: r.only_legacy, only_new: r.only_new })) },
      `recorded ${reports.length}: ${JSON.stringify(v)}; eligible ${summary.eligible}`);
    break;
  }
  case 'snapshot': {
    const data = pathResolve(opt('data') ?? fail('--data <dir> is required'));
    const st = opt('status', 'open');
    if (opt('format')) {
      const o = await outputOptions();
      const store = await openStoreOr(data, o.from === 'resolved' ? 'sqlite' : storeKind());
      let text;
      try {
        const { readSnapshot } = await import('../core/outputs/source.mjs');
        const { render } = await import('../core/outputs/render.mjs');
        const snap = readSnapshot(store, { from: o.from, status: st });
        text = render(o.format, snap.records, { ...o.render, kind: 'snapshot', watermark: snap.header.watermark });
      } catch (e) { store.close(); fail(e.message, 4); }
      store.close();
      writeOutput(o.out, text);
      break;
    }
    if (opt('fields') != null || opt('from') != null || opt('out') != null) fail('--fields, --from and --out need --format ndjson|jsonfeed|rss');
    const store = await openStoreOr(data, storeKind());
    for (const line of store.snapshot({ status: st === 'all' ? null : st })) process.stdout.write(JSON.stringify(line) + '\n');
    store.close();
    break;
  }
  case 'feed': {
    const data = pathResolve(opt('data') ?? fail('--data <dir> is required'));
    let since;
    if (opt('since-json')) { try { since = JSON.parse(opt('since-json')); } catch (e) { fail(`--since-json: ${e.message}`); } }
    else since = Object.fromEntries(String(opt('since', '')).split(',').filter(Boolean).map((p) => { const i = p.lastIndexOf('='); return [p.slice(0, i), Number(p.slice(i + 1))]; }));
    if (opt('format')) {
      const o = await outputOptions();
      const store = await openStoreOr(data, 'sqlite');
      const consumer = opt('consumer');
      let text, res;
      try {
        const src = await import('../core/outputs/source.mjs');
        const { render } = await import('../core/outputs/render.mjs');
        const after = consumer ? src.bookmarkGet(store, consumer, o.from) : Number(opt('after', 0));
        if (!(after >= 0)) fail(`--after expects a cursor >= 0 (got "${opt('after')}")`);
        res = src.readAfter(store, { from: o.from, after, limit: Number(opt('limit', 1000)) });
        text = render(o.format, res.records, { ...o.render, kind: 'delta', watermark: { from: after, to: res.last } });
        writeOutput(o.out, text);
        if (consumer && flag('commit') && res.last > after) src.bookmarkSet(store, consumer, o.from, res.last);
      } catch (e) { store.close(); fail(e.message, 4); }
      store.close();
      break;
    }
    if (opt('fields') != null || opt('from') != null || opt('out') != null) fail('--fields, --from and --out need --format ndjson|jsonfeed|rss');
    const store = await openStoreOr(data, storeKind());
    if (opt('after') != null || opt('consumer')) {
      if (store.kind !== 'sqlite') fail('--after and --consumer need --store sqlite (a global event_id)');
      const consumer = opt('consumer');
      const after = consumer ? store.bookmarkGet(consumer) : Number(opt('after'));
      if (!(after >= 0)) fail(`--after expects an event_id >= 0 (got "${opt('after')}")`);
      let recs;
      try { recs = store.events({ after, limit: Number(opt('limit', 1000)) }); } catch (e) { store.close(); fail(e.message, 4); }
      for (const e of recs) process.stdout.write(JSON.stringify(e) + '\n');
      if (consumer && flag('commit') && recs.length) store.bookmarkSet(consumer, recs.at(-1).event_id);
    } else { try { for (const e of store.readEvents(since)) process.stdout.write(JSON.stringify(e) + '\n'); } catch (e) { store.close(); fail(e.message, 4); } }
    store.close();
    break;
  }
  case 'bookmark': {
    const data = pathResolve(opt('data') ?? fail('--data <dir> is required'));
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'list';
    const store = await openStoreOr(data, 'sqlite');
    if (sub === 'list') { const b = store.bookmarks(); out(b, b.map((x) => `${x.consumer}\t${x.event_id}\t${x.updated_at}`).join('\n')); }
    else {
      const consumer = opt('consumer') ?? fail('--consumer <name> is required');
      if (sub === 'get') { const v = store.bookmarkGet(consumer); out({ consumer, event_id: v }, String(v)); }
      else if (sub === 'set') {
        const raw = opt('event-id') ?? fail('--event-id <n> is required');
        let v; try { v = store.bookmarkSet(consumer, Number(raw)); } catch (e) { fail(e.message); }
        out({ consumer, event_id: v }, String(v));
      } else fail(`unknown bookmark command "${sub}" (get, set or list)`);
    }
    store.close();
    break;
  }
  case 'store-import': {
    const data = guardDataDir(opt('data'));
    const from = pathResolve(opt('from') ?? data);
    const { openSqliteStore } = await import('../core/state/sqlite-store.mjs');
    let store, sum;
    try { store = await openSqliteStore(data); sum = store.importJson(from, { replace: flag('replace'), log: (m) => console.error(m) }); }
    catch (e) { store?.close(); fail(e.message, 4); }
    store.close();
    out(sum, `imported ${sum.imported} boards, replaced ${sum.replaced}, kept ${sum.kept}, skipped ${sum.skipped.length}; ${sum.postings} postings, ${sum.ids} ids, ${sum.aliases} aliases, ${sum.events} events`);
    break;
  }
  case 'run': {
    // Headless multi-board run on the new path (design §3.9, docs/HEADLESS.md). Never prompts; logs are JSON lines on stderr or a file;
    // stdout carries only the --json result. A live read follows the same rules as `crawl` (routing, kill switch, egress guard).
    const env = process.env;
    const profileDir = opt('profile') ?? env.JOBCRAWL_PROFILE, dataArg = opt('data') ?? env.JOBCRAWL_DATA;
    if (!profileDir) fail('--profile <dir> (or JOBCRAWL_PROFILE) is required');
    if (!dataArg) fail('--data <dir> (or JOBCRAWL_DATA) is required');
    const data = guardDataDir(dataArg);
    const { createLogger, defaultFormat } = await import('../core/headless/log.mjs');
    const { createMetrics, serveMetrics, parseListen } = await import('../core/headless/metrics.mjs');
    const { runCycle, acquireLock } = await import('../core/headless/runner.mjs');
    const { EXIT, exitForSignal } = await import('../core/headless/exit.mjs');
    const num = (n, d) => { const v = opt(n, d); const x = Number(v); if (v != null && !(x >= 0)) fail(`--${n} expects a number >= 0 (got "${v}")`); return v == null ? null : x; };
    const maxMin = num('max-minutes'), everyMin = num('every-min'), intervalMin = num('interval-min', 60), staleH = num('stale-hours', 48), delayMs = num('replay-delay-ms');
    const logDir = env.JOBCRAWL_LOG_DIR;
    const logFile = opt('log-file') ?? (logDir ? join(pathResolve(logDir), 'jobcrawl.jsonl') : null);
    let log;
    try { log = createLogger({ format: opt('log-format') ?? env.JOBCRAWL_LOG_FORMAT ?? (logFile ? 'json' : defaultFormat()), file: logFile ? pathResolve(logFile) : null }); } catch (e) { fail(e.message); }
    let listen = null;
    if (opt('metrics')) { try { listen = parseListen(opt('metrics')); } catch (e) { fail(e.message); } }
    PROFILE_MOD = await import('../crawler/profile.mjs');
    let profile, companies;
    try { ({ profile, companies } = companiesOf(profileDir)); } catch (e) { fail(`profile: ${e.message}`); }
    // alert actions (docs/HEADLESS.md): profile.json "alerts", or a JSON file from --alerts / JOBCRAWL_ALERTS (the file wins)
    let alerter = null;
    try {
      const alertsFile = opt('alerts') ?? env.JOBCRAWL_ALERTS;
      const { parseAlerts, createAlerter } = await import('../core/headless/alerts.mjs');
      const cfg = parseAlerts(alertsFile ? JSON.parse(readFileSync(pathResolve(alertsFile), 'utf8')) : profile?.raw?.alerts);
      if (cfg) { alerter = createAlerter(cfg, log, { context: { data, profile: profile?.name ?? null } }); log = alerter.log; }
    } catch (e) { fail(`alerts: ${String(e.message).replace(/^alerts: /, '')}`); }
    const { loadRouting, routeFor } = await import('../core/route/router.mjs');
    const { resolve: resolveEntry } = await import('../crawler/providers.mjs');
    let routing;
    try { routing = loadRouting(opt('routing') ?? env.JOBCRAWL_ROUTING); } catch (e) { fail(e.message); }
    const providerOf = (e) => resolveEntry(e)?.provider ?? null;
    let boards = companies.filter((e) => routeFor(routing, { board: e.name, provider: providerOf(e) }).route !== 'legacy');
    if (opt('board')) boards = boards.filter((e) => e.name === opt('board'));
    let readFor = () => undefined;
    if (opt('replay')) {
      const { boardKey } = await import('../core/state/board-store.mjs');
      const rec = pathResolve(opt('replay'));
      readFor = (e) => loadRecordedRun(rec, e.name, boardKey) ?? { ok: false, items: [], error: { cls: 'CONFIG', detail: 'not in the recording' } };
    } else if (boards.length) {
      (await import('../crawler/useragent.mjs')).setUserAgent(profile.userAgent);
      const pol = await import('../crawler/policy.mjs');
      pol.configurePolicy({ ...pol.policyFromProfile(profile, data) });
      pol.installGuard({ egress: true });
      (await import('../crawler/providers.mjs')).setCacheDir(join(data, 'cache'));
    }
    const store = await openStoreOr(data, storeKind());
    if (flag('allow-readmit')) store.allowReadmit = true;
    const metrics = createMetrics();
    const ac = new AbortController();
    let signalled = 0;
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
      if (++signalled > 1) { log.warn('forced-exit', { signal: sig }); process.exit(exitForSignal(sig)); }   // second signal: no more waiting
      log.warn('signal', { signal: sig, note: 'finishing: the board in flight is discarded, state stays consistent' });
      metrics.set('stopping', true);
      ac.abort(sig);
    });
    let server = null;
    if (listen) {
      try { server = await serveMetrics(metrics, listen); } catch (e) { fail(`--metrics ${opt('metrics')}: ${e.message}`); }
      log.info('metrics-listening', { host: server.host, port: server.port });
    }
    const sleepAbortable = (ms) => new Promise((ok) => { if (ac.signal.aborted) return ok(); const t = setTimeout(ok, ms); ac.signal.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
    const dueMode = flag('due');
    if (dueMode && flag('daemon')) fail('--due and --daemon exclude each other (--due is the short-process mode)');
    if (dueMode && store.kind !== 'sqlite') fail('--due needs --store sqlite (per-board cadence, shared host slots and breaker live in the store)');
    const common = { readFor, signal: ac.signal, maxMs: maxMin ? maxMin * 60e3 : null, strict: flag('strict'), staleMs: staleH * 3600e3, providerOf, log, metrics, store };
    if (delayMs) {   // test seam (with --replay): a slow board, so a signal can arrive mid-run
      const { runBoard } = await import('../core/run-board.mjs');
      common.runBoardImpl = async (d, e, o) => { await sleepAbortable(delayMs); return o.signal?.aborted ? { board: e.name, aborted: true } : runBoard(d, e, o); };
    }
    log.info('start', { pid: process.pid, node: process.versions.node, boards: boards.length, data, store: store.kind, daemon: flag('daemon'), mode: opt('replay') ? 'replay' : 'live' });
    let code = EXIT.OK, summary = null;
    try {
      if (dueMode) {
        const { runDue, makeWorkerReader, makeThrottleFetch } = await import('../core/headless/due.mjs');
        const isolate = opt('isolate', 'none');
        if (isolate !== 'none' && isolate !== 'worker') fail(`--isolate expects none or worker (got "${isolate}")`);
        const nowOpt = opt('now');
        if (nowOpt != null && !Number.isFinite(Date.parse(nowOpt))) fail(`--now expects an ISO time (got "${nowOpt}")`);
        const fixed = nowOpt != null ? Date.parse(nowOpt) : null;
        if (!opt('replay')) globalThis.fetch = makeThrottleFetch(globalThis.fetch, { store, onCooldown: (h, st, ms) => log.warn('cooldown', { host: h, status: st, seconds: Math.round(ms / 1000) }) });
        const boardMin = num('board-minutes');
        const r = await runDue(store, boards, { now: fixed != null ? () => fixed : Date.now, maxBoards: num('max-boards'), maxMs: common.maxMs, signal: ac.signal, log, metrics,
          readFor, providerOf, concurrency: num('concurrency', 4) || 4, perHost: num('per-host', 1) || 1, defaultIntervalHours: num('default-interval-hours') || undefined,
          ...(boardMin ? { boardMs: () => boardMin * 60e3 } : {}),
          ...(isolate === 'worker' && !opt('replay') ? { isolatedRead: makeWorkerReader({ profileDir: pathResolve(profileDir), data }) } : {}) });
        const { results, storeError, ...sum } = r;
        summary = sum;
        code = storeError ? EXIT.STATE : r.interrupted ? exitForSignal(ac.signal.reason) : r.failed ? EXIT.BOARDS_FAILED : EXIT.OK;
        if (JSON_OUT) summary.results = results;
      } else if (flag('daemon')) {
        const lk = acquireLock(data);
        if (!lk) { log.error('lock-held', { data }); code = EXIT.LOCKED; }
        else {
          try {
            while (!ac.signal.aborted) {
              const r = await runCycle(data, boards, { ...common, lock: false });
              summary = r.summary; log.info('daemon-cycle', { code: r.code });
              if (r.code === EXIT.STATE || r.code === EXIT.SIGINT || r.code === EXIT.SIGTERM) { code = r.code; break; }
              code = r.code; lk.renew();
              metrics.set('nextDueAt', Date.now() + intervalMin * 60e3);
              await sleepAbortable(intervalMin * 60e3);
            }
            if (ac.signal.aborted && code !== EXIT.STATE) code = exitForSignal(ac.signal.reason);
          } finally { lk.release(); }
        }
      } else {
        const r = await runCycle(data, boards, { ...common, everyMs: everyMin ? everyMin * 60e3 : 0 });
        code = r.code; summary = r.summary;
      }
    } catch (e) { log.error('fatal', { error: String(e?.stack ?? e) }); code = EXIT.STATE; }
    if (flag('resolve') && code !== EXIT.STATE && !ac.signal.aborted) {
      // opt-in (default off): one resolver run over what the boards just committed; a resolver failure never changes the run's code
      if (store.kind !== 'sqlite') log.warn('resolve-skipped', { reason: 'the resolver needs --store sqlite' });
      else {
        try {
          const config = await resolverConfig();
          const { runResolver } = await import('../core/resolve/resolver.mjs');
          const r = await runResolver(store, { facts: await resolverFacts(config), config, log: (m) => log.info('resolver', { line: m }) });
          const { engine, ...sum } = r;
          log.info('resolved', sum);
          if (summary) summary.resolver = sum;
        } catch (e) { log.error('resolver-failed', { error: String(e?.message ?? e) }); }
      }
    }
    await server?.close();
    store.close();
    log.info('exit', { code });
    await alerter?.flush();
    if (JSON_OUT) process.stdout.write(JSON.stringify({ code, ...(summary ?? {}) }) + '\n');
    process.exit(code);
  }
  case 'resolve': {
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const kind = opt('store', process.env.JOBCRAWL_STORE || 'sqlite');
    if (kind !== 'sqlite') fail(`the resolver needs --store sqlite (a global event_id, bookmarks and transactions); got "${kind}"`);
    const rules = opt('rules', 'legacy');
    if (rules !== 'legacy' && rules !== 'lifecycle') fail(`--rules expects legacy or lifecycle (got "${rules}")`);
    const num = (n) => { const v = opt(n); if (v == null) return null; const x = Number(v); if (!(Number.isInteger(x) && x > 0)) fail(`--${n} expects a whole number > 0 (got "${v}")`); return x; };
    const config = await resolverConfig();
    const store = await openStoreOr(data, 'sqlite');
    const { runResolver } = await import('../core/resolve/resolver.mjs');
    let r;
    try { r = await runResolver(store, { facts: await resolverFacts(config), config: { ...config, rules }, batch: num('batch') ?? 5000, maxEvents: num('max-events'), log: (m) => console.error(m) }); }
    catch (e) { store.close(); fail(e.message, 4); }
    store.close();
    if (r.skipped) { out({ skipped: r.skipped }, `resolve: ${r.skipped}`); process.exit(3); }
    const { engine, ...sum } = r;
    out(sum, `resolved: event_id ${sum.from ?? 'none'} -> ${sum.bookmark}, ${sum.applied} records applied, ${sum.records} resolved records (seq ${sum.seq})${sum.bootstrapped ? ', bootstrapped from the stored postings' : ''}`);
    break;
  }
  case 'resolved': {
    const data = pathResolve(opt('data') ?? process.env.JOBCRAWL_DATA ?? fail('--data <dir> is required'));
    const store = await openStoreOr(data, 'sqlite');
    const m = await import('../core/resolve/resolver.mjs');
    let rows;
    try {
      rows = flag('derived') ? m.derivedSet(store).map((name) => ({ kind: 'protected', name }))
        : flag('groups') ? m.resolvedGroups(store, { status: opt('status') ?? null })
        : m.resolvedRecords(store, { after: Number(opt('after', 0)), limit: Number(opt('limit', 1000)) });
    } catch (e) { store.close(); fail(e.message, 4); }
    store.close();
    for (const r of rows) process.stdout.write(JSON.stringify(r) + '\n');
    break;
  }
  case 'similar': {
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const id = opt('id') ?? fail('--id <posting id> is required');
    const wholeN = (n, d) => { const v = opt(n); if (v == null) return d; const x = Number(v); if (!(Number.isInteger(x) && x > 0)) fail(`--${n} expects a whole number > 0 (got "${v}")`); return x; };
    const { openReadOnlyStore } = await import('../core/mcp/store-ro.mjs');
    let store;
    try { store = await openReadOnlyStore(data, { kind: 'sqlite' }); } catch (e) { fail(e.message, 4); }
    let res;
    if (opt('accel') && !['auto', 'off'].includes(opt('accel'))) fail(`--accel expects auto or off (got "${opt('accel')}")`);
    try { res = await (await import('../core/stages/vec-index.mjs')).similarAuto(store, id, { k: wholeN('k', 10), stage: opt('stage') ?? null, dims: wholeN('dims', null), status: opt('status', 'open'), accel: opt('accel', 'auto') }); }
    catch (e) { store.close(); fail(e.message, e?.name === 'StageError' ? 2 : 4); }
    store.close();
    out(res, [`${res.id}: ${res.compared} compared${res.accel?.used === 'sqlite-vec' ? ' (sqlite-vec)' : ''} (${res.stage}, ${res.model}, ${res.dims}/${res.dim} dims${res.skipped_other_model ? `, ${res.skipped_other_model} of another model skipped` : ''})`, ...res.results.map((r) => `${r.score.toFixed(4)}	${r.id}	${r.title ?? ''}	${r.company ?? ''}	${r.location ?? ''}`)].join('\n'));
    break;
  }
  case 'vec-index': {
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const V = await import('../core/stages/vec-index.mjs');
    const store = await openStoreOr(data, 'sqlite');
    try {
      if (flag('status')) {
        const st = await V.vecIndexStatus(store);
        out(st, st.indexes ? st.indexes.map((x) => `${x.stage}\t${x.model}\tdim ${x.dim}\t${x.count} indexed of ${x.store_count}\t${x.fresh ? 'fresh' : 'STALE'}`).join('\n') : (st.extension.available ? 'no index (run: jobcrawl vec-index --data <dir>)' : `sqlite-vec not available: ${st.extension.reason}`));
      } else {
        const res = await V.buildVecIndex(store, { stage: opt('stage') ?? null, rebuild: flag('rebuild'), log: (l) => { if (!JSON_OUT) console.error(l); } });
        out(res, `${res.path}: ${res.indexes.map((x) => `${x.stage} ${x.model} ${x.count} vectors`).join('; ')} (sqlite-vec from ${res.extension.source})`);
      }
    } catch (e) { store.close(); fail(e.message, e?.name === 'StageError' ? 2 : 4); }
    store.close();
    break;
  }
  case 'stages': {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'status';
    if (!['list', 'run', 'status'].includes(sub)) fail(`unknown stages command "${sub}" (list, run or status)`);
    const { stageConfig, loadStages } = await import('../core/stages/load.mjs');
    let cfg;
    try { cfg = stageConfig({ file: opt('stages') ?? null, profileDir: opt('profile') ?? null }); } catch (e) { fail(e.message); }
    const packs = packsConfig(cfg.baseDir);
    if (sub === 'list') {
      let loaded;
      try { loaded = await loadStages(cfg.refs, cfg.baseDir, { packs, refused: 'mark' }); } catch (e) { fail(e.message); }
      const metas = loaded.map((x) => x.meta);
      for (const x of loaded) { try { x.def?.close?.(); } catch { /* listing only */ } }
      out({ source: cfg.source, stages: metas }, [`stages from ${cfg.source}:`, ...metas.map((m) => m.refused ? `${m.id}\tREFUSED\t${m.refused}` : `${m.id}@${m.version}\t${m.kind}${m.pack ? `\tfrom ${m.pack}` : ''}\tinputs ${m.inputs.join(',') || '-'}\tdeps ${m.deps.join(',') || '-'}${m.corpus ? '\tcorpus' : ''}${m.packs.length ? `\tpacks ${m.packs.join(',')}` : ''}${m.model ? `\tmodel ${m.model}` : ''}\ttimeout ${m.timeoutMs} ms${m.description ? `\t${m.description}` : ''}`)].join('\n'));
      break;
    }
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const consumer = opt('consumer', 'stages');
    const store = await openStoreOr(data, 'sqlite');
    if (sub === 'status') {
      const { stageCounts } = await import('../core/stages/outputs.mjs');
      let st, head;
      try {
        st = stageCounts(store);
        head = store.readTransaction((db) => (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resolved'").get() ? Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM resolved').get().m) : 0));
      } catch (e) { store.close(); fail(e.message, 4); }
      store.close();
      let metas = [];
      try { const l = await loadStages(cfg.refs, cfg.baseDir, { packs, refused: 'mark' }); for (const x of l) { try { x.def?.close?.(); } catch { /* status only */ } } metas = l.map((x) => x.meta).filter((m) => !m.refused); } catch (e) { metas = []; }
      const cursor = st.meta[`cursor:${consumer}`] ?? 0;
      const current = new Set(metas.map((m) => `${m.id}@${m.version}`));
      const rows = st.rows.map((r) => ({ ...r, current: current.has(r.provenance) }));
      out({ consumer, cursor, head, lag: head - cursor, corpus_version: st.meta.corpus_version ?? '0', last_run: st.meta[`last_run:${consumer}`] ?? null, configured: metas.map((m) => `${m.id}@${m.version}`), outputs: rows },
        [`consumer ${consumer}: cursor ${cursor} of resolved seq ${head} (lag ${head - cursor}); corpus version ${st.meta.corpus_version ?? '0'}`,
          `configured (${cfg.source}): ${metas.map((m) => `${m.id}@${m.version}`).join(', ') || '(none loadable)'}`,
          ...rows.map((r) => `${r.stage}\t${r.provenance}\t${r.status}\t${r.n}${r.current ? '' : '\t(older version)'}`)].join('\n'));
      break;
    }
    const num = (n) => { const v = opt(n); if (v == null) return null; const x = Number(v); if (!(Number.isInteger(x) && x > 0)) fail(`--${n} expects a whole number > 0 (got "${v}")`); return x; };
    if (flag('all') && flag('since-bookmark')) fail('--all and --since-bookmark exclude each other');
    const statuses = String(opt('status', 'open')).split(',').map((s) => s.trim()).filter(Boolean);
    for (const s of statuses) if (!['open', 'dup', 'hidden', 'departed', 'unknown'].includes(s)) fail(`--status expects open, dup, hidden, departed or unknown (got "${s}")`);
    const { runStages } = await import('../core/stages/runner.mjs');
    let r;
    try {
      r = await runStages(store, { refs: cfg.refs, baseDir: cfg.baseDir, consumer, all: flag('all'), only: opt('stage') ? String(opt('stage')).split(',').map((s) => s.trim()).filter(Boolean) : null,
        statuses, corpusVersion: opt('corpus-version') ?? null, batch: num('batch') ?? 200, maxPostings: num('max-postings'), packs, log: (m) => console.error(m) });
    } catch (e) { store.close(); fail(e.message, e?.name === 'StageError' ? 2 : 4); }
    store.close();
    if (r.skipped) { out({ skipped: r.skipped }, `stages: ${r.skipped}`); process.exit(/lease/.test(r.skipped) ? 3 : 0); }
    out(r, `stages ${r.mode}: ${r.postings} posting(s), ${Object.entries(r.stages).map(([k, s]) => `${k}@${s.version} run ${s.run} hit ${s.hit}${s.error + s.timeout ? ` failed ${s.error + s.timeout}` : ''}`).join('; ')}${r.mode === 'stream' ? `; cursor ${r.from} -> ${r.cursor}` : ''}${r.refused ? `; REFUSED ${Object.entries(r.refused).map(([k, v]) => `${k} (${v})`).join(', ')}` : ''}`);
    process.exit(r.refused ? 2 : r.failures ? 1 : 0);
  }
  case 'packs': {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'list';
    const arg = rest[1] && !rest[1].startsWith('-') ? rest[1] : null;
    const P = await import('../core/packs/pack.mjs');
    const pc = packsConfig(null);
    try {
      if (sub === 'build') {
        if (!arg) fail('packs build <source dir> [--out <file.tar.gz>]');
        const r = P.buildPack(arg, { out: opt('out') ?? null });
        out(r, `${r.ref}: ${r.files} file(s) listed in pack.json; digest ${r.digest}${r.tarball ? `; tarball ${r.tarball}` : ''}\npin it in the consumer's packs.lock.json: "${r.ref}": "${r.digest}"`);
      } else if (sub === 'digest') {
        if (!arg) fail('packs digest <dir|tar.gz>');
        const p = P.readPack(arg);
        out({ ref: p.ref, digest: p.digest, files: p.manifest.files.length, licence: p.manifest.licence }, `${p.ref} ${p.digest} (${p.manifest.files.length} files, all match pack.json; licence: ${p.manifest.licence})`);
      } else if (sub === 'install') {
        if (!arg) fail('packs install <dir|tar.gz> --data <dir> (--profile <dir> | --lock <file>) [--pin]');
        if (!pc.dataDir) fail('--data <dir> is required');
        if (!pc.lockFile) fail('--profile <dir> or --lock <file> is required (the lock that pins the pack)');
        const r = P.installPack({ source: arg, dataDir: guardDataDir(pc.dataDir), lockFile: pc.lockFile, pinIt: flag('pin') });
        out(r, `${r.ref} ${r.installed ? 'installed' : 'already installed'} in ${r.dir} (${r.digest})${r.pinned ? `; pinned in ${pc.lockFile}` : ''}`);
      } else if (sub === 'verify' || sub === 'list') {
        if (!pc.lockFile) fail('--profile <dir> or --lock <file> is required');
        let rows = P.listPacks(pc);
        const want = rest.slice(1).filter((x, i, a) => !x.startsWith('-') && !(i > 0 && a[i - 1].startsWith('--')));
        if (sub === 'verify' && want.length) rows = want.map((ref) => { const v = P.verifyInstalled({ ...pc, ref }); return { ref, ok: v.ok, ...(v.ok ? { digest: v.digest } : { reason: v.reason }) }; });
        out({ lock: pc.lockFile, data: pc.dataDir, packs: rows }, rows.length ? rows.map((r) => `${r.ok ? 'ok  ' : 'FAIL'} ${r.ref}${r.ok ? `\t${r.digest}${r.licence ? `\t${r.licence}` : ''}${r.stages ? `\tstages ${r.stages.join(',')}` : ''}` : `\t${r.reason}`}`).join('\n') : `no packs pinned in ${pc.lockFile} or installed`);
        if (sub === 'verify') process.exit(rows.every((r) => r.ok) ? 0 : 2);
      } else fail(`unknown packs command "${sub}" (build, digest, install, verify or list)`);
    } catch (e) { fail(e.message, e?.name === 'PackError' ? 2 : 4); }
    break;
  }
  case 'outbox': {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'status';
    if (!['run', 'status'].includes(sub)) fail(`unknown outbox command "${sub}" (run or status)`);
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const O = await import('../core/stages/outbox.mjs');
    let sink = opt('name') ?? null, stages = opt('stages') ? String(opt('stages')).split(',').map((x) => x.trim()).filter(Boolean) : null, vectors = !flag('no-vectors'), schema;
    if (opt('pack')) {
      const { verifyInstalled } = await import('../core/packs/pack.mjs');
      const v = verifyInstalled({ ...packsConfig(null), ref: opt('pack') });
      if (!v.ok) fail(`pack refused: ${v.reason}`);
      const name = opt('sink') ?? fail('--sink <name> is required with --pack');
      const pre = v.manifest.sinks?.[name] ?? fail(`pack ${v.ref} has no sink "${name}" (it has: ${Object.keys(v.manifest.sinks ?? {}).join(', ') || 'none'})`);
      sink ??= name; stages ??= pre.stages; schema = pre.schema;
      if (!flag('no-vectors') && pre.vectors === false) vectors = false;
    }
    if (!sink) fail('--name <sink> (or --pack <name@version> --sink <name>) is required');
    const store = await openStoreOr(data, 'sqlite');
    if (sub === 'status') {
      let st;
      try { st = O.outboxStatus(store, sink); } catch (e) { store.close(); fail(e.message, 4); }
      store.close();
      out(st, [`outbox ${sink}: ${st.pending_deletes} pending delete(s)`, ...st.parts.map((r) => `${r.part}\t${r.n}\tlast ${r.last}`)].join('\n'));
      break;
    }
    const mr = opt('max-rows'); if (mr != null && !(Number.isInteger(Number(mr)) && Number(mr) > 0)) fail(`--max-rows expects a whole number > 0 (got "${mr}")`);
    let r;
    try { r = await O.runOutbox(store, { sink, dir: opt('dir') ?? fail('--dir <output folder> is required'), stages: stages ?? fail('--stages <id>[,<id>] is required'), vectors, ...(schema ? { schema } : {}), ...(mr ? { maxRows: Number(mr) } : {}), log: (m) => console.error(m) }); }
    catch (e) { store.close(); fail(e.message, e?.name === 'StageError' ? 2 : 4); }
    store.close();
    if (r.skipped) { out(r, `outbox: ${r.skipped}`); process.exit(3); }
    out(r, `outbox ${sink}: ${r.file ? r.file : 'nothing new'}; rows posting ${r.rows.posting}, value ${r.rows.value}, delete ${r.rows.delete}${r.more ? '; more waiting' : ''}`);
    break;
  }
  case 'purge': {
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    const by = ['url', 'id', 'board'].filter((k) => opt(k) != null);
    if (by.length !== 1) fail('purge needs exactly one of --url <url>, --id <id> or --board <name>');
    const store = await openStoreOr(data, 'sqlite');
    let sum;
    try { sum = store.purge({ [by[0]]: opt(by[0]), reason: opt('reason') ?? null, dryRun: flag('dry-run') }); }
    catch (e) { store.close(); fail(e.message, e instanceof Error && /exactly one|limited to/.test(e.message) ? 2 : 4); }
    store.close();
    out(sum, `${sum.dry_run ? 'would purge' : 'purged'} ${sum.ids.length} id(s): ${sum.postings} posting row(s), ${sum.text_rows} text row(s), ${sum.events_scrubbed} event(s) scrubbed, ${sum.aliases} alias(es), ${sum.resolver_rows} resolver row(s); ${sum.tombstones} tombstone hash(es)${sum.dry_run ? ' (dry run: nothing written)' : `, ${sum.events_appended} removal event(s) appended`}`);
    break;
  }
  case 'compact': {
    const data = guardDataDir(opt('data') ?? process.env.JOBCRAWL_DATA);
    let cfg = {};
    if (opt('profile')) {
      PROFILE_MOD = await import('../crawler/profile.mjs');
      try { cfg = (await import('../core/state/retention.mjs')).retentionOf(JSON.parse(readFileSync(join(pathResolve(opt('profile')), 'profile.json'), 'utf8'))); } catch (e) { fail(`profile: ${e.message}`); }
    }
    const num = (n, d) => { const v = opt(n); if (v == null) return d; const x = Number(v); if (!(x > 0)) fail(`--${n} expects a number > 0 (got "${v}")`); return x; };
    const vacuum = opt('vacuum', 'auto');
    if (!['auto', 'incremental', 'full', 'none'].includes(vacuum)) fail(`--vacuum expects auto, incremental, full or none (got "${vacuum}")`);
    const store = await openStoreOr(data, 'sqlite');
    let rep;
    try { rep = store.compact({ closedDays: num('closed-days', cfg.closedDays ?? null), eventsDays: num('events-days', cfg.eventsDays ?? null), vacuum, dryRun: flag('dry-run') }); }
    catch (e) { store.close(); fail(e.message, 4); }
    store.close();
    out(rep, `${rep.dry_run ? 'would compact' : 'compacted'}: ${rep.closed_text_dropped} closed posting text(s) dropped, ${rep.events_compacted} event(s) compacted (floor event_id ${rep.events_floor}); vacuum ${rep.vacuum}; bytes ${rep.bytes_before} -> ${rep.bytes_after}${rep.expired_consumers.length ? `; bookmarks now expired: ${rep.expired_consumers.join(', ')}` : ''}`);
    break;
  }
  case 'smoke': {
    // provider smoke (docs/PROVIDER_SMOKE.md): one public board per provider from the curated list, polite, status JSON with history
    const { runSmoke, loadBoards } = await import('../crawler/smoke.mjs');
    const boardsFile = pathResolve(opt('boards', fileURLToPath(new URL('../crawler/smoke-boards.json', import.meta.url))));
    const outDir = opt('out');
    if (!outDir) fail('--out <dir> is required (status.json and runs/ are written there)');
    const wanted = opt('providers', 'all');
    let boards;
    try { boards = loadBoards(boardsFile); } catch (e) { fail(e.message, 4); }
    const { providers: registry } = await import('../crawler/providers.mjs');
    const only = wanted === 'all' ? null : wanted.split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of only ?? []) if (!registry[id]) fail(`unknown provider "${id}" (jobcrawl providers)`);
    const pol = await import('../crawler/policy.mjs');
    pol.configurePolicy({ robots: 'strict', dataDir: pathResolve(outDir) });   // robots.txt strict for every request
    pol.installGuard({ egress: true });
    const { makePacedFetch } = await import('../core/fetch/pace.mjs');
    globalThis.fetch = makePacedFetch(globalThis.fetch, { gapMs: 1100, retries: 0 });   // about one request a second across the run
    const r = await runSmoke({ boards, out: pathResolve(outDir), only, log: (s) => { if (!JSON_OUT) console.log(s); } });
    pol.flushPolicy();
    const states = Object.fromEntries(Object.entries(r.status.providers).map(([id, p]) => [id, p.status]));
    out({ failed: r.failed, states }, `${r.failed.length} provider(s) failed this run`);
    process.exit(flag('fail-on-degraded') && Object.values(states).includes('degraded') ? 6 : 0);
  }
  case 'doctor': {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });
    const [maj, min] = process.versions.node.split('.').map(Number);
    add('node', maj > 22 || (maj === 22 && min >= 5), process.versions.node);
    try { await import('node:sqlite'); add('node:sqlite', true, 'available (experimental on Node 22)'); } catch (e) { add('node:sqlite', false, 'not available: the files store is used'); }
    if (opt('profile')) {
      try {
        const { loadProfile } = await import('../crawler/profile.mjs');
        const { DEFAULT_UA } = await import('../crawler/useragent.mjs');
        const p = loadProfile(opt('profile'));
        add('profile', true, p.file);
        add('user agent', Boolean(p.userAgent && p.userAgent !== DEFAULT_UA), p.userAgent ? p.userAgent : 'the package default; set crawl.user_agent with a URL or contact for your site');
        add('companies file', existsSync(p.companiesFile), p.companiesFile);
      } catch (e) { add('profile', false, e.message); }
    }
    if (opt('data')) {
      const d = pathResolve(opt('data'));
      add('data folder', existsSync(d), d);
      if (existsSync(join(d, 'source-health.json'))) {
        try {
          const h = JSON.parse(readFileSync(join(d, 'source-health.json'), 'utf8'));
          const rows = Object.values(h.boards ?? h);
          const failing = rows.filter((r) => (r?.consecutive_failures ?? r?.fail_streak ?? 0) >= 3).length;
          add('legacy source health', failing === 0, `${rows.length} boards, ${failing} failing 3+ times in a row`);
        } catch (e) { add('legacy source health', false, e.message); }
      }
    }
    if (opt('routing')) {
      try { const { loadRouting } = await import('../core/route/router.mjs'); const r = loadRouting(opt('routing')); add('routing', true, `default ${r.default}, kill_switch ${r.kill_switch}, allow_new ${r.allow_new}`); } catch (e) { add('routing', false, e.message); }
    }
    { const { killSwitchEnv } = await import('../core/route/router.mjs'); add('route kill switch (env)', true, killSwitchEnv() ? 'ON: every board on legacy' : 'off'); }
    const bad = checks.filter((c) => !c.ok).length;
    out({ checks, ok: bad === 0 }, checks.map((c) => `${c.ok ? 'ok  ' : 'WARN'} ${c.name}: ${c.detail}`).join('\n'));
    process.exit(flag('strict') && bad ? 5 : 0);
  }
  default:
    fail(`unknown command "${cmd}" (jobcrawl --help)`);
}
