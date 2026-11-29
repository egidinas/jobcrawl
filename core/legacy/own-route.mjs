// Output authority for the new path ("own"): for these boards the live crawl takes the READ from the new path (core/run-board.mjs) and the
// PER-BOARD STEP from core/legacy/board-processor.mjs (verdicts, row updates, admission, lifecycle lines, closes decided by the new
// path's state). What this does NOT move: the cycle-wide writers stay in crawl.mjs for every board (saveHistory, last-new.json, job-meta,
// the lifecycle flush, admission save, the 3-day sweep, description retention). Arming this does not retire the legacy writers; it moves
// the per-board half of the legacy orchestration onto the new path, board by board.
//
// routing.json (routing/v1; older code ignores these keys, so the file stays valid for every deployed version):
//   "own_boards": ["Board A", ...]   the boards the new path owns; "*" = every board routed `new` (also ones routed later)
//   "own_armed": true                the arm switch (default false: nothing is owned, the crawl is unchanged)
// A board is owned only when ALL hold: the shadow switch is on (JOBCRAWL_SHADOW + JOBCRAWL_ROUTING, shadow-hook.mjs armed()), own_armed is
// true, allow_new is true, no kill switch (file or JOBCRAWL_ROUTE_KILL), and the board's route is `new` as core/route/authority.mjs takes it
// (pinned `new` in "boards", or a provider/default `new` with "wide_new" not off), so its closes come from the new path's state when the
// authority path holds one (else the legacy rule, as for any board). A listed board whose route is not `new` is refused and counted.
// For an owned board crawl.mjs reads with core/run-board.mjs readBoard (the shared sources, the new path's budget and abort) and applies
// the answer with core/legacy/board-processor.mjs (the same code the own-path shadow proved against the legacy outputs).
// Rollback: "own_armed": false, the kill switch, or remove the keys. Every outcome is one log line per cycle.
import { existsSync } from 'node:fs';
import { loadRouting, killSwitchEnv, routeFor } from '../route/router.mjs';
import { resolve as resolveEntry } from '../../crawler/providers.mjs';
import { armed } from '../route/shadow-hook.mjs';

/** The provider a board's route is read with: the entry's own, else the one its URL resolves to (as the crawl's triage rows record it). */
const providerOf = (entry) => { if (entry?.provider) return entry.provider; try { return resolveEntry(entry)?.provider ?? null; } catch { return null; } };

/**
 * -> { has(entry), owned: Set (names seen owned so far), refused: Set, wildcard, listed } or null when nothing is owned (the crawl runs as
 * before). A board is owned when it is listed (or "*" is listed) AND its route is `new` as the authority path takes it: pinned `new`
 * in "boards", or a provider/default `new` with "wide_new" not off. Never throws.
 */
export function ownBoards({ env = process.env, log = console.log } = {}) {
  try {
    if (!armed(env) || !existsSync(env.JOBCRAWL_ROUTING)) return null;
    const r = loadRouting(env.JOBCRAWL_ROUTING);
    if (r.own_armed !== true) return null;
    const list = Array.isArray(r.own_boards) ? r.own_boards.filter((b) => typeof b === 'string' && b) : [];
    if (!list.length) return null;
    if (killSwitchEnv(env) || r.kill_switch === true) { log(`[own] kill switch on: ${list.length} listed entries stay legacy`); return null; }
    if (!r.allow_new) { log(`[own] allow_new is false: ${list.length} listed entries stay legacy`); return null; }
    const wildcard = list.includes('*'), named = new Set(list.filter((b) => b !== '*'));
    const wideOn = Boolean(r.wide_new && r.wide_new !== 'off');
    const owned = new Set(), refused = new Set(), memo = new Map();
    const has = (entry) => {
      const name = entry?.name;
      if (!name || !(wildcard || named.has(name))) return false;
      const provider = providerOf(entry);
      const key = `${name}\n${provider}`;
      if (memo.has(key)) return memo.get(key);
      const pinned = Boolean(r.boards && Object.hasOwn(r.boards, name) && r.boards[name] === 'new');
      const ok = routeFor(r, { board: name, provider }, env).route === 'new' && (pinned || wideOn);
      memo.set(key, ok);
      (ok ? owned : refused).add(name);
      return ok;
    };
    return { has, owned, refused, wildcard, listed: named.size };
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
