// Parity of the new path against the legacy path, per board (design §5.3, strangler fig). Feeds the cut-over decision and the ledger.
//
// The legacy side is what the live crawl believes the board lists: the rows of <legacy data>/scan-history.tsv whose company is the
// board (or "... (via <board>)") and whose status is not "gone" (open, extra, filtered and dup all mean "the board listed it in the
// last 3 days"; the new path has no filters yet, so the comparison is on what is listed, not on what the board page shows).
// The new side is the board's open postings in the new store. Rows are matched by posting id (core/id.mjs), so a URL that differs only
// in tracking parameters still matches.
//
// compareBoard(legacyRows, newOpen) -> { legacy, new, both, only_legacy, only_new, title_diff, location_diff, overlap, verdict, samples }
//   verdict: pass  (same ids, no field differences)
//            near  (id overlap >= 0.99 and field differences <= 1 %)
//            fail  (anything else)
//            empty (neither side lists anything)
// A board's parity passes the cut-over gate after `PASSES_NEEDED` consecutive passing reports (ledger.mjs).
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { postingId } from '../id.mjs';

export const PARITY_SCHEMA = 'parity/v1';

/**
 * Streams scan-history.tsv once and returns Map(board -> rows) for the boards asked for. Read-only. Rows 'gone' are never returned;
 * rows 'unknown' (lifecycle: nothing listed them for the unknown window) only with includeUnknown (the baseline keeps them as unknown;
 * parity leaves them out, since no board lists them). A missing history file throws unless allowMissing.
 */
export async function legacyRowsByBoard(historyFile, boards, { includeUnknown = false, allowMissing = false } = {}) {
  const want = new Set(boards);
  const out = new Map([...want].map((b) => [b, []]));
  if (!existsSync(historyFile)) { if (allowMissing) return out; throw new Error(`legacy history not found: ${historyFile}`); }
  const rl = createInterface({ input: createReadStream(historyFile, { encoding: 'utf8' }), crlfDelay: Infinity });
  let head = null;
  for await (const line of rl) {
    if (!line) continue;
    const cols = line.split('\t');
    if (!head) { head = cols; continue; }
    const row = Object.fromEntries(head.map((h, i) => [h, cols[i] ?? '']));
    if (row.status === 'gone' || (row.status === 'unknown' && !includeUnknown)) continue;
    let board = row.company;
    const via = /\(via ([^)]+)\)\s*$/.exec(board);
    if (!want.has(board) && via && want.has(via[1])) board = via[1];
    if (want.has(board)) out.get(board).push(row);
  }
  return out;
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export function compareBoard(legacyRows, newOpen, { sameFetch = false, ownBoard = null, urlBoard = null, complete = true, newAt = null, firstSeen = null } = {}) {
  // Fair-comparison exclusions (parity analysis of the 19 failures, 2026-11-28), counted separately and never a failure:
  //   shared        a posting only the new side lists that the legacy crawl attributes to ANOTHER board (the same tenant tracked under
  //                 two names, or an aggregator's copy of an employer's posting: the lifecycle state keeps one board per url)
  //   added_since   a posting only the legacy side lists that the legacy crawl first saw AFTER the new answer was taken
  //   incomplete    postings only the legacy side lists when the new answer was incomplete (a page budget ran out)
  // what the board lists now, by the legacy history: rows seen on the board's last read day (older filtered/extra rows are kept by the
  // legacy history after the board stopped listing them; the same rule as the baseline import). Rows that come from ONE legacy fetch
  // (legacyFetchesFromLifecycle) are taken as they are (sameFetch).
  const lastDay = legacyRows.reduce((m, r) => (String(r.last_seen ?? '') > m ? String(r.last_seen) : m), '');
  const L = new Map(legacyRows.filter((r) => sameFetch || !r.last_seen || String(r.last_seen) === lastDay).map((r) => [postingId(r.url), r]));
  const N = new Map(newOpen.map((r) => [r.id ?? postingId(r.url), r]));
  let both = 0, title = 0, loc = 0;
  const samples = { only_legacy: [], only_new: [], field: [] };
  for (const [id, l] of L) {
    const n = N.get(id);
    if (!n) { if (samples.only_legacy.length < 5) samples.only_legacy.push(l.url); continue; }
    both++;
    const td = norm(l.title) !== norm(n.title), ld = norm(l.location) !== norm(n.location) && norm(l.location) !== 'unspecified';
    if (td) title++;
    if (ld) loc++;
    if ((td || ld) && samples.field.length < 5) samples.field.push({ url: l.url, legacy: { title: l.title, location: l.location }, new: { title: n.title, location: n.location } });
  }
  let shared = 0, addedSince = 0, incompleteMissing = 0, onlyN = 0, onlyL = 0;
  for (const [id, n] of N) {
    if (L.has(id)) continue;
    const owner = urlBoard?.get(n.url);
    if (owner && ownBoard && owner !== ownBoard) { shared++; continue; }
    onlyN++;
    if (samples.only_new.length < 5) samples.only_new.push(n.url);
  }
  for (const [id, l] of L) {
    if (N.has(id)) continue;
    const fs = firstSeen?.get(l.url);
    if (fs && newAt && fs > newAt) { addedSince++; continue; }
    if (!complete) { incompleteMissing++; continue; }
    onlyL++;
  }
  const union = L.size + N.size - both;
  const overlap = union ? both / union : 1;
  const fieldRate = both ? (title + loc) / both : 0;
  // With one legacy fetch (sameFetch) the verdict is about the SET of postings: the legacy history keeps the title and location of a
  // posting's FIRST sighting and never updates them, so field differences there are not disagreement; they are still counted.
  const verdict = !union ? 'empty'
    : sameFetch ? (onlyL === 0 && onlyN === 0 ? (addedSince ? 'skew' : incompleteMissing ? 'incomplete' : 'pass') : overlap >= 0.99 ? 'near' : 'fail')
    : (onlyL === 0 && onlyN === 0 && title === 0 && loc === 0) ? 'pass' : (overlap >= 0.99 && fieldRate <= 0.01) ? 'near' : 'fail';
  return { legacy: L.size, new: N.size, both, only_legacy: onlyL, shared, added_since: addedSince, incomplete_missing: incompleteMissing, only_new: onlyN, title_diff: title, location_diff: loc, overlap: +overlap.toFixed(4), verdict, samples };
}

/** Per-provider aggregate of board reports: { provider: { boards, pass, near, fail, empty, legacy, new, both } }. */
export function byProvider(reports) {
  const agg = {};
  for (const r of reports) {
    const a = (agg[r.provider ?? '?'] ??= { boards: 0, pass: 0, near: 0, fail: 0, skew: 0, incomplete: 0, 'no-legacy': 0, empty: 0, error: 0, legacy: 0, new: 0, both: 0 });
    a.boards++;
    if (r.error) { a.error++; continue; }
    a[r.verdict]++;
    a.legacy += r.legacy; a.new += r.new; a.both += r.both;
  }
  return agg;
}

/**
 * Self-consistency of the delta module against two full reads: the added ids must be B \ A and, with a departure rule that fires on
 * the first complete miss, the departed ids must be A \ B. Returns { ok, added_expected, added_got, departed_expected, departed_got }.
 */
export function deltaMatchesDiff(readA, readB, events) {
  const ids = (items) => new Set(items.map((i) => postingId(i.url)));
  const A = ids(readA), B = ids(readB);
  const addedExp = [...B].filter((x) => !A.has(x)).sort(), depExp = [...A].filter((x) => !B.has(x)).sort();
  const addedGot = events.filter((e) => e.op === 'added').map((e) => e.id).sort();
  const depGot = events.filter((e) => e.op === 'departed').map((e) => e.id).sort();
  const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  return { ok: same(addedExp, addedGot) && same(depExp, depGot), added_expected: addedExp.length, added_got: addedGot.length, departed_expected: depExp.length, departed_got: depGot.length };
}

/**
 * The legacy crawl's LATEST answer per board, from its lifecycle state (<data>/lifecycle/state.json: url -> [board that last listed it,
 * day, misses, time of that fetch in ms]). The first parity method attributed history rows to boards by the history's company column,
 * which for many sources (teamtailor, workday, ...) is the provider's company name, not the board name, and it had only day-level dates,
 * so time skew looked like disagreement. Returns Map(board -> { at: ms of the fetch, urls: [url] }) for the boards asked for.
 */
export function legacyFetchesFromLifecycle(stateFile, boards) {
  const want = new Set(boards);
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  const by = new Map();
  for (const [url, v] of Object.entries(st.urls ?? {})) {
    const board = v?.[0], ms = Number(v?.[3]) || 0;
    if (!want.has(board)) continue;
    const b = by.get(board) ?? by.set(board, { at: 0, all: [] }).get(board);
    b.all.push([url, ms]);
    if (ms > b.at) b.at = ms;
  }
  const out = new Map();
  for (const [board, b] of by) out.set(board, { at: b.at, urls: b.all.filter(([, ms]) => ms === b.at).map(([u]) => u) });
  return out;
}

/** Map(url -> history row) for the given urls (title/location for the field comparison). Streams the history once; read-only. */
export async function historyRowsForUrls(historyFile, urls) {
  const want = new Set(urls), out = new Map();
  if (!want.size || !existsSync(historyFile)) return out;
  const rl = createInterface({ input: createReadStream(historyFile, { encoding: 'utf8' }), crlfDelay: Infinity });
  let head = null;
  for await (const line of rl) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (!head) { head = line.split('\t'); continue; }
    if (!want.has(line.slice(0, tab))) continue;
    const cols = line.split('\t');
    out.set(cols[0], Object.fromEntries(head.map((h, i) => [h, cols[i] ?? ''])));
  }
  return out;
}

/** url -> board and board -> latest fetch, from one read of the lifecycle state. */
export function lifecycleIndex(stateFile) {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  const urlBoard = new Map(), byBoard = new Map();
  for (const [url, v] of Object.entries(st.urls ?? {})) {
    const board = v?.[0], ms = Number(v?.[3]) || 0;
    urlBoard.set(url, board);
    const b = byBoard.get(board) ?? byBoard.set(board, { at: 0, all: [] }).get(board);
    b.all.push([url, ms]);
    if (ms > b.at) b.at = ms;
  }
  const fetches = new Map([...byBoard].map(([board, b]) => [board, { at: b.at, urls: b.all.filter(([, ms]) => ms === b.at).map(([u]) => u) }]));
  return { urlBoard, fetches };
}

/** url -> time (ms) the legacy crawl FIRST saw it (lifecycle events `seen` with first: true), for the urls asked for. Read-only. */
export function lifecycleFirstSeen(eventsDir, urls, { days = 4 } = {}) {
  const want = new Set(urls), out = new Map();
  if (!want.size || !existsSync(eventsDir)) return out;
  const dayDirs = readdirSync(eventsDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-days);
  for (const d of dayDirs) {
    for (const f of readdirSync(join(eventsDir, d)).filter((x) => x.endsWith('.jsonl'))) {
      for (const line of readFileSync(join(eventsDir, d, f), 'utf8').split('\n')) {
        if (!line.includes('"first":true')) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.kind === 'seen' && e.first && want.has(e.url) && !out.has(e.url)) out.set(e.url, Date.parse(e.ts));
      }
    }
  }
  return out;
}
