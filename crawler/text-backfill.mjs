#!/usr/bin/env node
// Text backfill: a posting excerpt for the open roles that are shown without text (the group view's out-of-scope roles, and any open role
// with no saved description).
//
// The crawl saves a description file (<data>/jd/<hash>.md) only for in-scope roles, under a budget. A role of a company group
// (crawler/company-groups.json) that the crawl keeps only for its title (history status 'extra'), or an open role whose file is missing,
// reaches the pages with a title and nothing else. This runner fetches the posting text where it is one request, the provider's own
// detail reader first (Workday: /wday/cxs/.../job/<path> .jobPostingInfo.jobDescription; every provider with a fetchDescription),
// else the job page's schema.org JobPosting description (pageDescription), cuts it to plain text and stores an EXCERPT
// (~1,200 characters, public job text only, no contact section) in <data>/text-excerpt.json:
//   { <url>: { ok, t: <fetch time ms>, x: <excerpt>, n: <full length>, src: <provider or 'page'>, tries, next? } }
// The board build (madenetwork.de tools/update_jobs.py) reads that sidecar for roles that have no jobs-desc shard entry.
//
//   node crawler/text-backfill.mjs --profile <dir> --data <dir> [--groups <company-groups.json>] [--budget 300] [--minutes 0]
//                                  [--host-delay 1500] [--concurrency 4] [--host-fail-limit 5] [--sites "Manching,Taufkirchen,..."]
//                                  [--dry-run] [--retry-failed]
//
// Queue order: class 0 = a group role at one of --sites (default: the Airbus site list above), class 1 = the rest
// of the group's roles, class 2 = every other open role without a saved description; newest first within a class. Same pacing as the
// place backfill: crawl policy around every request (robots, Crawl-delay floor, 429/503 cooldowns), --host-delay between two requests to
// a host, --concurrency hosts in parallel, a host that fails --host-fail-limit times in a row is left for the next run. State is kept per
// URL: a failed URL retries after 1, 7, 30, 90 days, a page that yields no text is final for 30 days. One instance per data directory
// (<data>/text-backfill.lock). Log (stdout): a start line with the plan, a progress line every 50 requests, a result line.
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { resolve as pathResolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { providers, resolve, setCacheDir, pageDescriptionStrict } from './providers.mjs';
import { loadProfile, profileDirFromArgs, resolveDataDir, applyProfileFilters } from './profile.mjs';
import { setUserAgent } from './useragent.mjs';
import { configurePolicy, refuseHost, policyFromProfile, installGuard, policySummary, flushPolicy, policySettled } from './policy.mjs';
import { runQueue, nextRetry, lockIsActive, loadHistory } from './detail-backfill.mjs';
import { jdFileName, jdBody, stripContactSection } from './jdclean.mjs';

const NO_SCRAPE = /linkedin\.|indeed\.|glassdoor\.|xing\./i;
const EMPTY_RECHECK_MS = 30 * 864e5;
const EXCERPT = 1200;
const MIN_TEXT = 200;   // a text shorter than this is a stub or a script-rendered page, not a description
// the Airbus sites the group view lists first (owner's list: Hamburg, Bremen, Manching, Ottobrunn and Taufkirchen, Donauwörth, Augsburg; "Hamburg Area",
// "Munich Area" ... variants of Workday match by the city word). A flag, not a rule: --sites
export const DEFAULT_SITES = ['Hamburg', 'Bremen', 'Manching', 'Ottobrunn', 'Taufkirchen', 'Donauwörth', 'Augsburg', 'Munich', 'München'];
// hosts that refuse bursts (Workday answered HTTP 403 for ag.wd3 after ~29 requests at 1.5 s): a longer gap, doubled again after each refusal
const HOST_DELAYS = { 'myworkdayjobs.com': 4000 };
const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };
const VIA = /\s*\(via .*\)\s*$/i;

/** The groups of a company-groups.json document: [{ id, include, slugs, exclude }] with compiled case-insensitive patterns. */
export function loadGroups(doc) {
  const rx = (xs) => (xs ?? []).flatMap((x) => { try { return [new RegExp(x, 'i')]; } catch { return []; } });
  return (doc?.groups ?? []).map((g) => ({ id: String(g.id), include: rx(g.include), slugs: rx(g.slugs), exclude: rx(g.exclude) }));
}

/** The id of the group an employer belongs to ('' for none): the name without "(via ...)" matches an include pattern and the full name no exclude. */
export function groupOf(groups, company, slug = '') {
  const full = String(company ?? '');
  for (const g of groups) {
    if (g.exclude.some((r) => r.test(full))) continue;
    if (g.include.some((r) => r.test(full.replace(VIA, '').trim())) || (slug && g.slugs.some((r) => r.test(slug)))) return g.id;
  }
  return '';
}

/** Plain-text excerpt of a posting text: contact section dropped, whitespace tidied, cut at a sentence or word end near `max`, "…" appended when cut. */
export function excerptOf(text, max = EXCERPT) {
  const t = stripContactSection(String(text ?? '')).replace(/\r/g, '').replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(head.lastIndexOf('. '), head.lastIndexOf('\n'));
  const sp = head.lastIndexOf(' ');
  const at = cut > max * 0.6 ? cut + 1 : (sp > 0 ? sp : max);
  return `${head.slice(0, at).trim()}…`;
}

/**
 * The work list. history: Map url -> row; boards: Map company -> {provider, slug}; groups: loadGroups(); state: the saved sidecar;
 * hasText(url) -> true when a description file with a body exists. Returns { queue, skipped }.
 */
export function planText({ history, boards = new Map(), groups = [], state = {}, hasText = () => false, sites = DEFAULT_SITES, now = Date.now(), retryFailed = false, euresLane = false, statuses = ['open', 'extra'] }) {
  const want = new Set(statuses);
  const siteRx = sites.length ? new RegExp(`\\b(?:${sites.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i') : null;
  const skipped = { status: 0, 'has-text': 0, 'no-scrape': 0, 'eures-lane': 0, done: 0, waiting: 0 };
  const queue = [];
  for (const row of history.values()) {
    if (!want.has(row.status)) { skipped.status++; continue; }
    if (NO_SCRAPE.test(row.url)) { skipped['no-scrape']++; continue; }
    const board = boards.get(row.company) ?? null;
    // the EURES slow lane owns EURES roles: no direct europa.eu page reads from here, with or without a board entry
    if (euresLane && (board?.provider === 'eures' || /^https?:\/\/(?:(?:www\.)?europa\.eu\/eures\/|eures\.europa\.eu\/)/i.test(row.url))) { skipped['eures-lane']++; continue; }
    const gid = groupOf(groups, row.company);
    // an 'extra' role has no description file by design; an open role has one when the crawl saved it
    if (row.status === 'open' && hasText(row.url)) { skipped['has-text']++; continue; }
    if (row.status === 'extra' && !gid) { skipped.status++; continue; }   // out of scope and in no group: shown nowhere
    const st = state[row.url];
    if (st?.ok && (st.x || now - st.t < EMPTY_RECHECK_MS)) { skipped.done++; continue; }
    if (st && !st.ok && st.next > now && !retryFailed) { skipped.waiting++; continue; }
    const priority = gid ? (siteRx && siteRx.test(row.location ?? '') ? 0 : 1) : 2;
    queue.push({ row, board, priority, group: gid, host: hostOf(row.url) });
  }
  queue.sort((a, b) => a.priority - b.priority || String(b.row.first_seen ?? '').localeCompare(String(a.row.first_seen ?? '')));
  return { queue, skipped };
}

/** One role's posting text: the provider's detail reader when it has one, else the page's JobPosting description. -> { text, src } */
export async function readText(job, board, provs = providers) {
  const p = board ? provs[board.provider] : null;
  if (p?.fetchDescription) {
    const text = await p.fetchDescription(job, board.slug);
    if (typeof text === 'string' && text.length >= MIN_TEXT) return { text, src: board.provider };
  }
  const text = await pageDescriptionStrict(job);
  return { text: typeof text === 'string' ? text : '', src: 'page' };
}

/** Exclusive lock creation: true when this process now holds the lock. A stale lock (dead pid or old) is replaced once. */
export function takeLock(lockFile, content) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(lockFile, content, { flag: 'wx' }); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let held = '';
    try { held = readFileSync(lockFile, 'utf8'); } catch { continue; }   // released meanwhile: try again
    if (lockIsActive(held)) return false;
    try { unlinkSync(lockFile); } catch { /* another process replaced it first */ }
  }
  return false;
}

export function readJson(file, dflt) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return dflt;
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(`--${n}`);
  const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
  if (flag('help') || args.includes('-h')) {
    console.log('Usage: node crawler/text-backfill.mjs [--profile <dir>] [--data <dir>] [--groups <company-groups.json>] [--budget N] [--minutes N] [--host-delay MS] [--concurrency N] [--host-fail-limit N] [--sites "A,B"] [--dry-run] [--retry-failed]');
    return;
  }
  const t0 = Date.now();
  const say = (m) => console.log(`text-backfill: ${m}`);
  let PROFILE;
  try { PROFILE = loadProfile(profileDirFromArgs(args)); } catch (e) { console.error(`text-backfill: ${e.message}`); process.exit(2); }
  if (!PROFILE) { console.error('text-backfill: no profile. Pass --profile <dir> or set JOBCRAWL_PROFILE.'); process.exit(2); }
  setUserAgent(PROFILE.userAgent);
  const dataDir = resolveDataDir(opt('data'), PROFILE);
  setCacheDir(dataDir);
  const lockFile = pathResolve(dataDir, 'text-backfill.lock');
  const mine = JSON.stringify({ pid: process.pid, started: new Date().toISOString() });
  if (!takeLock(lockFile, mine)) { say('another run is active, skipping'); return; }
  const release = () => { try { if (readFileSync(lockFile, 'utf8') === mine) unlinkSync(lockFile); } catch { /* already gone or not ours */ } };
  process.on('exit', release);
  configurePolicy({ ...policyFromProfile(PROFILE, dataDir), shareCooldown: true });
  installGuard({ egress: true });
  try { await run({ flag, opt, t0, say, PROFILE, dataDir }); } finally { release(); }
}

async function run({ flag, opt, t0, say, PROFILE, dataDir }) {
  const cfg = applyProfileFilters(JSON.parse(readFileSync(PROFILE.companiesFile, 'utf8')), PROFILE);
  const boards = new Map();
  for (const c of cfg.tracked_companies ?? []) { if (c.enabled === false) continue; const r = resolve(c); if (r) boards.set(c.name, r); }
  const groupsFile = opt('groups', pathResolve(dirname(PROFILE.companiesFile), 'company-groups.json'));
  const groups = existsSync(groupsFile) ? loadGroups(readJson(groupsFile, {})) : [];
  const history = loadHistory(pathResolve(dataDir, 'scan-history.tsv'));
  const jdDir = pathResolve(dataDir, 'jd');
  const hasText = (url) => { try { return jdBody(readFileSync(pathResolve(jdDir, jdFileName(url)), 'utf8')).length > 0; } catch { return false; } };
  const stateFile = pathResolve(dataDir, 'text-excerpt.json');
  const state = readJson(stateFile, {});
  const saveState = () => { writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); renameSync(`${stateFile}.tmp`, stateFile); };
  const sites = opt('sites') ? opt('sites').split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_SITES;
  const budget = Number(opt('budget', 300)), hostDelay = Number(opt('host-delay', 1500)), concurrency = Number(opt('concurrency', 4));
  const maxMs = Number(opt('minutes', 0)) * 60000, hostFailLimit = Number(opt('host-fail-limit', 5));
  const plan = planText({ history, boards, groups, state, hasText, sites, retryFailed: flag('retry-failed'), euresLane: PROFILE.euresLane });
  const byClass = [0, 1, 2].map((p) => plan.queue.filter((q) => q.priority === p).length);
  say(`start: ${history.size} history rows, ${boards.size} boards, ${groups.length} groups; ${plan.queue.length} roles without text (group at priority sites ${byClass[0]}, `
    + `other group roles ${byClass[1]}, others ${byClass[2]}); skipped ${JSON.stringify(plan.skipped)}; budget ${budget}${maxMs ? ` or ${maxMs / 60000} min` : ''}, `
    + `host delay ${hostDelay} ms, ${concurrency} hosts at a time`);
  if (flag('dry-run') || !plan.queue.length) { say(`result: dry run, nothing fetched${plan.queue.length ? '' : ' (queue empty)'}`); return; }
  const counts = {};
  let ok = 0, got = 0, fail = 0;
  const bump = (k, f) => { const c = (counts[k] ??= { read: 0, text: 0, fail: 0 }); c[f]++; };
  const fetchOne = async ({ row, board }) => {
    const r = await readText({ url: row.url, title: row.title, company: row.company }, board);
    return { ok: true, text: r.text, src: r.src };
  };
  const onDone = ({ row }, res, i) => {
    const st = state[row.url] ?? { tries: 0 };
    st.tries++; st.t = Date.now();
    if (res.ok) {
      const x = res.text.length >= MIN_TEXT ? excerptOf(res.text) : '';
      st.ok = true; st.x = x; st.n = res.text.length; st.src = res.src; delete st.next; delete st.error; ok++; bump(res.src, 'read');
      if (x) { got++; bump(res.src, 'text'); }
    } else { st.ok = false; if (res.error) st.error = String(res.error).slice(0, 120); st.next = nextRetry(st.tries); fail++; bump('error', 'fail'); say(`FAILED ${row.url}: ${st.error ?? 'error'}`); }
    state[row.url] = st;
    if (i % 50 === 0) {
      saveState();
      const dt = (Date.now() - t0) / 1000;
      say(`progress: ${i}/${Math.min(budget, plan.queue.length)} read, ${got} with text, ${fail} failed, ${dt.toFixed(0)} s, ${(i / dt).toFixed(2)} req/s`);
    }
  };
  const done = await runQueue(plan.queue, fetchOne, { budget, hostDelay, hostDelays: HOST_DELAYS, concurrency, maxMs, hostFailLimit, onDone, onRefused: (host) => refuseHost(host, 60) });
  saveState();
  await policySettled();
  flushPolicy();
  const left = plan.queue.length - done.length;
  say(`result: ${ok} read, ${got} gave text, ${fail} failed in ${((Date.now() - t0) / 1000).toFixed(0)} s; per source ${Object.entries(counts).map(([v, c]) => `${v} ${c.text}/${c.read}${c.fail ? ` (${c.fail} failed)` : ''}`).join(', ')}; `
    + `${left} left for the next run${done.skipped.time ? `; ${done.skipped.time} not started (time limit)` : ''}${done.skipped.host_failing ? `; ${done.skipped.host_failing} left on failing hosts (${done.skipped.hosts.slice(0, 5).join(', ')})` : ''}`);
  for (const line of policySummary()) say(`policy: ${line}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`text-backfill: FAILED ${e.stack ?? e.message}`); process.exit(1); });
}
