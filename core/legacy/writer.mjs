// The own-path writer: the legacy output files (scan-history.tsv, jd/*.md, last-new.json, job-meta.json, lifecycle/, admit-state.json,
// crawl-state.json, source-health.json, liveness-guard.json, probation-state.json, title-released.tsv, simhash cache, board labels) for
// a set of boards whose answers come from the new path's own read, with the legacy semantics. A port of crawl.mjs scan() after the fetch
// (crawl.mjs ~400-1115), with every input explicit:
//   - the files are read from and written to `dataDir`, a work folder prepared by the caller (core/legacy/shadow-run.mjs hard-links the
//     pre-cycle files there; every file is replaced by rename or written fresh, so a hard-linked input is never changed in place). The
//     descriptions go through `jd` (an overlay: reads may fall through to another folder, writes stay in the work folder).
//   - the clock is the cycle's (clock.start: the crawl's scan start, clock.at(): the processing time, clock.end: the end of scan()).
//   - the close decision for a missing open row of a board can come from the new path's state (`decide`, core/route/authority.mjs).
//
// Boundary (state it plainly): the writer starts from the legacy files (scan-history.tsv and the other state files of the work folder)
// and uses the new path's state store only for the close decision of a missing open row (`decide`). It is not yet a writer FROM the
// store: the store holds the delta state (open/departed, first/last seen) but not the legacy row fields (status extra/filtered/dup,
// company as shown, the posting date) that the files carry. Moving those into the store is the next step before the TSV can be derived.
//
// Rule inventory (crawl.mjs -> here). Ported 1:1 (same code, explicit inputs): broad title/location filters, site whitelist, stale
// aggregator postings, "shadowed by the employer ATS", strict relevance gate, probation (gate, junk gate, report), collect-only, extra,
// title release (caps, window, extra shift, title-released.tsv), the dup takeover and cross-listing of new rows, the startup cross-listing
// sweep, admission (withdraw from complete answers, mayHide, mayClose, saidGone), the capped-answer rule, incomplete answers, the
// liveness guard, lifecycle observations (shadow) and lifecycle `on` (K misses + floor; unknown), the 3-day sweep, history prune,
// interval_hours scheduling (crawl-state.json), source health + reprofile, board labels, job-meta, last-new, saveJd (new file + header
// fix), lazy descriptions (fetchDescription / page reads, through `lazyJd`).
// Delegated, with the reason:
//   - the provider circuit breaker and the fetch itself: the caller reads the boards (the new path's readBoard; a breaker-skipped board
//     is passed as { skipped: true }).
//   - the rolling description backfill (crawl.mjs ~933-1003): catalogue-wide maintenance over every open row whatever board is due, not
//     a board's output; it stays a cycle step (later its own job), and its rewrites of existing descriptions are reported as such.
//   - description retention (jdCleanup): a sweep over the whole jd folder by history status; it stays a cycle step (core/state/retention
//     is its new home), never decided per board.
//   - triage log rows (logs/crawl-triage.jsonl) and the cycle notes: diagnostics, returned in the summary instead of written.
// Cross-board inputs (a board's verdict depends on other boards): the history of every board (directEmployers, the cross-listing index,
// the protected set, openByBoard), the admissions of every board, the industry aggregators' employers this cycle and the title-release
// cap per cycle. The caller passes what it has; in a mixed cycle (some boards legacy) these come from the pre-cycle files.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve as pathResolve } from 'node:path';
import { loadLabels, saveLabels, merge as mergeLabel } from '../../crawler/board-labels.mjs';
import { fingerprintText } from '../../crawler/fingerprint.mjs';
import { isCrossListing, sameEmployer, canonCompany, canonTitle, isAggregatorRow, isAggregatorEntry, rowPostingKeys, setApplyKeys } from '../../crawler/crosslist.mjs';
import { isRelevantRole, makeEmployerIndex, protectedFromHistory, loadCatalogueNames, strictVerdict, probationCycle, newProbation,
  INDUSTRY_AGGREGATOR_PROVIDERS, PROBATION_VERDICT } from '../../crawler/relevance.mjs';
import { junkVerdict } from '../../crawler/junkgate.mjs';
import { reprofileCycle } from '../../crawler/profiler/health.mjs';
import { writeHistoryFile } from '../../crawler/history-write.mjs';
import { livenessGuard, isCappedAnswer, hostOf } from '../../crawler/resilience.mjs';
import { openLifecycle } from '../../crawler/lifecycle.mjs';
import { openAdmissions, degraded, oneLine } from '../../crawler/admission.mjs';
import { jdFileName } from '../../crawler/jdclean.mjs';
import { makeBoardProcessor } from './board-processor.mjs';
import { HEADER, LOCATION_VERDICTS, RELEASED_HEADER, norm, postedDate as postedDateAt, prepareFilters, titleVerdictCompiled, locationVerdictCompiled,
  loadTitleRelease, loadReleased, loadHistory, jdBody, clipDescription, jdText, jdPatch } from './filters.mjs';

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** A description store: reads fall through to `readDir` (unless the file was created after the cycle's start), writes go to `dir`. */
export function jdOverlay(dir, { readDir = null, createdAfterStart = new Set() } = {}) {
  const own = (url) => pathResolve(dir, jdFileName(url));
  const other = (url) => (readDir && !createdAfterStart.has(jdFileName(url)) ? pathResolve(readDir, jdFileName(url)) : null);
  const written = new Map();   // file name -> 'new' | 'patched' | 'rewritten'
  return {
    dir, written,
    exists: (url) => existsSync(own(url)) || Boolean(other(url) && existsSync(other(url))),
    read: (url) => (existsSync(own(url)) ? readFileSync(own(url), 'utf8') : readFileSync(other(url), 'utf8')),
    write: (url, text, how) => { mkdirSync(dir, { recursive: true }); writeFileSync(own(url), text); written.set(jdFileName(url), how); },
  };
}

/**
 * Runs the legacy output logic for `companies` (pool order) with their `results` (crawl.mjs shape: { entry, r, jobs } | { error, triage }
 * | { skipped: true }) and writes every output into dataDir. Returns a summary { fresh, problems, stats, triage, written }.
 */
export async function runOwnCycle({ dataDir, jd, cfg, configPath, profile = {}, companies, results, clock, history: historyIn = null, flags = {}, decide = null, reached = null,
  lazyJd = null, env = process.env, log = console.log, lifecycleMode = undefined, boardAt = null, sweepExempt = null }) {
  const F = { jd: true, all: false, refreshOnly: false, noTitleRelease: false, ...flags };
  const OUT_DIR = dataDir;
  const HISTORY = pathResolve(OUT_DIR, 'scan-history.tsv');
  const STATE_FILE = pathResolve(OUT_DIR, 'crawl-state.json');
  const NEW_FILE = pathResolve(OUT_DIR, 'last-new.json');
  const startMs = clock.start.getTime();
  const at = () => (clock.at ? clock.at() : clock.start);
  const today = () => day(at().getTime());
  const postedDate = (raw) => postedDateAt(raw, today());
  const saveJd = (row, j) => {
    if (jd.exists(row.url)) {
      const next = jdPatch(jd.read(row.url), row, j);
      if (next !== null) jd.write(row.url, next, 'patched');
      return;
    }
    if (!j.description) return;
    jd.write(row.url, jdText(row, j), 'new');
  };

  const crawlState = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
  const nowMs = startMs;
  const stagger = (c) => (parseInt(createHash('md5').update(c.name).digest('hex').slice(0, 6), 16) / 0xffffff) * 0.4 + 0.8;
  const history = historyIn ?? loadHistory(HISTORY);   // the caller may pass the pre-cycle history it already loaded (the same file)
  const metaSeen = new Map();
  const PROB_FILE = pathResolve(OUT_DIR, 'probation-state.json');
  let probation = {};
  try { if (existsSync(PROB_FILE)) probation = JSON.parse(readFileSync(PROB_FILE, 'utf8')); } catch {}
  let probationDirty = false;
  const protectedIdx = makeEmployerIndex([
    ...loadCatalogueNames(profile.catalogueFile),
    ...protectedFromHistory(history.values()),
    ...cfg.tracked_companies.filter((c) => !c.probation && !isAggregatorEntry(c)).map((c) => c.name),
  ]);
  const isProtected = (name) => protectedIdx.has(name);
  const compiledFilters = prepareFilters(cfg);
  const titleRel = loadTitleRelease(cfg, configPath, { noRelease: F.noTitleRelease, env, now: clock.start, extraFile: pathResolve(OUT_DIR, 'title-release-extra.json'), log });
  const RELEASED_FILE = pathResolve(OUT_DIR, 'title-released.tsv');
  const releasedAt = loadReleased(RELEASED_FILE);
  const date = day(startMs);
  const lc = openLifecycle(OUT_DIR, { ...(lifecycleMode ? { mode: lifecycleMode } : {}), now: at, log });
  const fresh = [];
  const problems = [];
  const needLazyJd = [];
  const dropReasons = {};
  const locationDrops = {};
  const noteDrop = (why, board, normTitle) => {
    dropReasons[why] = (dropReasons[why] ?? 0) + 1;
    if (LOCATION_VERDICTS.has(why) && !titleVerdictCompiled(compiledFilters, normTitle, board)) locationDrops[board] = (locationDrops[board] ?? 0) + 1;
  };
  const GUARD_FILE = pathResolve(OUT_DIR, 'liveness-guard.json');
  let guardState = {};
  try { if (existsSync(GUARD_FILE)) guardState = JSON.parse(readFileSync(GUARD_FILE, 'utf8')); } catch {}
  const HEALTH_FILE = pathResolve(OUT_DIR, 'source-health.json');
  let health = {};
  try { if (existsSync(HEALTH_FILE)) health = JSON.parse(readFileSync(HEALTH_FILE, 'utf8')); } catch {}
  const profileOf = new Map(cfg.tracked_companies.filter((c) => c.profile).map((c) => [c.name, c.profile]));
  function noteHealth(name, ok, n) {
    const h = (health[name] ??= { fails: 0, zero: 0, last_jobs: 0, last_ok: '' });
    if (!ok) h.fails++;
    else { h.fails = 0; h.last_ok = today(); if (n > 0) { h.last_jobs = n; h.zero = 0; } else if (h.last_jobs > 0) h.zero++; }
    if (h.fails >= 3) problems.push(`ALERT ${name}: failed ${h.fails} cycles in a row (last ok ${h.last_ok || 'never'})`);
    if (h.zero >= 3) problems.push(`ALERT ${name}: returned 0 jobs for ${h.zero} cycles (last non-empty run had ${h.last_jobs})`);
    const rp = reprofileCycle(h, profileOf.get(name), { ok, n, today: today() });
    if (rp) problems.push(`${name}: ${rp}`);
  }
  const stats = { fetched: 0, filtered: 0, seen: 0, crosslisted: 0, shadowed: 0 };
  const boardNames = new Set(cfg.tracked_companies.filter(isAggregatorEntry).map((c) => c.name));
  const failing = cfg.tracked_companies.filter((c) => { const h = health[c.name]; return h && (h.fails >= 3 || h.zero >= 3); }).map((c) => c.name);
  const directEmployers = [];
  { const seen = new Set();
    for (const row of history.values()) {
      if (row.status !== 'open' || isAggregatorRow(row, boardNames)) continue;
      const k = canonCompany(row.company);
      if (k && !seen.has(k)) { seen.add(k); directEmployers.push(row.company); }
    } }
  const employerHasAts = (company) => !!company && directEmployers.some((e) => sameEmployer(e, company)) && !failing.some((n) => sameEmployer(n, company));
  const SHADOWED = 'shadowed by the employer ATS';

  const SIMHASH_CACHE_FILE = pathResolve(OUT_DIR, 'simhash-cache.v2.json');
  let simHashCache = {};
  if (existsSync(SIMHASH_CACHE_FILE)) { try { simHashCache = JSON.parse(readFileSync(SIMHASH_CACHE_FILE, 'utf8')); } catch {} }
  let simHashDirty = false;
  const fpOf = (row) => {
    if (simHashCache[row.url]) return simHashCache[row.url];
    if (!jd.exists(row.url)) return '';
    try {
      const fp = fingerprintText(jdBody(jd.read(row.url)));
      if (fp) { simHashCache[row.url] = fp; simHashDirty = true; }
      return fp;
    } catch { return ''; }
  };
  const openIndex = [];
  const loadApplyKeys = (row) => { if (isAggregatorRow(row, boardNames) && jd.exists(row.url)) try { setApplyKeys(row, jdBody(jd.read(row.url))); } catch {} };
  for (const row of history.values()) if (row.status === 'open') { loadApplyKeys(row); const fp = fpOf(row); if (fp || rowPostingKeys(row).length) openIndex.push({ fp, row }); }
  {
    const directIdx = openIndex.filter((d) => d.row.status === 'open' && !isAggregatorRow(d.row, boardNames));
    const byKey = new Map(), byTok = new Map();
    const keyOf = (k) => `${k.vendor}|${k.id}`;
    for (const d of directIdx) {
      for (const k of rowPostingKeys(d.row)) { const x = keyOf(k); (byKey.get(x) ?? byKey.set(x, []).get(x)).push(d); }
      if (d.fp) for (const t of new Set(canonTitle(d.row.title).split(' ').filter(Boolean))) (byTok.get(t) ?? byTok.set(t, []).get(t)).push(d);
    }
    let swept = 0;
    for (const e of openIndex) {
      if (e.row.status !== 'open' || !isAggregatorRow(e.row, boardNames)) continue;
      const cand = new Set();
      for (const k of rowPostingKeys(e.row)) for (const d of byKey.get(keyOf(k)) ?? []) cand.add(d);
      if (e.fp) {
        const toks = [...new Set(canonTitle(e.row.title).split(' ').filter(Boolean))].sort((x, y) => (byTok.get(x)?.length ?? 0) - (byTok.get(y)?.length ?? 0));
        for (const t of toks.slice(0, Math.floor(0.2 * toks.length) + 1)) for (const d of byTok.get(t) ?? []) cand.add(d);
      }
      for (const d of cand) {
        if (d.row.status === 'open' && isCrossListing(e.fp, e.row, d.fp, d.row, boardNames)) { e.row.status = 'dup'; stats.crosslisted++; swept++; break; }
      }
    }
    if (swept) log(`cross-listing sweep: ${swept} open aggregator copies of an open direct posting marked dup (${directIdx.length} direct rows checked against)`);
  }
  const findOriginal = (fp, row) => openIndex.find((e) => e.row.status === 'open' && e.row.url !== row.url && isCrossListing(fp, row, e.fp, e.row, boardNames));

  const boardLabels = loadLabels(OUT_DIR);
  const triageRows = [];
  let labelsDirty = false;

  for (const res of results) {
    if (res && !res.error && !res.skipped && INDUSTRY_AGGREGATOR_PROVIDERS.has(res.r.provider)) for (const j of res.jobs) if (j.company) protectedIdx.add(j.company);
  }
  const trustedSg = protectedIdx;
  const filling = [];
  let gatedSg = 0, gatedProbation = 0;
  const openByBoard = new Map();
  for (const row of history.values()) {
    if (row.status !== 'open' || !row.company) continue;
    const keys = new Set([row.company]);
    for (let a = row.company.indexOf('(via '); a >= 0; a = row.company.indexOf('(via ', a + 1)) if (row.company.endsWith(')')) keys.add(row.company.slice(a + 5, -1));
    for (const k of keys) (openByBoard.get(k) ?? openByBoard.set(k, []).get(k)).push(row);
  }
  const adm = openAdmissions(OUT_DIR, {
    now: nowMs, history, log,
    lifecycleState: () => { const f = pathResolve(OUT_DIR, 'lifecycle', 'state.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).urls ?? null : null; },
  });
  adm.withdrawFromAnswers(results.flatMap((res, i) => {
    if (!res || res.skipped || res.error || !Array.isArray(res.jobs)) return [];
    const n = res.jobs.length, emptyOk = res.jobs.emptyOk === true;
    return [{ board: companies[i].name, listed: new Set(res.jobs.map((j) => j.url)), emptyOk,
      complete: !res.jobs.incomplete && !isCappedAnswer(n) && (n > 0 || emptyOk) }];
  }));
  const decisions = { closed_by_new: 0, kept_by_new: 0, legacy_rule: 0 };
  const counts = { gatedSg: 0, gatedProbation: 0 }, dirty = { labels: false, simHash: false, probation: false };
  const processBoard = makeBoardProcessor({ companies, cfg, history, adm, lc, decide, reached, compiledFilters, titleRel, releasedAt, probation, isProtected, trustedSg,
    guardState, crawlState, nowMs, stagger, date, at, boardAt, postedDate, noteHealth, noteDrop, problems, filling, stats, metaSeen, boardLabels,
    boardNames, employerHasAts, openByBoard, openIndex, findOriginal, fpOf, loadApplyKeys, simHashCache, saveJd, jdExists: jd.exists, needLazyJd,
    fresh, triageRows, decisions, flags: F, dryRun: false, junkGate: profile.junkGate, counts, dirty });
  results.forEach((res, i) => processBoard(res, i));
  if (dirty.labels) labelsDirty = true;
  if (dirty.simHash) simHashDirty = true;
  if (dirty.probation) probationDirty = true;
  gatedSg += counts.gatedSg; gatedProbation += counts.gatedProbation;

  // lazy descriptions: the legacy order and caps (native fetchDescription first, then page reads, GENERIC_JD_PER_CYCLE), through `lazyJd`
  // (the caller's reader: in the shadow a replay of the cycle's captured answers, never a new request)
  const lazy = { asked: needLazyJd.length, got: 0, failed: 0, skipped: 0 };
  if (needLazyJd.length && lazyJd) {
    const failedFile = pathResolve(OUT_DIR, 'jd-failed.json');
    let failed = {};
    try { failed = JSON.parse(readFileSync(failedFile, 'utf8')); } catch {}
    const retryAfter = at().getTime() - 7 * 864e5;
    const due = (x) => !(failed[x.row.url] > retryAfter);
    const GENERIC = Number(env.GENERIC_JD_PER_CYCLE ?? 300);
    const NO_SCRAPE = /linkedin\.|indeed\.|glassdoor\.|xing\./i;
    const native = needLazyJd.filter((x) => lazyJd.hasNative(x.r.provider) && due(x));
    const generic = needLazyJd.filter((x) => !lazyJd.hasNative(x.r.provider) && !NO_SCRAPE.test(x.row.url) && due(x)).slice(0, GENERIC);
    lazy.skipped = needLazyJd.length - native.length - generic.length;
    for (const { row, j, r } of [...native, ...generic]) {
      j.description = await lazyJd.read(j, r).catch(() => '');
      if (j.description) { saveJd(row, j); lazy.got++; } else { failed[row.url] = at().getTime(); lazy.failed++; }
    }
    for (const [u, t] of Object.entries(failed)) if (t < at().getTime() - 14 * 864e5) delete failed[u];
    writeFileSync(failedFile, JSON.stringify(failed));
  }

  fresh.sort((a, b) => Number(b.seniority) - Number(a.seniority) || a.company.localeCompare(b.company));
  problems.unshift(adm.summaryLine());
  if (adm.degradedLine()) log(adm.degradedLine());
  // sweep at the end of scan() (clock.end)
  const endMs = clock.end.getTime();
  const cutoff = new Date(endMs - 3 * 864e5).toISOString().slice(0, 10);
  const lcOn = lc?.mode === 'on';
  for (const row of history.values()) {
    if (!((row.status === 'open' || row.status === 'dup' || row.status === 'extra') && row.last_seen < cutoff)) continue;
    if (sweepExempt?.(row)) continue;   // as crawl.mjs: a board the live crawl backed off keeps its roles until its own (longer) cutoff
    if (!lcOn) row.status = 'gone';
    else if (lc.closable(row.url)) row.status = 'gone';
    else if (lc.unknownSince(row.url, row.last_seen)) row.status = 'unknown';
  }
  const pruneDays = Number(profile.historyPruneDays) || 0, archived = [];
  if (pruneDays > 0) {
    const pruneCutoff = new Date(endMs - pruneDays * 864e5).toISOString().slice(0, 10);
    for (const [url, row] of history.entries()) {
      if ((row.status === 'gone' || row.status === 'filtered') && row.last_seen < pruneCutoff) { archived.push(row); history.delete(url); }
    }
    if (archived.length) {
      const file = pathResolve(OUT_DIR, 'scan-history-archive.tsv'), head = existsSync(file) ? '' : HEADER.join('\t') + '\n';
      appendFileSync(file, head + archived.map((r) => HEADER.map((h) => String(r[h] ?? '').replace(/[\t\n]/g, ' ')).join('\t')).join('\n') + '\n');
    }
  }
  lc?.flush();
  writeHistoryFile(HISTORY, HEADER, history.values());
  if (titleRel?.extra) {
    const x = titleRel.extra.data;
    x.released = Number(x.released || 0) + titleRel.released;
    x.cycles = [...(x.cycles ?? []), { at: clock.end.toISOString(), released: titleRel.released }];
    writeFileSync(titleRel.extra.file, JSON.stringify(x, null, 1) + '\n');
  }
  if (titleRel || releasedAt.size) {
    const keep = [...releasedAt].filter(([u]) => history.get(u)?.status === 'open');
    writeFileSync(RELEASED_FILE + '.tmp', [RELEASED_HEADER, ...keep.map(([u, d]) => `${u}\t${d}`)].join('\n') + '\n');
    renameSync(RELEASED_FILE + '.tmp', RELEASED_FILE);
  }
  if (labelsDirty) saveLabels(OUT_DIR, boardLabels);
  writeFileSync(STATE_FILE, JSON.stringify(crawlState, null, 1) + '\n');
  for (const k of Object.keys(health)) if (!cfg.tracked_companies.some((c) => c.name === k)) delete health[k];
  writeFileSync(HEALTH_FILE, JSON.stringify(health, null, 1) + '\n');
  for (const k of Object.keys(guardState)) if (!cfg.tracked_companies.some((c) => c.name === k)) delete guardState[k];
  writeFileSync(GUARD_FILE, JSON.stringify(guardState, null, 1) + '\n');
  try { adm.save(); } catch (e) { log(degraded(`admit-state.json not written (${oneLine(e.message)}), continuing with a fresh seed at the next run`)); }
  if (probationDirty || Object.keys(probation).length) {
    if (probationDirty) writeFileSync(PROB_FILE, JSON.stringify(probation, null, 1) + '\n');
    const rows = Object.entries(probation).filter(([, s]) => s.state === 'disabled').map(([name, s]) => ({ name, reason: s.reason, disabled_at: s.disabled_at, wrong_streak: s.wrong_streak, cycles_ok: s.cycles_ok, relevant_seen: s.relevant_seen, irrelevant_seen: s.irrelevant_seen, last_cycle: s.last_cycle, sample_irrelevant: s.sample_irrelevant }));
    const count = (k) => Object.values(probation).filter((s) => s.state === k).length;
    writeFileSync(pathResolve(OUT_DIR, 'probation-report.json'), JSON.stringify({ updated: clock.end.toISOString(), how_to_reenable: 'set "reenable": true on the company in probation-state.json (or remove "probation" from its companies.json entry)', counts: { probation: count('probation'), promoted: count('promoted'), protected: count('protected'), disabled: rows.length }, disabled: rows }, null, 1) + '\n');
  }
  if (simHashDirty) {
    for (const url of Object.keys(simHashCache)) if (!history.has(url)) delete simHashCache[url];
    try { writeFileSync(`${SIMHASH_CACHE_FILE}.tmp`, JSON.stringify(simHashCache) + '\n'); renameSync(`${SIMHASH_CACHE_FILE}.tmp`, SIMHASH_CACHE_FILE); } catch {}
  }
  // job-meta.json (crawl.mjs writeJobMeta)
  {
    const f = pathResolve(OUT_DIR, 'job-meta.json');
    let prev = {};
    try { prev = JSON.parse(readFileSync(f, 'utf8')).jobs ?? {}; } catch {}
    const jobs = {};
    for (const [url, row] of history) { if (row.status !== 'open') continue; const m = metaSeen.get(url) ?? prev[url]; if (m) jobs[url] = m; }
    writeFileSync(`${f}.tmp`, JSON.stringify({ updated: clock.end.toISOString(), jobs })); renameSync(`${f}.tmp`, f);
  }
  writeFileSync(NEW_FILE, JSON.stringify({ date, rows: fresh.map(({ url, company, title, location, first_seen, seniority, posted }) => ({ url, company, title, location, first_seen, seniority, posted })) }, null, 1) + '\n');
  return { fresh, problems, stats, triage: triageRows, decisions, lazy, filling, dropReasons, titleRelease: titleRel ? { released: titleRel.released, kept: titleRel.kept, deferred: titleRel.deferred, maxCycle: titleRel.maxCycle } : null, history };
}
