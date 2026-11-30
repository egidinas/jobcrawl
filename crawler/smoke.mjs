// Nightly provider smoke (R2): reads ONE public board per provider from a curated list of known-good boards, politely (robots.txt strict,
// the crawler's User-Agent, one request a second across the whole run, no credentials), and keeps a status per provider with history:
//   healthy   reads postings; promoted back after 3 passes in a row
//   flaky     failed once or twice since it was healthy, or is recovering from degraded
//   degraded  3 failures in a row (demoted); one pass makes it flaky, 3 in a row healthy again
// A pass is a clean read with at least one posting. State: <out>/status.json (providers[id] = { status, passStreak, failStreak, since,
// last, history[<=30] }) and <out>/runs/<stamp>.json (this run's rows). A provider with no board in the list is "no-board", never healthy.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readBoard } from '../core/run-board.mjs';
import { providers as registry } from './providers.mjs';

export const STATUS_SCHEMA = 'jobcrawl-provider-status-v1';
export const BOARDS_SCHEMA = 'jobcrawl-smoke-boards-v1';
export const HISTORY_MAX = 30;
export const DEMOTE_AFTER = 3;    // failures in a row -> degraded
export const PROMOTE_AFTER = 3;   // passes in a row -> healthy

/** The state machine: previous { status, passStreak, failStreak } and one result -> the next. */
export function nextState(prev = {}, pass, t = new Date().toISOString()) {
  let { status = 'new', passStreak = 0, failStreak = 0, since = t } = prev;
  const was = status;
  if (pass) {
    passStreak++; failStreak = 0;
    if (status === 'new' || passStreak >= PROMOTE_AFTER) status = 'healthy';
    else if (status === 'degraded') status = 'flaky';
  } else {
    failStreak++; passStreak = 0;
    if (failStreak >= DEMOTE_AFTER) status = 'degraded';
    else if (status === 'healthy' || status === 'new' || status === 'no-board') status = 'flaky';
  }
  return { status, passStreak, failStreak, since: status === was ? since : t };
}

export function loadBoards(file) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  if (d.schema !== BOARDS_SCHEMA) throw new Error(`${file}: schema is not ${BOARDS_SCHEMA}`);
  return d.boards;
}

export function loadStatus(file) {
  if (!existsSync(file)) return { schema: STATUS_SCHEMA, updated: null, providers: {} };
  const d = JSON.parse(readFileSync(file, 'utf8'));
  if (d.schema !== STATUS_SCHEMA) throw new Error(`${file}: schema is not ${STATUS_SCHEMA}`);
  return d;
}

/** One provider: its board, then its fallback board only when the first one fails. Returns the row of this run. */
export async function smokeProvider(id, spec, { read = readBoard, timeoutMs = 90000, log = () => {} } = {}) {
  const boards = [spec.board, ...(spec.fallback ? [spec.fallback] : [])].filter(Boolean);
  let row = null;
  for (const [i, entry] of boards.entries()) {
    const t0 = Date.now();
    const run = await read({ ...entry, provider: id, enabled: true }, { timeoutMs });
    const items = run.items?.length ?? 0;
    const pass = run.ok === true && items > 0;
    row = { board: entry.name, fallback: i > 0, ok: pass, items, ms: Date.now() - t0,
      ...(pass ? {} : { cls: run.ok ? 'EMPTY' : (run.error?.cls ?? 'OTHER'), detail: run.ok ? 'read ok, no postings' : String(run.error?.detail ?? '').slice(0, 200) }) };
    log(`${id}: ${entry.name}${i ? ' (fallback)' : ''}: ${pass ? `ok ${items} postings` : `FAIL ${row.cls} ${row.detail}`} ${row.ms} ms`);
    if (pass) break;
  }
  return row;
}

/**
 * Runs the smoke. boards: { id: { board, fallback? } | { exempt } }. only: provider ids (default: every registry provider).
 * Writes status.json and runs/<stamp>.json under out. Returns { rows, status }.
 */
export async function runSmoke({ boards, out, only = null, read = readBoard, now = () => new Date(), log = (s) => console.log(s), timeoutMs, ids = Object.keys(registry) } = {}) {
  mkdirSync(join(out, 'runs'), { recursive: true });
  const statusFile = join(out, 'status.json');
  const status = loadStatus(statusFile);
  const list = (only ?? ids).filter((id) => ids.includes(id));
  const started = now().toISOString();
  log(`smoke: ${list.length} providers, ${Object.values(boards).filter((b) => b.board).length} with a board, out ${out}`);
  const rows = {};
  let n = 0;
  for (const id of list) {
    n++;
    const spec = boards[id];
    const t = now().toISOString();
    if (!spec?.board) {
      const reason = spec?.exempt ?? 'no board in the smoke list';
      rows[id] = { skipped: true, reason };
      status.providers[id] = { ...(status.providers[id] ?? {}), status: 'no-board', reason };   // a board removed from the list stops counting
      continue;
    }
    let row;
    try { row = await smokeProvider(id, spec, { read, timeoutMs, log }); }
    catch (e) { row = { board: spec.board.name, ok: false, items: 0, ms: 0, cls: 'OTHER', detail: String(e?.message ?? e).slice(0, 200) }; log(`${id}: smoke crashed: ${row.detail}`); }
    rows[id] = row;
    const prev = status.providers[id] ?? {};
    const st = nextState(prev.status === 'no-board' ? {} : prev, row.ok, t);
    const history = [...(prev.history ?? []), { t, ok: row.ok, items: row.items, ...(row.ok ? {} : { cls: row.cls }) }].slice(-HISTORY_MAX);
    status.providers[id] = { ...st, last: { t, ...row }, history };
    log(`[${n}/${list.length}] ${id}: ${st.status}`);
  }
  status.updated = now().toISOString();
  const tmp = `${statusFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(status, null, 1) + '\n'); renameSync(tmp, statusFile);
  const stamp = started.replace(/[:.]/g, '-');
  // never overwrite an earlier run file: two runs that start in the same millisecond get -2, -3, ... (flag 'wx' fails if the name exists)
  const runBody = JSON.stringify({ started, finished: status.updated, rows }, null, 1) + '\n';
  for (let k = 1; ; k++) {
    try { writeFileSync(join(out, 'runs', `${stamp}${k > 1 ? `-${k}` : ''}.json`), runBody, { flag: 'wx' }); break; }
    catch (e) { if (e?.code !== 'EEXIST') throw e; }
  }
  const count = (s) => Object.values(status.providers).filter((p) => p.status === s).length;
  const failed = Object.entries(rows).filter(([, r]) => r.ok === false).map(([id]) => id);
  log(`smoke: done, healthy ${count('healthy')}, flaky ${count('flaky')}, degraded ${count('degraded')}, no-board ${count('no-board')}; failed this run: ${failed.join(' ') || '-'}`);
  return { rows, status, failed };
}
