// The new path for one board (strangler fig, design §3.3): read the board through the existing source code (crawler/providers.mjs;
// sources are shared by both paths while the orchestration moves), then apply the read to the board's own state and append its deltas.
// One board = one job: its own lease, state and sequence; a failure or timeout affects only this board.
import { providers as defaultProviders, resolve as defaultResolve } from '../crawler/providers.mjs';
import { entryTimeoutMs } from '../crawler/profile.mjs';
import { classifyError } from '../crawler/resilience.mjs';
import { runWithSignal } from './fetch/context.mjs';
import { applyRun, DEFAULT_RULES } from './delta/board-delta.mjs';
import { normalizeJob } from '../crawler/canonical.mjs';
import { commitRun, lease, openBoard } from './state/board-store.mjs';

/** Reads one board. Returns a run: { ok, items, complete, emptyOk, incomplete, error, ms, provider, slug }. Never throws. */
export async function readBoard(entry, { providers = defaultProviders, resolve = defaultResolve, timeoutMs, signal } = {}) {
  const t0 = Date.now();
  const r = resolve(entry);
  if (!r || !providers[r.provider]) return { ok: false, items: [], error: { cls: 'CONFIG', detail: 'no supported source for this entry' }, ms: 0 };
  const ms = timeoutMs ?? entryTimeoutMs(entry);
  // readBoard never swaps the process-wide fetch: the entry point (CLI, MCP) installs the engine fetch (core/fetch/guard.mjs). The board's
  // time budget aborts the requests in flight through the ambient signal and ctx.signal.
  const ac = new AbortController();
  const onOuter = () => ac.abort(signal.reason);   // an outer abort (SIGTERM of a headless run) aborts the requests in flight
  if (signal) { if (signal.aborted) ac.abort(signal.reason); else signal.addEventListener('abort', onOuter, { once: true }); }
  let timer;
  try {
    const jobs = await Promise.race([
      runWithSignal(ac.signal, () => providers[r.provider].fetch(r.slug, entry, { signal: ac.signal })),
      new Promise((_, rej) => { timer = setTimeout(() => { const err = new Error(`Timed out after ${Math.round(ms / 1000)}s (${entry.name})`); rej(err); ac.abort(err); }, ms); }),
    ]);
    const list = Array.isArray(jobs) ? jobs : [];
    const fetchedAt = new Date().toISOString();
    let loggedIdError = false;
    const logger = { error: (o) => { if (!loggedIdError) { loggedIdError = true; console.error(o); } } };
    const items = list.map((job) => { try { return normalizeJob(job, { atsType: r.provider, company: entry.name, boardUrl: entry.careers_url, fetchedAt, logger }); } catch { return job; } });
    if (list.incomplete !== undefined) items.incomplete = list.incomplete;
    if (list.emptyOk !== undefined) items.emptyOk = list.emptyOk;
    return { ok: true, items, complete: !list.incomplete, emptyOk: list.emptyOk === true, incomplete: list.incomplete ?? null,
      ms: Date.now() - t0, provider: r.provider, slug: r.slug };
  } catch (e) {
    const tri = classifyError(e);
    const error = { cls: tri.cls, detail: tri.detail ?? String(e?.message ?? e) };
    Object.defineProperty(error, 'raw', { value: e, enumerable: false });   // the original error, for a caller that classifies it itself (core/legacy/own-route.mjs)
    return { ok: false, items: [], error, ms: Date.now() - t0, provider: r.provider, slug: r.slug };
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onOuter); ac.abort(); }
}

/**
 * Runs one board on the new path into the store at root. `read` may be supplied (replay, tests); otherwise the board is fetched.
 * Returns { board, skipped?, run, events, seqFrom, seqTo, state }.
 */
/** Whether stores keep the full description beside the excerpt (store.keep_description; default off; the env switch serves the files store). */
/** Whether runs store the description excerpt (opt-in: the CLI run/crawl, the store option storeText, the profile key store.excerpt). */
export const storeTextDefault = (env = process.env) => /^(1|true|yes|on)$/i.test(env.JOBCRAWL_STORE_TEXT ?? '');
export const keepDescriptionDefault = (env = process.env) => /^(1|true|yes|on)$/i.test(env.JOBCRAWL_KEEP_DESCRIPTION ?? '');

export async function runBoard(root, entry, { read, rules = DEFAULT_RULES, now = () => new Date(), leaseMs = 15 * 60e3, signal, store, keepDescription = keepDescriptionDefault(), storeText = storeTextDefault(), ...readOpts } = {}) {
  if (store) return runBoardOn(store, entry, { read, rules, now, leaseMs, signal, keepDescription, storeText, ...readOpts });
  const board = entry.name;
  const release = await lease(root, board, leaseMs);
  if (!release) return { board, skipped: 'lease held by another run' };
  try {
    const run = read ?? (await readBoard(entry, { ...readOpts, signal }));
    if (signal?.aborted) return { board, aborted: true };   // interrupted mid-read: nothing is applied, the store stays as it was
    const prev = openBoard(root, board);
    const { state, events } = applyRun(prev, run, { board, now: now(), rules, maxJobs: Number(entry.max_jobs) || null, keepDescription, storeText });
    const { seqFrom, seqTo } = commitRun(root, board, state, events);
    return { board, run, events, seqFrom, seqTo, state };
  } finally { release(); }
}

/**
 * The same job on a store object (core/state/store.mjs: json or sqlite backend). With a store that keeps ids as stored facts
 * (idResolver), the run's ids come from the store and its new ids are committed in the same transaction as the run.
 */
export async function runBoardOn(store, entry, { read, rules = DEFAULT_RULES, now = () => new Date(), leaseMs = 15 * 60e3, signal, keepDescription = store.keepDescription ?? keepDescriptionDefault(), storeText = store.storeText ?? storeTextDefault(), ...readOpts } = {}) {
  const board = entry.name;
  const release = await store.lease(board, leaseMs);
  if (!release) return { board, skipped: 'lease held by another run' };
  try {
    let run = read ?? (await readBoard(entry, { ...readOpts, signal }));
    if (signal?.aborted) return { board, aborted: true };
    // takedown tombstones (jobcrawl purge): a purged posting, or every posting of a purged board, is not admitted again unless the run
    // is started with --allow-readmit (store.allowReadmit), which lifts the tombstones it meets
    let suppressed = 0;
    const tomb = run?.ok !== false && store.purgedSet ? store.purgedSet() : null;
    if (tomb && run.items?.length) {
      const f = store.filterPurged(tomb, board, run.items);
      if (f.suppressed.length) {
        if (store.allowReadmit) store.liftPurged([...new Set(f.suppressed.flatMap((s) => s.hashes))]);
        else { run = store.adjustRun(run, f.items, Number(entry.max_jobs) || null); suppressed = f.suppressed.length; }
      }
    }
    const prev = store.openBoard(board);
    const t = now();
    const ids = store.idResolver?.({ board, now: () => t });
    ids?.prime(run.items);
    const { state, events } = applyRun(prev, run, { board, now: t, rules, maxJobs: Number(entry.max_jobs) || null, keepDescription, storeText, ...(ids ? { idOf: ids.idOf } : {}) });
    const c = store.commitRun(board, state, events, ids ? ids.pending() : undefined);
    return { board, run, events, seqFrom: c.seqFrom, seqTo: c.seqTo, eventFrom: c.eventFrom ?? null, eventTo: c.eventTo ?? null, state, ...(suppressed ? { suppressed } : {}) };
  } finally { release(); }
}
