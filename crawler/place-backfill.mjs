#!/usr/bin/env node
// Place backfill (place ladder rung 2): the place of every open role whose list or feed names none, read from the job's own page.
//
// For each open role in <data>/scan-history.tsv whose location text names no place, the provider's own detail reader is asked first
// (placeReaders[provider](job, slug): e.g. Workday's detail record with additionalLocations and country), else the job page's
// schema.org JobPosting jobLocation / microdata / meta tags (pagePlaces). What the page states is stored raw in
// <data>/place-detail.json; the geocoder (jobcrawl/geo/ladder.py) reads it as rung 2 and decides what the strings mean.
//
//   node crawler/place-backfill.mjs --profile <dir> --data <dir> [--budget 300] [--minutes 0] [--host-delay 1500] [--concurrency 4]
//                                   [--host-fail-limit 5] [--dry-run] [--retry-failed]
//
// "Names no place" is decided by <data>/places.json (jobcrawl.geo.sanitize: location text -> resolved places) with cache misses resolved locally. A role whose raw text is unknown to the geocoder (stored raw, "unresolved") is also read: the page may
// carry a spelling the geocoder knows.
//
// Pacing: the crawl policy of policy.mjs sits around every request (robots.txt advisory or strict per the profile's crawl.robots,
// Crawl-delay floor, 429/503 cooldowns), plus --host-delay between two requests to one host, --concurrency hosts in parallel.
// Budget: --budget requests per run (and --minutes), queue order = roles with no place at all first, then roles whose text is
// unresolved; newest first within a class. The unfinished remainder is simply the next run's queue (state is kept per URL), so the
// run rides the 20-minute cycle. A failed URL retries after 1, 7, 30, then 90 days; a page that states no place is final for 30 days.
// Log (stdout): a start line with the plan, a progress line every 50 requests, a result line with per-source counts and the queue left.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { placeReaders, resolve, setCacheDir, pagePlaces } from './providers.mjs';
import { loadProfile, profileDirFromArgs, resolveDataDir, applyProfileFilters } from './profile.mjs';
import { setUserAgent } from './useragent.mjs';
import { configurePolicy, refuseHost, policyFromProfile, installGuard, policySummary, flushPolicy, policySettled } from './policy.mjs';
import { runQueue, nextRetry, lockIsActive, loadHistory } from './detail-backfill.mjs';
import { lacksPlace } from './place-read.mjs';

const NO_SCRAPE = /linkedin\.|indeed\.|glassdoor\.|xing\./i;
const EMPTY_RECHECK_MS = 30 * 864e5;   // a page that states no place is asked again after this long
// hosts that refuse bursts (Workday answered HTTP 403 for ag.wd3 after ~29 requests at 1.5 s): a longer gap, doubled again after each refusal
const HOST_DELAYS = { 'myworkdayjobs.com': 4000 };
const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };

/**
 * The work list. history: Map url -> row; boards: Map company -> {provider, slug}; state: the saved state (url -> {ok, places, ...});
 * placed(location) -> true when the geocoder found a place in that text (default: not lacksPlace). Returns { queue, skipped }.
 * Class 0: the text is empty or a non-place ("Location not stated", "3 Locations", "Remote"); class 1: the text is unresolved (named
 * something the geocoder does not know). Newest first within a class.
 */
export function planPlaces({ history, boards = new Map(), state = {}, placed = (t) => !lacksPlace(t), now = Date.now(), retryFailed = false, euresLane = false, statuses = ['open'] }) {
  const want = new Set(statuses);
  const skipped = { status: 0, 'has-place': 0, 'no-scrape': 0, 'eures-lane': 0, done: 0, waiting: 0 };
  const queue = [];
  for (const row of history.values()) {
    if (!want.has(row.status)) { skipped.status++; continue; }
    if (placed(row.location)) { skipped['has-place']++; continue; }
    if (NO_SCRAPE.test(row.url)) { skipped['no-scrape']++; continue; }
    const board = boards.get(row.company) ?? null;
    if (euresLane && (board?.provider === 'eures' || /^https?:\/\/(?:(?:www\.)?europa\.eu\/eures\/|eures\.europa\.eu\/)/i.test(row.url))) {
      skipped['eures-lane']++;
      continue;
    }
    const st = state[row.url];
    if (st?.ok && (st.places?.length || now - st.t < EMPTY_RECHECK_MS)) { skipped.done++; continue; }
    if (st && !st.ok && st.next > now && !retryFailed) { skipped.waiting++; continue; }
    queue.push({ row, board, priority: lacksPlace(row.location) ? 0 : 1, host: hostOf(row.url) });
  }
  queue.sort((a, b) => a.priority - b.priority || String(b.row.first_seen ?? '').localeCompare(String(a.row.first_seen ?? '')));
  return { queue, skipped };
}

/** One role's places: the provider's detail reader when it has one, else the page reader. -> { places, source, remote? } */
export async function readPlaces(job, board, readers = placeReaders) {
  if (board && Object.hasOwn(readers, board.provider)) {
    const r = await readers[board.provider](job, board.slug);
    if (r?.places?.length || r?.remote) return r;
  }
  return pagePlaces(job);
}

function readJson(file, dflt) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return dflt; } }

/** Resolve cache misses in one local Python batch using the same geocoder as the cache producer. */
export function resolvePlacement(history, known) {
  const missing = [...new Set([...history.values()].filter((r) => r.status === 'open' && !lacksPlace(r.location)
    && !Object.hasOwn(known, r.location)).map((r) => r.location))];
  const resolved = new Set();
  if (missing.length) {
    const r = spawnSync(process.env.PYTHON ?? 'python3', ['-c',
      'import json, sys; from jobcrawl.geo.sanitize import entry; print(json.dumps([i for i, t in enumerate(json.load(sys.stdin)) if entry(t)["places"]]))'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), input: JSON.stringify(missing), encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new Error(`could not resolve missing places: ${r.error ?? r.stderr}`);
    for (const i of JSON.parse(r.stdout)) resolved.add(missing[i]);
  }
  return (t) => !lacksPlace(t) && (Object.hasOwn(known, t) ? known[t].places.length > 0 : resolved.has(t));
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(`--${n}`);
  const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
  if (flag('help') || args.includes('-h')) {
    console.log('Usage: node crawler/place-backfill.mjs [--profile <dir>] [--data <dir>] [--budget N] [--minutes N] [--host-delay MS] [--concurrency N] [--host-fail-limit N] [--dry-run] [--retry-failed]');
    return;
  }
  const t0 = Date.now();
  const say = (m) => console.log(`place-backfill: ${m}`);
  let PROFILE;
  try { PROFILE = loadProfile(profileDirFromArgs(args)); } catch (e) { console.error(`place-backfill: ${e.message}`); process.exit(2); }
  if (!PROFILE) { console.error('place-backfill: no profile. Pass --profile <dir> or set JOBCRAWL_PROFILE.'); process.exit(2); }
  setUserAgent(PROFILE.userAgent);
  const dataDir = resolveDataDir(opt('data'), PROFILE);
  setCacheDir(dataDir);
  const lockFile = pathResolve(dataDir, 'place-backfill.lock');
  if (existsSync(lockFile) && lockIsActive(readFileSync(lockFile, 'utf8'))) { say('another run is active, skipping'); return; }
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  const release = () => { try { unlinkSync(lockFile); } catch { /* already gone */ } };
  process.on('exit', release);
  configurePolicy({ ...policyFromProfile(PROFILE, dataDir), shareCooldown: true });
  installGuard({ egress: true });
  try { await run({ flag, opt, t0, say, PROFILE, dataDir }); } finally { release(); }
}

async function run({ flag, opt, t0, say, PROFILE, dataDir }) {
  const cfg = applyProfileFilters(JSON.parse(readFileSync(PROFILE.companiesFile, 'utf8')), PROFILE);
  const boards = new Map();
  for (const c of cfg.tracked_companies ?? []) { if (c.enabled === false) continue; const r = resolve(c); if (r) boards.set(c.name, r); }
  const history = loadHistory(pathResolve(dataDir, 'scan-history.tsv'));
  const stateFile = pathResolve(dataDir, 'place-detail.json');
  const state = readJson(stateFile, {});
  const saveState = () => { writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); renameSync(`${stateFile}.tmp`, stateFile); };
  const known = readJson(pathResolve(dataDir, 'places.json'), {}) ?? {};
  const placed = resolvePlacement(history, known);
  const budget = Number(opt('budget', 300)), hostDelay = Number(opt('host-delay', 1500)), concurrency = Number(opt('concurrency', 4));
  const maxMs = Number(opt('minutes', 0)) * 60000, hostFailLimit = Number(opt('host-fail-limit', 5));
  const plan = planPlaces({ history, boards, state, placed, euresLane: PROFILE.euresLane, retryFailed: flag('retry-failed') });
  const c0 = plan.queue.filter((q) => q.priority === 0).length;
  say(`start: ${history.size} history rows, ${boards.size} boards; ${plan.queue.length} roles without a place (empty text ${c0}, unresolved ${plan.queue.length - c0}); `
    + `skipped ${JSON.stringify(plan.skipped)}; budget ${budget}${maxMs ? ` or ${maxMs / 60000} min` : ''}, host delay ${hostDelay} ms, ${concurrency} hosts at a time`);
  if (flag('dry-run') || !plan.queue.length) { say(`result: dry run, nothing fetched${plan.queue.length ? '' : ' (queue empty)'}`); return; }
  const counts = {};
  let ok = 0, found = 0, fail = 0;
  const bump = (k, f) => { const c = (counts[k] ??= { read: 0, found: 0, fail: 0 }); c[f]++; };
  const fetchOne = async ({ row, board }) => {
    const r = await readPlaces({ url: row.url, title: row.title, company: row.company }, board);
    return { ok: true, places: r?.places ?? [], source: r?.source ?? '', remote: r?.remote === true };
  };
  const onDone = ({ row, board }, res, i) => {
    const key = board?.provider ?? 'page';
    const st = state[row.url] ?? { tries: 0 };
    st.tries++; st.t = Date.now();
    if (res.ok) { st.ok = true; st.places = res.places; st.source = res.source; st.remote = res.remote; delete st.next; ok++; bump(key, 'read'); if (res.places.length) { found++; bump(key, 'found'); } }
    else { st.ok = false; if (res.error) st.error = String(res.error).slice(0, 120); st.next = nextRetry(st.tries); fail++; bump(key, 'fail'); say(`FAILED ${row.url}: ${st.error ?? 'error'}`); }
    state[row.url] = st;
    if (i % 50 === 0) {
      saveState();
      const dt = (Date.now() - t0) / 1000;
      say(`progress: ${i}/${Math.min(budget, plan.queue.length)} read, ${found} with a place, ${fail} failed, ${dt.toFixed(0)} s, ${(i / dt).toFixed(2)} req/s`);
    }
  };
  const done = await runQueue(plan.queue, fetchOne, { budget, hostDelay, hostDelays: HOST_DELAYS, concurrency, maxMs, hostFailLimit, onDone, onRefused: (host) => refuseHost(host, 60) });
  saveState();
  await policySettled();
  flushPolicy();
  const left = plan.queue.length - done.length;
  say(`result: ${ok} read, ${found} gave a place, ${fail} failed in ${((Date.now() - t0) / 1000).toFixed(0)} s; per provider ${Object.entries(counts).map(([v, c]) => `${v} ${c.found}/${c.read}${c.fail ? ` (${c.fail} failed)` : ''}`).join(', ')}; `
    + `${left} left for the next run${done.skipped.time ? `; ${done.skipped.time} not started (time limit)` : ''}${done.skipped.host_failing ? `; ${done.skipped.host_failing} left on failing hosts (${done.skipped.hosts.slice(0, 5).join(', ')})` : ''}`);
  for (const line of policySummary()) say(`policy: ${line}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`place-backfill: FAILED ${e.stack ?? e.message}`); process.exit(1); });
}
