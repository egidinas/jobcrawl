// Own-path shadow of one crawl cycle (the strangler fig's last step: the new path does the whole board, fetch -> parse -> state -> outputs).
// For the boards routed `new`, the new path reads each board ITSELF (core/run-board.mjs readBoard with the shared sources), from the
// cycle's raw capture (core/legacy/replay.mjs: no employer request; a request the capture lacks fails closed), applies the answer to its
// own state store (core/route/authority.mjs: the same decision code as the live authority, on a store of its own), writes the legacy
// output files with core/legacy/writer.mjs into a work folder, and diffs them against the files the legacy crawl wrote (snapshot `post`).
// Nothing here writes the live data folder: inputs are the snapshots (core/legacy/snap.mjs) and, read-only, the live jd folder.
//
//   node core/legacy/shadow-run.mjs --pre <snap> --post <snap> --raw <raw dir> --data <live scan dir> --profile <profile dir>
//        --out <root> [--keep-work 2] [--json]
//   node core/legacy/shadow-run.mjs --auto --snaps <snaps root> ... : every snapshot pair not reported yet (oldest first)
//
// <out>/store (the new path's state), <out>/work/<post>/ (the outputs), <out>/reports/<post>.json, <out>/summary.jsonl (one line a cycle).
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProfile, applyProfileFilters } from '../../crawler/profile.mjs';
import { useRelevance } from '../../crawler/relevance.mjs';
import { providers, resolve as resolveEntry, setCacheDir, pageDescription } from '../../crawler/providers.mjs';
import { setEuresRateFile, setEuresLane } from '../../crawler/providers-eures.mjs';
import { jdFileName } from '../../crawler/jdclean.mjs';
import { boardOfCompany } from '../../crawler/admission.mjs';
import { hostOf } from '../../crawler/resilience.mjs';
import { readBoard } from '../run-board.mjs';
import { loadRouting, routeFor } from '../route/router.mjs';
import { prepareAuthority, decide as authDecide, reached as authReached, commitAuthority } from '../route/authority.mjs';
import { importBaseline } from '../route/baseline.mjs';
import { openBoard } from '../state/board-store.mjs';
import { makeReplayFetch, readIndexRows } from './replay.mjs';
import { runOwnCycle, jdOverlay } from './writer.mjs';
import { LINKED, COPIED } from './snap.mjs';
import { HEADER } from './filters.mjs';

const OK_CLS = new Set(['OK', 'EMPTY_OK', 'SUSPECT_DROP']);
const readJson = (f, d = null) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };

// The lifecycle mode the LIVE crawl of a cycle ran with (MADE_LIFECYCLE on the crawl unit, not on this one). With 'on' the crawl closes a
// missed posting only at K counted misses and the time floor (crawler/lifecycle.mjs closable); the own writer must apply the same rule or
// every missed posting differs as "legacy open / own gone" (1 Dec 2026: 47 / 411 / 117 rows, own path disarmed).
// Order: an explicit mode (--lifecycle on|shadow|off), else the crawl's own line in the cycle log that ran this crawl ("[lifecycle] mode on"
// or "[lifecycle] start: mode <m>": the newest cycle_*.log whose "[cycle] start" is not after the snapshot's post time), else 'shadow'.
export function liveLifecycleMode({ explicit = null, cycleLogs = null, postMs = Date.now(), log = () => {} } = {}) {
  const m = String(explicit ?? '').trim().toLowerCase();
  if (['on', 'shadow', 'off'].includes(m)) return { mode: m, from: 'explicit' };
  if (cycleLogs && existsSync(cycleLogs)) {
    let best = null;
    for (const f of readdirSync(cycleLogs).filter((x) => /^cycle_.*\.log$/.test(x))) {
      let head = '';
      try { head = readFileSync(join(cycleLogs, f), 'utf8').slice(0, 4096); } catch { continue; }
      const st = head.match(/^(\S+) \[cycle\] start:/m);
      const t = st ? Date.parse(st[1]) : NaN;
      if (!Number.isFinite(t) || t > postMs) continue;
      if (!best || t > best.t) best = { f, t };
    }
    if (best) {
      const text = readFileSync(join(cycleLogs, best.f), 'utf8');
      if (/^\[lifecycle\] mode on\b/m.test(text)) return { mode: 'on', from: best.f };
      const s = text.match(/^\[lifecycle\] start: mode (\w+)/m);
      if (s) return { mode: s[1], from: best.f };
      log(`own-shadow: ${best.f} has no [lifecycle] line; the lifecycle mode falls back to shadow`);
    }
  }
  return { mode: 'shadow', from: 'default' };
}

function withOverlay(cfg, file, log) {
  if (!file || !existsSync(file)) return cfg;
  let add;
  try { add = JSON.parse(readFileSync(file, 'utf8')).tracked_companies; if (!Array.isArray(add)) throw new Error('no tracked_companies array'); }
  catch (e) { log(`overlay ${file} unreadable (${e.message}), ignored`); return cfg; }
  const names = new Set(cfg.tracked_companies.map((c) => c.name));
  const boards = new Set(cfg.tracked_companies.filter((c) => c.provider && c.slug).map((c) => `${c.provider}:${String(c.slug).toLowerCase()}`));
  for (const c of add) {
    if (!c || typeof c.name !== 'string' || !(c.provider || c.careers_url)) continue;
    const b = c.provider && c.slug ? `${c.provider}:${String(c.slug).toLowerCase()}` : '';
    if (names.has(c.name) || (b && boards.has(b))) continue;
    cfg.tracked_companies.push(c); names.add(c.name); if (b) boards.add(b);
  }
  return cfg;
}

/** Streams a history file and keeps the rows whose url is in `urls` or whose board (by company) is in `boards`. */
async function pickRows(file, urls, boards) {
  const out = new Map();
  if (!existsSync(file)) return out;
  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let first = true;
  for await (const line of rl) {
    if (first) { first = false; continue; }
    if (!line) continue;
    const t = line.indexOf('\t');
    const url = line.slice(0, t);
    const row = Object.fromEntries(line.split('\t').map((v, i) => [HEADER[i], v]));
    if (urls.has(url) || boards.has(boardOfCompany(row.company))) out.set(url, row);
  }
  return out;
}

function prepareWork(pre, work, log) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, 'lifecycle'), { recursive: true });
  for (const f of LINKED) if (existsSync(join(pre, f))) linkSync(join(pre, f), join(work, f));   // every writer replaces these by rename
  for (const f of COPIED) if (existsSync(join(pre, f))) copyFileSync(join(pre, f), join(work, f));
  const pc = join(pre, 'page-cache');
  mkdirSync(join(work, 'page-cache'), { recursive: true });
  if (existsSync(pc)) for (const f of readdirSync(pc)) linkSync(join(pc, f), join(work, 'page-cache', f));
  log(`work folder ${work} prepared from ${pre}`);
}

/** Classifies one row difference: 'status:<legacy>-><own>' or the changed columns. */
function rowDiff(a, b) {
  if (!a && b) return `extra row (own ${b.status})`;
  if (a && !b) return `missing row (legacy ${a.status})`;
  const cols = HEADER.filter((h) => (a[h] ?? '') !== (b[h] ?? ''));
  if (!cols.length) return null;
  if (cols.includes('status')) return `status legacy ${a.status} / own ${b.status}`;
  return `fields ${cols.join('+')}`;
}

/** The live crawl's interval hook sweepExempt (madenetwork.de crawler/backoff.mjs) over its state file: a board backed off to interval_h hours keeps
 *  its open/extra/dup roles in the 3-day sweep until 3 d + interval_h after the last sighting. nowMs = the crawl's start. */
export function backoffSweepExempt(state, nowMs) {
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
  return (row) => { const h = state?.boards?.[row.company]?.interval_h; return !!h && !!row.last_seen && row.last_seen >= ymd(nowMs - (3 * 864e5 + h * 36e5)); };
}

export async function shadowCycle({ pre, post, raw, data, profileDir, out, keepWork = 2, log = console.log, register = [], lifecycle = null, cycleLogs = null }) {
  const t0 = Date.now();
  for (const d of [pre, post]) if (!existsSync(join(d, 'meta.json'))) throw new Error(`not a snapshot (no meta.json): ${d}`);
  const preMeta = readJson(join(pre, 'meta.json'), {}), postMeta = readJson(join(post, 'meta.json'), {});
  const cycle = postMeta.post ?? post;
  const report = { schema: 'own-shadow/v1', cycle, pre: preMeta.post ?? pre, post: cycle, boards: {}, classes: {}, files: {} };
  const lcMode = liveLifecycleMode({ explicit: lifecycle, cycleLogs, postMs: postMeta.post_ms ?? Date.parse(cycle), log });
  report.lifecycle = lcMode;
  // ---- the cycle's boards and their routes (the routing the crawl read, the triage rows it wrote) ----
  const profile = loadProfile(profileDir);
  useRelevance(profile.relevance);
  const cfgFile = existsSync(join(post, 'companies.json')) ? join(post, 'companies.json') : profile.companiesFile;
  const cfg = applyProfileFilters(withOverlay(JSON.parse(readFileSync(cfgFile, 'utf8')), join(post, 'companies-overlay.json'), log), profile);
  // several entries may share a name (one board name, two tenants): the crawl reads each, so every triage row is matched to the entry
  // with its name, provider and host (crawl.mjs triage rows: provider = the resolved one, host = resilience.mjs hostOf)
  const byName = new Map();
  for (const c of cfg.tracked_companies) (byName.get(c.name) ?? byName.set(c.name, []).get(c.name)).push(c);
  const routingFile = existsSync(join(pre, 'routing.json')) ? join(pre, 'routing.json') : join(post, 'routing.json');
  const routing = loadRouting(routingFile);
  const tri = readIndexRows(join(post, 'triage.jsonl')).rows;
  const entryOf = (t) => {
    const cand = byName.get(t.board) ?? [];
    if (cand.length <= 1) return cand[0] ?? null;
    return cand.find((e) => { const r = resolveEntry(e); return r && r.provider === t.provider && hostOf(e, r.slug) === t.host; })
      ?? cand.find((e) => resolveEntry(e)?.provider === t.provider) ?? cand[0];
  };
  const slots = [];   // { name, entry, t, key } in the crawl's processing order
  const ownSet = new Set();
  for (const t of tri) {
    const e = entryOf(t);
    if (!e) continue;
    const pin = routing.boards && Object.hasOwn(routing.boards, t.board) && routing.boards[t.board] === 'new';
    if (!(routeFor(routing, { board: t.board, provider: t.provider ?? e.provider }, {}).route === 'new' && (pin || (routing.wide_new && routing.wide_new !== 'off')))) continue;
    const n = slots.filter((x) => x.name === t.board).length;
    slots.push({ name: t.board, entry: e, t, key: n ? `${t.board}#${n + 1}` : t.board });
    ownSet.add(t.board);
  }
  const ownNames = [...ownSet];
  report.boards_read = tri.length; report.boards_owned = ownNames.length;
  if (!ownNames.length) { log(`cycle ${cycle}: no board routed new was read; nothing to do`); return report; }
  const crawlStart = new Date(Math.min(...tri.map((r) => Date.parse(r.ts) - (Number(r.ms) || 0))));
  const processedAt = new Date(Math.max(...tri.map((r) => Date.parse(r.ts))));
  const end = new Date(postMeta.post_ms ?? Date.parse(cycle));
  report.clock = { start: crawlStart.toISOString(), processed: processedAt.toISOString(), end: end.toISOString() };

  // ---- the work folder and the process-wide source state (never the live data folder) ----
  const work = join(out, 'work', String(cycle).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'));
  prepareWork(pre, work, log);
  setCacheDir(join(work, 'page-cache'));
  setEuresRateFile(join(work, 'eures-rate.json'));
  // site-side sources the live crawl registers on the shared providers (madenetwork.de crawler/jobcrawl.mjs: registerStartupmap), and
  // the inputs they read from the snapshot (extra/<name>)
  for (const r of register) {
    const [file, fn] = r.split('#');
    const m = await import(pathToFileURL(file).href);
    m[fn](providers);
  }
  if (existsSync(join(post, 'extra', 'startupmap-feed.json'))) process.env.STARTUPMAP_FEED = join(post, 'extra', 'startupmap-feed.json');
  setEuresLane(existsSync(join(post, 'eures-lane')) ? join(post, 'eures-lane') : null);   // the crawl reads EURES from the lane's answers (snapshot copy)
  const rawRows = readIndexRows(join(post, 'raw-index.jsonl'));
  const replay = makeReplayFetch(rawRows.rows, join(raw, 'objects'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = replay.fetch;

  // ---- the new path reads every owned board itself (replayed) ----
  const companies = [], results = [];
  const parity = { same: 0, count_differs: 0, replay_failed: 0, legacy_failed: 0, both_failed: 0, skipped: 0, budget_cut_adopted: 0 };
  // the legacy read of each board as its lifecycle line recorded it (class, complete), and its next-due time after the cycle
  const legacyFetch = new Map();
  const lcDir = join(post, 'lifecycle');
  if (existsSync(lcDir)) for (const f of readdirSync(lcDir).filter((x) => /^ev-.*\.jsonl$/.test(x))) for (const l of readIndexRows(join(lcDir, f)).rows) if (l.kind === 'fetch') legacyFetch.set(l.board, l);
  const legacyState = readJson(join(post, 'crawl-state.json'), {});
  // a failed board's triage row and lifecycle fetch line name the host the crawl's fetch went to (crawl.mjs crawlOne: e.host, e.provider);
  // without them the own row fell back to hostOf(entry) with no slug, '' for slug-url providers (1 Dec: METAVONICS, intervieweb)
  const failedAt = (t) => ({ ...(t.host ? { host: t.host } : {}), ...(t.provider ? { provider: t.provider } : {}) });
  try {
    for (const { entry, t, key } of slots) {
      const b = (report.boards[key] = { provider: t.provider, legacy: { cls: t.cls, jobs: t.jobs ?? null } });
      companies.push(entry);
      if (t.cls === 'SKIPPED') { results.push({ entry, skipped: true, error: 'skipped: provider circuit breaker open', triage: { cls: 'SKIPPED' } }); b.input = 'skipped'; parity.skipped++; continue; }
      const run = await readBoard(entry, { timeoutMs: 120000 });
      b.own = run.ok ? { jobs: run.items.length, complete: run.complete } : { error: run.error };
      const legacyOk = OK_CLS.has(t.cls);
      if (!legacyOk) {
        // a failed read leaves no capture: the new path's answer is the same failure (its own read would have met the same server)
        results.push({ entry, error: t.detail || t.cls, triage: { cls: t.cls, code: t.code ?? '', detail: t.detail ?? '' }, ...failedAt(t) });
        b.input = run.ok ? 'legacy failed, replay answered' : 'both failed'; parity[run.ok ? 'legacy_failed' : 'both_failed']++;
        continue;
      }
      if (!run.ok) { results.push({ entry, error: run.error.detail, triage: { cls: run.error.cls, code: '', detail: run.error.detail }, ...failedAt(t) }); b.input = `replay failed (${run.error.cls})`; parity.replay_failed++; continue; }
      // a page-fill source (sitemap, jsonld_direct) stops at a WALL-CLOCK page budget; the replay has no network latency, so it can finish
      // a fill the live read had to cut. The live cut is a property of that read's timing, not of the answer: when the cycle's lifecycle
      // line says the legacy read was INCOMPLETE and the own read is complete, the own answer is marked partial the same way (counted).
      const lf = legacyFetch.get(entry.name);
      if (lf && lf.cls === 'INCOMPLETE' && lf.complete === false && run.complete && !run.items.incomplete) {
        const ls = legacyState[entry.name];
        const left = ls && Date.parse(ls) <= processedAt.getTime() ? 1 : 0;   // the crawl sets next-due to "now" only when pages were left
        Object.defineProperty(run.items, 'incomplete', { value: { left, note: 'replay: the live read was cut by its time budget' }, enumerable: false });
        parity.budget_cut_adopted++; b.budget_cut_adopted = true;
      }
      results.push({ entry, r: { provider: run.provider, slug: run.slug }, jobs: run.items });
      if (run.items.length === Number(t.jobs)) { b.input = 'same'; parity.same++; } else { b.input = `count ${t.jobs} legacy / ${run.items.length} own`; parity.count_differs++; }
    }
  } finally { /* the replay fetch stays installed for the lazy descriptions below */ }
  report.input = parity;

  // ---- the new path's state: its own store; a board without state gets the legacy history as its baseline ----
  const storeRoot = join(out, 'store');
  mkdirSync(storeRoot, { recursive: true });
  // the store applies cycles in order: a pair older than (or equal to) the last applied cycle is refused
  const markFile = join(out, 'store-cycle.json');
  const mark = readJson(markFile, {});
  if (mark.last_post && mark.last_post >= cycle) throw new Error(`the own store already applied cycle ${mark.last_post}; refusing the older or equal cycle ${cycle} (reset ${storeRoot} to replay)`);
  const noState = ownNames.filter((n) => { const s = openBoard(storeRoot, n); return !s.baseline && s.seq === 0 && !Object.keys(s.postings).length; });
  if (noState.length) { const s = await importBaseline({ historyFile: join(pre, 'scan-history.tsv'), root: storeRoot, boards: noState, at: crawlStart.toISOString() }); log(`store: baseline for ${noState.length} boards: ${JSON.stringify(s)}`); }
  const { loadHistory } = await import('./filters.mjs');
  const history0 = loadHistory(join(work, 'scan-history.tsv'));
  const env = { JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routingFile, JOBCRAWL_SHADOW_DATA: storeRoot };
  const auth = await prepareAuthority({ dataDir: work, companies, results, history: history0, env, now: () => processedAt, log, headroom: () => Infinity });

  // ---- the writer ----
  // The moment the LIVE crawl processed each board (its lifecycle fetch line): closable()'s 24 h floor is judged there, not at the end of the
  // cycle (2 Dec 14:25Z: roles last seen 14:20:04 the day before were kept by the crawl at 14:19:51 and closed by this replay at 14:20:13).
  const boardAt = (name) => { const t = Date.parse(legacyFetch.get(name)?.ts ?? ''); return Number.isFinite(t) ? new Date(t) : undefined; };
  for (const { t } of slots) if (boardAt(t.board)) (report.boards[t.board] ??= {}).lc_at = boardAt(t.board).toISOString();
  // The live crawl's interval back-off (madenetwork.de crawler/backoff.mjs sweepExempt): a backed-off board keeps its roles in the 3-day sweep
  // until 3 d + its interval. The snapshot carries the state file; without it nothing is exempt and the report says so.
  const boState = readJson(join(post, 'backoff-state.json'), null);
  if (!boState) report.backoff_state = 'missing in snapshot';
  const sweepExempt = boState ? backoffSweepExempt(boState, crawlStart.getTime()) : null;
  const jdCreated = new Set(Object.entries(readJson(join(post, 'jd-index.json'), {})).filter(([, v]) => v.birth && v.birth > crawlStart.getTime()).map(([f]) => f));
  const jd = jdOverlay(join(work, 'jd'), { readDir: join(data, 'jd'), createdAfterStart: jdCreated });
  const lazyJd = {
    hasNative: (p) => Boolean(providers[p]?.fetchDescription),
    read: async (j, r) => (providers[r.provider].fetchDescription ? providers[r.provider].fetchDescription(j, r.slug) : pageDescription(j)),
  };
  let res;
  try {
    res = await runOwnCycle({ dataDir: work, jd, cfg, configPath: profile.companiesFile,   // title_release.employers_file resolves next to the live companies file (read only)
       profile, companies, results, history: history0,
      clock: { start: crawlStart, at: () => processedAt, end }, boardAt, sweepExempt, decide: auth ? (b, u) => authDecide(auth, b, u) : null, reached: auth ? (b) => authReached(auth, b) : null,
      lazyJd, env: { MADE_LIFECYCLE: lcMode.mode }, lifecycleMode: lcMode.mode, log: () => {} });
  } finally { globalThis.fetch = realFetch; }
  if (auth) commitAuthority(auth, { log, now: () => end });
  writeFileSync(markFile, JSON.stringify({ last_post: cycle, at: new Date().toISOString() }) + '\n');
  report.decisions = res.decisions; report.lazy = res.lazy; report.replay = { keys: replay.stats.keys, hits: replay.stats.hits, misses: replay.stats.misses, synthetic_404: replay.stats.synthetic, missed: replay.stats.missed.slice(0, 10) };

  // ---- the diff, per board and per row ----
  const own = new Set(ownNames);
  const urls = new Set();
  for (const r of results) for (const j of r.jobs ?? []) urls.add(j.url);
  for (const [u, row] of res.history) if (own.has(boardOfCompany(row.company))) urls.add(u);
  const ownRows = new Map([...urls].map((u) => [u, res.history.get(u)]).filter(([, r]) => r));
  res.history = null;
  const legacyRows = await pickRows(join(post, 'scan-history.tsv'), urls, own);
  const boardOfUrl = new Map();
  for (const r of results) for (const j of r.jobs ?? []) if (!boardOfUrl.has(j.url)) boardOfUrl.set(j.url, r.entry?.name);
  const cls = (k, board, ex) => { const c = (report.classes[k] ??= { n: 0, boards: {}, examples: [] }); c.n++; c.boards[board] = (c.boards[board] ?? 0) + 1; if (c.examples.length < 5 && ex) c.examples.push(ex); };
  const rowsSum = { compared: 0, identical: 0, differ: 0 };
  const boardDiff = new Map();
  for (const u of new Set([...ownRows.keys(), ...legacyRows.keys()])) {
    const a = legacyRows.get(u), b = ownRows.get(u);
    const board = boardOfUrl.get(u) ?? boardOfCompany((a ?? b).company);
    if (!own.has(board)) continue;
    rowsSum.compared++;
    const d = rowDiff(a, b);
    if (!d) { rowsSum.identical++; continue; }
    rowsSum.differ++;
    boardDiff.set(board, (boardDiff.get(board) ?? 0) + 1);
    const inp = report.boards[board]?.input ?? '?';
    cls(`history: ${d}${inp === 'same' ? '' : ` [input: ${inp.split(' (')[0]}]`}`, board, { url: u, legacy: a ? HEADER.map((h) => a[h]).slice(4).join('|') : null, own: b ? HEADER.map((h) => b[h]).slice(4).join('|') : null });
  }
  report.files['scan-history.tsv'] = rowsSum;
  // what the legacy crawl did to each compared row this cycle (pre -> post), with how many of each the own path matched: the identical
  // share means little for rows that did not change, so every transition is counted separately
  {
    const preRows = await pickRows(join(pre, 'scan-history.tsv'), urls, own);
    const tt = {};
    for (const u of new Set([...ownRows.keys(), ...legacyRows.keys()])) {
      const a = legacyRows.get(u), b = ownRows.get(u), p = preRows.get(u);
      const board = boardOfUrl.get(u) ?? boardOfCompany((a ?? b).company);
      if (!own.has(board)) continue;
      const k = !p ? (a ? `new row (${a.status})` : 'no legacy row') : !a ? `row left the history (${p.status})`
        : p.status !== a.status ? `${p.status} -> ${a.status}` : p.last_seen !== a.last_seen ? `${a.status}, seen again` : `${a.status}, untouched`;
      const x = (tt[k] ??= { n: 0, identical: 0 });
      x.n++; if (!rowDiff(a, b)) x.identical++;
    }
    report.transitions = tt;
  }
  // last-new.json: the rows of the owned boards
  const lnLegacy = (readJson(join(post, 'last-new.json'), {}).rows ?? []).filter((r) => urls.has(r.url) || own.has(boardOfCompany(r.company)));
  const lnOwn = (readJson(join(work, 'last-new.json'), {}).rows ?? []).filter((r) => urls.has(r.url) || own.has(boardOfCompany(r.company)));
  const key = (r) => JSON.stringify(r);
  const lnL = new Set(lnLegacy.map(key)), lnO = new Set(lnOwn.map(key));
  const lnSum = { legacy: lnLegacy.length, own: lnOwn.length, identical: [...lnL].filter((k) => lnO.has(k)).length };
  for (const r of lnLegacy) if (!lnO.has(key(r))) cls('last-new: legacy row missing in own', boardOfUrl.get(r.url) ?? boardOfCompany(r.company), { url: r.url });
  for (const r of lnOwn) if (!lnL.has(key(r))) cls('last-new: own row not in legacy', boardOfUrl.get(r.url) ?? boardOfCompany(r.company), { url: r.url });
  report.files['last-new.json'] = lnSum;
  // jd: what the own writer wrote vs the legacy file; legacy files of owned urls created this cycle that the own writer did not write
  const jdIdx = readJson(join(post, 'jd-index.json'), {});
  const failedLegacy = readJson(join(post, 'jd-failed.json'), {}), failedOwn = readJson(join(work, 'jd-failed.json'), {});
  const fileUrl = new Map([...urls].map((u) => [jdFileName(u), u]));
  const jdSum = { own_written: jd.written.size, identical: 0, differ: 0, legacy_only: 0, rolling_backfill: 0 };
  const jdBodyOf = (t) => { const i = t.indexOf('\n- First seen:'); const e = i < 0 ? -1 : t.indexOf('\n\n', i + 1); return e < 0 ? t : t.slice(e + 2); };
  const jdHead = (t) => t.slice(0, t.length - jdBodyOf(t).length);
  for (const [f, how] of jd.written) {
    const mine = readFileSync(join(work, 'jd', f), 'utf8');
    const theirsF = existsSync(join(post, 'jd', f)) ? join(post, 'jd', f) : join(data, 'jd', f);
    const theirs = existsSync(theirsF) ? readFileSync(theirsF, 'utf8') : null;
    if (theirs === mine) jdSum.identical++;
    else if (theirs !== null && how === 'new' && jdBodyOf(mine).length < 1200 && jdBodyOf(theirs).length > jdBodyOf(mine).length + 200 && jdHead(mine) === jdHead(theirs)) {
      // a thin new description the legacy cycle's rolling backfill replaced in the same cycle (crawl.mjs ~933-1003, delegated: it stays a
      // cycle step that runs over every open row, owned or not)
      jdSum.rolling_backfill++; const u = fileUrl.get(f); cls('delegated: jd rewritten by the rolling backfill', boardOfUrl.get(u) ?? '?', { file: f, url: u });
    } else { jdSum.differ++; const u = fileUrl.get(f); cls(`jd: ${how} ${theirs === null ? 'no legacy file' : 'content differs'}`, boardOfUrl.get(u) ?? '?', { file: f, url: u }); }
  }
  for (const [f, v] of Object.entries(jdIdx)) {
    const u = fileUrl.get(f);
    if (!u || jd.written.has(f)) continue;
    const board = boardOfUrl.get(u) ?? boardOfCompany(legacyRows.get(u)?.company ?? '');
    if (!own.has(board)) continue;
    // the legacy lazy read failed for this url in this cycle as the own one did (both jd-failed.json): the file then came from the
    // legacy cycle's rolling backfill (delegated, a cycle step over every open row)
    if (failedLegacy[u] && failedOwn[u] && Date.parse(report.clock.start) <= failedLegacy[u]) { jdSum.rolling_backfill++; cls('delegated: jd created by the rolling backfill', board, { file: f, url: u }); continue; }
    jdSum.legacy_only++;
    cls(`jd: legacy ${v.created ? 'created' : 'rewrote'} a file the own writer did not`, board, { file: f, url: u });
  }
  report.files.jd = jdSum;
  // title-released.tsv: the owned urls' release dates
  {
    const rd = (f) => { const m = new Map(); if (existsSync(f)) for (const l of readFileSync(f, 'utf8').split('\n').slice(1)) { const [u, d] = l.split('\t'); if (u && urls.has(u)) m.set(u, d); } return m; };
    const A = rd(join(post, 'title-released.tsv')), B = rd(join(work, 'title-released.tsv'));
    const s = { compared: 0, identical: 0 };
    for (const u of new Set([...A.keys(), ...B.keys()])) { s.compared++; if (A.get(u) === B.get(u)) s.identical++; else cls('title-released: entry differs', boardOfUrl.get(u) ?? '?', { url: u, legacy: A.get(u) ?? null, own: B.get(u) ?? null }); }
    report.files['title-released.tsv'] = s;
  }
  // lifecycle event lines of the owned boards (time stamps and fetch ids left out; a multiset of lines)
  {
    const lines = (files) => { const m = new Map(); for (const f of files) for (const l of readIndexRows(f).rows) { if (!own.has(l.board)) continue; const { ts, fetch_id, ...rest } = l; const k = JSON.stringify(rest); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
    const lcPost = join(post, 'lifecycle');
    const A = lines(existsSync(lcPost) ? readdirSync(lcPost).filter((f) => /^ev-.*\.jsonl$/.test(f)).map((f) => join(lcPost, f)) : []);
    const evRoot = join(work, 'lifecycle', 'events'), own2 = [];
    if (existsSync(evRoot)) for (const d of readdirSync(evRoot)) for (const f of readdirSync(join(evRoot, d))) if (statSync(join(evRoot, d, f)).nlink === 1) own2.push(join(evRoot, d, f));
    const B = lines(own2);
    const s = { legacy: 0, own: 0, identical: 0 };
    for (const [k, n] of A) { s.legacy += n; s.identical += Math.min(n, B.get(k) ?? 0); if ((B.get(k) ?? 0) < n) { const l = JSON.parse(k); cls(`lifecycle events: legacy ${l.kind} line missing in own`, l.board, l.url ? { url: l.url } : { line: k.slice(0, 200) }); } }
    for (const [k, n] of B) { s.own += n; if ((A.get(k) ?? 0) < n) { const l = JSON.parse(k); cls(`lifecycle events: own ${l.kind} line not in legacy`, l.board, l.url ? { url: l.url } : { line: k.slice(0, 200) }); } }
    report.files['lifecycle events'] = s;
  }
  // small per-board state files: the owned boards' keys
  for (const f of ['crawl-state.json', 'source-health.json', 'liveness-guard.json', 'probation-state.json']) {
    const a = readJson(join(post, f), {}), b = readJson(join(work, f), {});
    const s = { compared: 0, identical: 0 };
    for (const n of ownNames) {
      if (!(n in a) && !(n in b)) continue;
      s.compared++;
      let same = JSON.stringify(a[n]) === JSON.stringify(b[n]);
      if (!same && f === 'crawl-state.json' && a[n] && b[n]) same = Math.abs(Date.parse(a[n]) - Date.parse(b[n])) < 30 * 60e3;   // next-due time: the crawl's clock vs the replay's
      if (same) s.identical++; else cls(`${f}: entry differs`, n, { legacy: a[n] ?? null, own: b[n] ?? null });
    }
    report.files[f] = s;
  }
  // lifecycle/state.json and admit-state.json for the owned urls (time stamps excluded: board, day, misses / the admitting boards)
  {
    const a = readJson(join(post, 'lifecycle', 'state.json'), {}).urls ?? {}, b = readJson(join(work, 'lifecycle', 'state.json'), {}).urls ?? {};
    const s = { compared: 0, identical: 0 };
    for (const u of urls) {
      if (!a[u] && !b[u]) continue;
      s.compared++;
      const x = a[u] ? a[u].slice(0, 3).join('|') : null, y = b[u] ? b[u].slice(0, 3).join('|') : null;
      if (x === y) s.identical++; else cls('lifecycle state: entry differs', boardOfUrl.get(u) ?? '?', { url: u, legacy: x, own: y });
    }
    report.files['lifecycle/state.json'] = s;
  }
  {
    const A = readJson(join(post, 'admit-state.json'), {}), B = readJson(join(work, 'admit-state.json'), {});
    const boardsOf = (S, u) => (S.urls?.[u] ?? []).map(([i]) => S.boards?.[i]).sort().join(',');
    const s = { compared: 0, identical: 0 };
    for (const u of urls) {
      const x = boardsOf(A, u), y = boardsOf(B, u);
      if (!x && !y) continue;
      s.compared++;
      if (x === y) s.identical++; else cls('admit-state: admitting boards differ', boardOfUrl.get(u) ?? '?', { url: u, legacy: x, own: y });
    }
    report.files['admit-state.json'] = s;
  }
  {
    const A = readJson(join(post, 'job-meta.json'), {}).jobs ?? {}, B = readJson(join(work, 'job-meta.json'), {}).jobs ?? {};
    const s = { compared: 0, identical: 0 };
    for (const u of urls) {
      if (!A[u] && !B[u]) continue;
      s.compared++;
      if (JSON.stringify(A[u]) === JSON.stringify(B[u])) s.identical++; else cls('job-meta: entry differs', boardOfUrl.get(u) ?? '?', { url: u });
    }
    report.files['job-meta.json'] = s;
  }
  // per board: identical = input parity and every compared row equal
  let identicalBoards = 0;
  // a board is identical when the new path's own read matched the legacy answer (or both failed / the breaker skipped it) and no
  // compared output of it differs (any diff class naming it)
  const inClass = new Set(Object.entries(report.classes).filter(([k]) => !k.startsWith('delegated:')).flatMap(([, c]) => Object.keys(c.boards)));
  const okInput = new Set(['same', 'skipped', 'both failed']);
  for (const n of ownNames) {
    const ks = slots.filter((x) => x.name === n).map((x) => x.key);
    const inputOk = ks.every((k) => okInput.has(report.boards[k].input));
    const b = report.boards[ks[0]];
    b.row_diffs = boardDiff.get(n) ?? 0;
    b.identical = inputOk && !inClass.has(n);
    if (b.identical) identicalBoards++;
  }
  report.slots = slots.length;
  report.boards_identical = identicalBoards;
  report.ms = Date.now() - t0;
  report.work_bytes = duBytes(work);
  // retention of the work folders (only inside <out>/work)
  const works = readdirSync(join(out, 'work')).sort();
  for (const w of works.slice(0, Math.max(0, works.length - keepWork))) rmSync(join(out, 'work', w), { recursive: true, force: true });
  return report;
}

function duBytes(dir) {
  let n = 0;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) n += duBytes(p); else { const s = statSync(p); if (s.nlink === 1) n += s.size; }   // hard links to a snapshot cost nothing
  }
  return n;
}

export function summaryLine(r) {
  const top = Object.entries(r.classes ?? {}).sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([k, v]) => `${k} ${v.n}`).join('; ');
  const h = r.files?.['scan-history.tsv'] ?? {};
  return `cycle ${r.cycle}: boards read ${r.boards_read}, owned ${r.boards_owned}, identical ${r.boards_identical ?? 0}; input ${JSON.stringify(r.input ?? {})}; history rows ${h.identical ?? 0}/${h.compared ?? 0} identical; last-new ${r.files?.['last-new.json']?.identical ?? 0}/${r.files?.['last-new.json']?.legacy ?? 0}; jd ${JSON.stringify(r.files?.jd ?? {})}; replay misses ${r.replay?.misses ?? 0}; ${r.ms} ms${top ? `; diff classes: ${top}` : ''}`;
}

async function main() {
  const a = process.argv.slice(2), opt = (n, d) => (a.includes(`--${n}`) ? a[a.indexOf(`--${n}`) + 1] : d);
  if (a.includes('--help')) { console.log('usage: node core/legacy/shadow-run.mjs (--pre <snap> --post <snap> | --auto --snaps <root>) --raw <raw> --data <scan dir> --profile <dir> --out <root> [--keep-work 2]'); return 0; }
  const ts = () => new Date().toISOString();
  const log = (m) => console.log(`${ts()} ${m}`);
  const out = resolve(opt('out')), common = { raw: resolve(opt('raw')), data: resolve(opt('data')), profileDir: resolve(opt('profile')), out, keepWork: Number(opt('keep-work', 2)), log, register: (opt('register') ?? '').split(',').filter(Boolean),
    // the live crawl's lifecycle mode: --lifecycle on|shadow|off, else read from its cycle log (--cycle-logs, default ~/atlas/logs/cycle)
    lifecycle: opt('lifecycle') ?? null, cycleLogs: resolve(opt('cycle-logs') ?? join(process.env.HOME ?? '', 'atlas', 'logs', 'cycle')) };
  mkdirSync(join(out, 'reports'), { recursive: true });
  let pairs = [];
  if (a.includes('--auto')) {
    const root = resolve(opt('snaps'));
    const snaps = readdirSync(root).filter((f) => /^\d{8}T\d{6}Z$/.test(f)).sort();
    const done = new Set(readdirSync(join(out, 'reports')).map((f) => f.replace(/\.json$/, '')));
    for (let i = 1; i < snaps.length; i++) if (!done.has(snaps[i])) pairs.push([join(root, snaps[i - 1]), join(root, snaps[i]), snaps[i]]);
    if (opt('max')) pairs = pairs.slice(0, Number(opt('max')));   // oldest first: the own store must see the cycles in order
  } else pairs.push([resolve(opt('pre')), resolve(opt('post')), opt('post').split(/[\\/]/).filter(Boolean).at(-1)]);
  if (!pairs.length) { log('own-shadow: no new snapshot pair'); return 0; }
  let failed = 0;
  for (const [pre, post, name] of pairs) {
    log(`own-shadow: start ${name} (pre ${pre})`);
    try {
      const r = await shadowCycle({ pre, post, ...common });
      writeFileSync(join(out, 'reports', `${name}.json`), JSON.stringify(r, null, 1) + '\n');
      appendFileSync(join(out, 'summary.jsonl'), JSON.stringify({ cycle: r.cycle, owned: r.boards_owned, identical: r.boards_identical, input: r.input, files: r.files, classes: Object.fromEntries(Object.entries(r.classes).map(([k, v]) => [k, v.n])), transitions: r.transitions, ms: r.ms, work_bytes: r.work_bytes }) + '\n');
      log(`own-shadow: ${summaryLine(r)}`);
    } catch (e) { failed++; log(`own-shadow: FAILED ${name}: ${e?.stack ?? e}`); }
  }
  return failed ? 1 : 0;
}

if (/core[\\/]legacy[\\/]shadow-run\.mjs$/.test(process.argv[1] ?? '')) process.exitCode = await main();
