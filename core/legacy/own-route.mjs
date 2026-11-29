// Output authority for the new path ("own"): for these boards the live crawl takes the READ from the new path (core/run-board.mjs) and the
// PER-BOARD STEP from core/legacy/board-processor.mjs (verdicts, row updates, admission, lifecycle lines, closes decided by the new
// path's state). What this does NOT move: the cycle-wide writers stay in crawl.mjs for every board (saveHistory, last-new.json, job-meta,
// the lifecycle flush, admission save, the 3-day sweep, description retention). Arming this does not retire the legacy writers; it moves
// the per-board half of the legacy orchestration onto the new path, board by board.
//
// routing.json (routing/v1; older code ignores these keys, so the file stays valid for every deployed version):
//   "own_boards": ["Board A", ...]   the boards the new path owns; "*" = every board pinned `new` in "boards" (also ones pinned later)
//   "own_armed": true                the arm switch (default false: nothing is owned, the crawl is unchanged)
// A board is owned only when ALL hold: the shadow switch is on (JOBCRAWL_SHADOW + JOBCRAWL_ROUTING, shadow-hook.mjs armed()), own_armed is
// true, allow_new is true, no kill switch (file or JOBCRAWL_ROUTE_KILL), and the board is pinned `new` in "boards" (so its close decisions
// come from the new path's state, core/route/authority.mjs). A listed board that is not pinned `new` is refused and counted.
// For an owned board crawl.mjs reads with core/run-board.mjs readBoard (the shared sources, the new path's budget and abort) and applies
// the answer with core/legacy/board-processor.mjs (the same code the own-path shadow proved against the legacy outputs).
// Rollback: "own_armed": false, the kill switch, or remove the keys. Every outcome is one log line per cycle.
import { existsSync } from 'node:fs';
import { loadRouting, killSwitchEnv } from '../route/router.mjs';
import { armed } from '../route/shadow-hook.mjs';

/** -> { boards: Set, refused: [names], why } or null when nothing is owned (the crawl runs as before). Never throws. */
export function ownBoards({ env = process.env, log = console.log } = {}) {
  try {
    if (!armed(env) || !existsSync(env.JOBCRAWL_ROUTING)) return null;
    const r = loadRouting(env.JOBCRAWL_ROUTING);
    if (r.own_armed !== true) return null;
    let list = Array.isArray(r.own_boards) ? r.own_boards.filter((b) => typeof b === 'string' && b) : [];
    if (list.includes('*')) list = [...new Set([...list.filter((b) => b !== '*'), ...Object.entries(r.boards ?? {}).filter(([, v]) => v === 'new').map(([k]) => k)])];
    if (!list.length) return null;
    if (killSwitchEnv(env) || r.kill_switch === true) { log(`[own] kill switch on: ${list.length} listed boards stay legacy`); return null; }
    if (!r.allow_new) { log(`[own] allow_new is false: ${list.length} listed boards stay legacy`); return null; }
    const boards = new Set(), refused = [];
    for (const b of list) (r.boards && Object.hasOwn(r.boards, b) && r.boards[b] === 'new' ? boards : { add: (x) => refused.push(x) }).add(b);
    if (refused.length) log(`[own] ${refused.length} listed boards are not pinned "new" in boards and stay legacy: ${refused.slice(0, 10).join(', ')}`);
    return boards.size ? { boards, refused } : null;
  } catch (e) { log(`[own] off this cycle: ${e?.message ?? e}`); return null; }
}

/** The new path's read for the crawl's pool: the items of core/run-board.mjs readBoard, or its original error rethrown. */
export async function ownRead(entry, { timeoutMs } = {}) {
  const { readBoard } = await import('../run-board.mjs');
  const run = await readBoard(entry, { timeoutMs });
  if (run.ok) return run.items;
  if (run.error?.raw) throw run.error.raw;
  const e = new Error(run.error?.detail ?? 'read failed');
  throw e;
}
