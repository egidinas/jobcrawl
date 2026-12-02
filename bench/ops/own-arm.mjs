#!/usr/bin/env node
// Arms and guards the output authority "own" (core/legacy/own-route.mjs) from the own-path shadow's evidence. One step per run (a timer
// runs it every few minutes); every decision is one log line; the state lives in --state.
//
//   waiting   the first --need own-shadow reports of cycles that started at or after --after must each be green: owned boards identical
//             >= --min-share (default 0.99) and 0 differing history rows. All green -> ARM: one atomic replace of routing.json that sets
//             "own_boards": ["*"] and "own_armed": true and keeps every other key (the file before it is kept next to the state). Any
//             red among them -> blocked (nothing armed; a flag file says why).
//   armed     every later cycle is checked: its log must carry "[own] boards owned N ... applied by the new path M" with M > 0, no
//             "[own] off" / "processor unavailable", and end with "[cycle] result: OK"; its own-shadow report must be green as above.
//             Red -> DISARM: atomic replace with "own_armed": false (every other key kept), flag file, state 'disarmed'. --watch green cycles
//             after the arm are logged as the watch passing; the guard keeps checking after that.
// Refuses to write when routing.json has the kill switch or allow_new false, or a ROLLED_BACK flag exists (the end-state script's).
// --dry-run: decides and logs, writes nothing.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const a = process.argv.slice(2), opt = (n, d) => (a.includes(`--${n}`) ? a[a.indexOf(`--${n}`) + 1] : d);
if (a.includes('--help')) { console.log('usage: own-arm.mjs --routing <routing.json> --reports <own out/reports> --cycles <cycle log dir> --state <file> --after <ISO> [--shadow-log <file>] [--backoff-log <backoff-changes.jsonl>] [--need 2] [--watch 2] [--min-share 0.99] [--max-diff-share 0.0001] [--dry-run]'); process.exit(0); }
const ROUTING = opt('routing'), REPORTS = opt('reports'), CYCLES = opt('cycles'), STATE = opt('state'), AFTER = opt('after');
const NEED = Number(opt('need', 2)), WATCH = Number(opt('watch', 2)), MIN = Number(opt('min-share', 0.99)), MAXD = Number(opt('max-diff-share', 0.0001)), DRY = a.includes('--dry-run');
if (!ROUTING || !REPORTS || !CYCLES || !STATE || !AFTER) { console.error('own-arm: missing arguments (--help)'); process.exit(2); }
const log = (m) => console.log(`${new Date().toISOString()} [own-arm] ${m}`);
// Back-off awareness (2 Dec): the live crawl's per-board interval back-off (madenetwork.de crawler/backoff.mjs, JOBCRAWL_INTERVAL_HOOK) writes a
// backed-off board's weekly due time into crawl-state.json; the own-path shadow does not run that hook, so the two crawl-state entries differ
// while both writers read the same input and wrote the same rows. Boards with a back-off event (back_off or reset) are compared on what the
// live cycle actually read: such a board with no differing row is not judged (logged). Without --backoff-log nothing changes.
const BACKOFF = (() => {
  const f = opt('backoff-log'); const s = new Set();
  if (!f) return s;
  try { for (const ln of readFileSync(f, 'utf8').split(String.fromCharCode(10))) { if (!ln.trim()) continue; try { const e = JSON.parse(ln); if (e.board) s.add(e.board); } catch {} } } catch {}
  return s;
})();
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
const st = readJson(STATE, { phase: 'waiting', seen: [] });
const save = () => { if (!DRY) { writeFileSync(`${STATE}.tmp`, JSON.stringify(st, null, 1) + '\n'); renameSync(`${STATE}.tmp`, STATE); } };
const flag = (name, text) => { if (!DRY) writeFileSync(join(dirname(ROUTING), name), `${new Date().toISOString()} ${text}\n`); };

/** A report's verdict: { green, why, share, rows }. */
function verdict(r) {
  const owned = r.boards_owned ?? 0, ident = r.boards_identical ?? 0, h = r.files?.['scan-history.tsv'] ?? {};
  const share = owned ? ident / owned : 0, diff = h.differ ?? (h.compared ?? 0) - (h.identical ?? 0);
  // History rows that differ only because the two sides fetched different input (the report class carries "[input: ...]",
  // e.g. a board answered 500 rows to the legacy fetch and 496 to the own fetch moments later) are not a writer fault:
  // they are counted and logged, never a reason to disarm (30 Nov 06:37Z disarm: 4 such rows, history identical in every later cycle).
  const inputDiff = Object.entries(r.classes ?? {}).filter(([k]) => /^history:/.test(k) && /\[input:/.test(k)).reduce((a, [, v]) => a + Number((v && typeof v === 'object' ? v.n : v) || 0), 0);   // report classes are { n, boards, examples }; summary classes are plain counts
  // Boards whose ADMISSION POLICY differs between the two writers (the report's admit-state / probation-state classes) are a policy
  // difference, not a writer fault: since 30 Nov the own path admits list members (owner rule "list membership = in scope") that the
  // legacy title filter still filters. Their history rows and their board count are left out of the verdict and logged
  // (30 Nov 22:53: 151 rows on 32 newly added list boards, all such cases).
  const cnt = (v) => Number((v && typeof v === 'object' ? v.n : v) || 0);
  const policyBoards = new Set(Object.entries(r.classes ?? {}).filter(([k]) => /^(admit-state|probation-state)/.test(k)).flatMap(([, v]) => Object.keys((v && v.boards) || {})));
  const policyDiff = Object.entries(r.classes ?? {}).filter(([k]) => /^history:/.test(k) && !/\[input:/.test(k))
    .reduce((a, [, v]) => a + Object.entries((v && v.boards) || {}).filter(([b]) => policyBoards.has(b)).reduce((x, [, c]) => x + Number(c || 0), 0), 0);
  const writerDiff = Math.max(0, diff - inputDiff - policyDiff);
  // Boards the LIVE fetch failed (a timeout under the board budget) while the replay of the capture answered (report input "legacy failed,
  // replay answered", no row differs): the shadow applies the legacy failure to its writer, so both writers saw the same input and wrote
  // the same rows; only the shadow's own read differs. An input difference, not a writer fault: not judged, logged (1 Dec 09:11Z: 3 such
  // boards out of 375 owned, all TIMEOUT_TLS, history 26,894/26,894 identical, held the arm at 98.93 %).
  const inputBoards = new Set(Object.entries(r.boards ?? {}).filter(([b, v]) => v && v.identical === false && !policyBoards.has(b)
    && /^legacy failed, replay answered/.test(String(v.input ?? '')) && !Number(v.row_diffs || 0)).map(([b]) => b));
  const backoffBoards = new Set(Object.entries(r.boards ?? {}).filter(([b, v]) => v && v.identical === false && !policyBoards.has(b) && !inputBoards.has(b)
    && BACKOFF.has(b) && !Number(v.row_diffs || 0)).map(([b]) => b));
  const judged = Math.max(0, owned - policyBoards.size - inputBoards.size - backoffBoards.size), shareJ = judged ? Math.min(1, ident / judged) : share;
  if (backoffBoards.size) { try { log(`back-off differences on ${backoffBoards.size} board(s) (the live crawl's interval back-off, no row differs): not judged (${[...backoffBoards].slice(0, 5).join(', ')})`); } catch {} }
  if (policyBoards.size) { try { log(`policy differences on ${policyBoards.size} board(s) (admission/probation), ${policyDiff} history row(s): not judged`); } catch {} }
  if (inputBoards.size) { try { log(`input differences on ${inputBoards.size} board(s) (legacy fetch failed, replay answered, no row differs): not judged (${[...inputBoards].slice(0, 5).join(', ')})`); } catch {} }
  const why = [];
  if (!owned) why.push('no owned board read');
  if (shareJ < MIN) why.push(`identical boards ${ident}/${judged} (${(100 * shareJ).toFixed(2)} %) < ${100 * MIN} %${policyBoards.size ? ` (${policyBoards.size} policy-difference boards not judged)` : ''}`);
  // Tolerance (30 Nov, owner direction: the new path is the single source of truth): a handful of field-level writer
  // differences (e.g. one Workday title out of 37,354 rows) is logged and flagged for review, not a reason to hand
  // authority back to legacy. Above --max-diff-share of compared rows (default 0.01 %) the path still disarms.
  const allowed = Math.floor((h.compared ?? 0) * MAXD);
  if (writerDiff > allowed) why.push(`${writerDiff} differing history rows (allowed ${allowed})${inputDiff ? ` (+${inputDiff} from differing input, not counted)` : ''}`);
  else if (writerDiff > 0) { try { log(`tolerated: ${writerDiff} differing history row(s) <= ${allowed} allowed; classes ${JSON.stringify(Object.keys(r.classes ?? {}).filter((k) => /^history:/.test(k)))}`); flag('OWN_DIFF_TOLERATED.flag', `${writerDiff} history row(s) differ (<= ${allowed}); review classes in the report`); } catch {} }
  return { green: !why.length, why: why.join('; '), share: +(100 * share).toFixed(2), rows: `${h.identical ?? 0}/${h.compared ?? 0}`, owned, ident };
}
/** The reports in cycle order: [{ name, cycle, r }]. */
const reports = () => readdirSync(REPORTS).filter((f) => /^\d{8}T\d{6}Z\.json$/.test(f)).sort().map((f) => { const r = readJson(join(REPORTS, f), null); return r ? { name: f, cycle: r.cycle, r } : null; }).filter(Boolean);
/** The cycle log whose crawl wrote the report's snapshot: the newest log that started before the snapshot time. */
function cycleLogOf(cycleIso) {
  const t = Date.parse(cycleIso);
  let best = null, bestT = -Infinity;
  for (const f of readdirSync(CYCLES).filter((x) => /^cycle_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.log$/.test(x))) {
    const first = readFileSync(join(CYCLES, f), 'utf8').split('\n', 1)[0];
    const s = Date.parse(first.slice(0, 25));
    if (Number.isFinite(s) && s <= t && s > bestT) { best = f; bestT = s; }
  }
  return best ? join(CYCLES, best) : null;
}
function routingWrite(mut, why) {
  const r = JSON.parse(readFileSync(ROUTING, 'utf8'));
  if (r.kill_switch === true) throw new Error('routing.json has the kill switch on: not written');
  mut(r);
  if (DRY) { log(`dry run: would write routing.json (${why})`); return; }
  copyFileSync(ROUTING, `${STATE}.routing.before.${st.phase}.json`);
  const tmp = `${ROUTING}.tmp.own.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(r, null, 1) + '\n');
  renameSync(tmp, ROUTING);
  log(`routing.json written (${why}): own_boards ${JSON.stringify(r.own_boards)}, own_armed ${r.own_armed}`);
}

const startOf = (x) => x.r.clock?.start ?? x.cycle;   // the crawl's scan start: the day it stamps on rows
const all = reports().filter((x) => startOf(x) >= AFTER);
if (st.phase === 'waiting') {
  const first = all.slice(0, NEED);
  for (const x of first) if (!st.seen.includes(x.name)) { const v = verdict(x.r); log(`cycle ${x.cycle}: ${v.green ? 'green' : 'RED'} (owned ${v.owned}, identical ${v.ident} = ${v.share} %, history rows ${v.rows})${v.why ? `: ${v.why}` : ''}`); st.seen.push(x.name); }
  if (first.length < NEED) { log(`waiting: ${first.length} of ${NEED} own-shadow reports of cycles after ${AFTER}`); save(); process.exit(0); }
  const red = first.map((x) => [x, verdict(x.r)]).filter(([, v]) => !v.green);
  if (red.length) { st.phase = 'blocked'; st.why = red.map(([x, v]) => `${x.cycle}: ${v.why}`).join(' | '); flag('OWN_ARM_BLOCKED.flag', st.why); log(`BLOCKED, not armed: ${st.why}`); save(); process.exit(0); }
  const r = readJson(ROUTING, {});
  if (r.kill_switch === true || r.allow_new !== true) { log(`waiting: routing.json has the kill switch on or allow_new false; not armed`); save(); process.exit(0); }
  for (const f of ['ROLLED_BACK.flag', 'ENDSTATE_ROLLED_BACK.flag']) if (existsSync(join(dirname(ROUTING), f))) { log(`waiting: ${f} exists; not armed`); save(); process.exit(0); }
  routingWrite((x) => { x.own_boards = ['*']; x.own_armed = true; }, `ARM after ${NEED} green cycles: ${first.map((x) => x.cycle).join(', ')}`);
  if (!DRY) { st.phase = 'armed'; st.armed_at = new Date().toISOString(); st.watched = []; }
  save(); process.exit(0);
}
if (st.phase === 'armed') {
  const SLOG = opt('shadow-log');
  if (SLOG && existsSync(SLOG)) {
    const failed = readFileSync(SLOG, 'utf8').split('\n').filter((l) => l.slice(0, 24) > st.armed_at && /own-shadow: FAILED/.test(l));
    if (failed.length) {
      const why = `the own shadow failed after the arm (${failed.length}x): ${failed[0].slice(0, 200)}`;
      log(`RED: ${why}`); routingWrite((y) => { y.own_armed = false; }, `DISARM: ${why}`); flag('OWN_DISARMED.flag', why);
      st.phase = 'disarmed'; st.why = why; save(); process.exit(0);
    }
  }
  for (const x of all.filter((y) => startOf(y) > st.armed_at && !st.seen.includes(y.name) && !st.watched.includes(y.name))) {
    const logf = cycleLogOf(x.cycle);
    const text = logf && existsSync(logf) ? readFileSync(logf, 'utf8') : '';
    if (!/\[cycle\] result:/.test(text)) { log(`cycle ${x.cycle}: its log (${logf ?? 'none'}) has no result line yet; checked later`); break; }
    // A cycle that STARTED before the arm read routing.json before own_armed was set: it ran legacy by design and is not
    // judged (30 Nov: the 10:41:22 cycle, armed at 10:41:35, had no "[own]" line and disarmed the path). Its start is the
    // log's "[cycle] start" stamp, not the report's scan clock, which begins minutes later.
    const cs = /^(\S+) \[cycle\] start:/m.exec(text), cycleStart = cs ? new Date(cs[1]) : null;
    if (cycleStart && !Number.isNaN(+cycleStart) && cycleStart <= new Date(st.armed_at)) {
      log(`cycle ${x.cycle}: started ${cs[1]}, before the arm at ${st.armed_at}; not judged`); st.seen.push(x.name); continue;
    }
    const v = verdict(x.r), why = v.why ? [v.why] : [];
    const own = /\[own\] boards owned (\d+)[^,]*, applied by the new path (\d+)/.exec(text);
    if (!own || Number(own[2]) === 0) why.push('no "[own] ... applied by the new path M>0" line in the cycle log');
    if (/\[own\] (off this cycle|processor unavailable)/.test(text)) why.push('the cycle log says own was off or the processor unavailable');
    if (!/\[cycle\] result: OK/.test(text)) why.push('the cycle did not end OK');
    st.watched.push(x.name);
    if (why.length) {
      log(`cycle ${x.cycle} (armed): RED: ${why.join('; ')}`);
      routingWrite((y) => { y.own_armed = false; }, `DISARM: ${why.join('; ')}`);
      flag('OWN_DISARMED.flag', `${x.cycle}: ${why.join('; ')}`);
      st.phase = 'disarmed'; st.why = why.join('; '); save(); process.exit(0);
    }
    log(`cycle ${x.cycle} (armed): green (owned ${v.owned}, identical ${v.share} %, history rows ${v.rows}, own applied ${own[2]} of ${own[1]})${st.watched.length === WATCH ? `; WATCH PASSED (${WATCH} green cycles after the arm)` : ''}`);
  }
  save(); process.exit(0);
}
log(`phase ${st.phase}${st.why ? ` (${st.why})` : ''}: nothing to do`);
