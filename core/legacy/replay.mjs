// Replay of a cycle's raw capture (crawler/rawcapture.mjs) as a fetch: the own-path shadow reads its boards from the answers the cycle
// already received, so it costs no employer request. Fails closed: a request the capture does not hold throws (code REPLAY_MISS) and
// never reaches the network. Keyed like the capture: method, url and the text request body (cut at 16 KB as the capture cuts it).
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const reqBody = (init) => {
  const b = init?.body;
  if (b == null) return '';
  const s = typeof b === 'string' ? b : b instanceof URLSearchParams ? b.toString() : undefined;
  return s === undefined ? '[non-text body]' : s.length > 16384 ? s.slice(0, 16384) + '[...]' : s;
};
const keyOf = (method, url, body) => `${String(method || 'GET').toUpperCase()} ${url}\n${body ?? ''}`;
// Request-body parts a source makes up per request (no server state behind them), so the replayed request cannot repeat them: DWR's
// scriptSessionId (SuccessFactors classic) is a fresh random id per call. A request whose exact key the capture lacks is matched on the
// body with these parts blanked (a second index), in capture order.
const VOLATILE = [/(^|\n)scriptSessionId=[^\n]*/g];
export const looseBody = (b) => VOLATILE.reduce((t, re) => t.replace(re, '$1scriptSessionId='), String(b ?? ''));

export class ReplayMiss extends Error {
  constructor(key) { super(`replay miss: ${key.split('\n')[0]} (not in the cycle's raw capture; no network request made)`); this.code = 'REPLAY_MISS'; }
}

/**
 * rows: raw index rows ({ t, url, method, status, ct, sha256, req? }) in capture order; objectsDir: <raw>/objects.
 * -> { fetch, stats: { hits, misses, missed: [url...] } }. Each key's rows are served in capture order; after the last, the last repeats.
 */
// A key the capture lacks is answered with a synthetic 404 by default (missAs: 404): the capture keeps only OK answers, so a request the
// cycle made and got an error for (a provider trying a second URL after a 404) is absent; a 404 lets the source take the same fallback.
// Still no network. missAs: 'throw' fails the read instead. Both are counted (misses; synthetic).
export function makeReplayFetch(rows, objectsDir, { from = null, to = null, missAs = 404 } = {}) {
  const byKey = new Map(), byLoose = new Map();
  for (const r of rows) {
    if (!r?.url || !(r.sha256 || r.nobody)) continue;   // a line without a body (rawcapture: an error, a redirect, a failure) is replayed too
    if (r.nobody && r.status === 304) continue;   // the bare 304 under the conditional cache: its next line is the cached answer served for it
    if (from && r.t < from) continue;
    if (to && r.t > to) continue;
    const k = keyOf(r.method, r.url, r.req ?? '');
    const e = byKey.get(k) ?? byKey.set(k, { rows: [], next: 0 }).get(k);
    e.rows.push(r);
    if (r.req) { const lk = keyOf(r.method, r.url, looseBody(r.req)); (byLoose.get(lk) ?? byLoose.set(lk, { rows: [], next: 0 }).get(lk)).rows.push(r); }
  }
  const stats = { keys: byKey.size, hits: 0, misses: 0, missed: [], noObject: 0, synthetic: 0, bodiless: 0, failures: 0 };
  const body = (sha) => {
    const f = join(objectsDir, sha.slice(0, 2), `${sha}.gz`);
    if (!existsSync(f)) return null;
    return gunzipSync(readFileSync(f));
  };
  async function replayFetch(input, init) {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    const method = init?.method || input?.method || 'GET';
    const k = keyOf(method, url, reqBody(init));
    let e = byKey.get(k);
    if (!e && init?.body != null) { e = byLoose.get(keyOf(method, url, looseBody(reqBody(init)))); if (e) stats.loose = (stats.loose ?? 0) + 1; }
    if (!e) {
      stats.misses++; if (stats.missed.length < 50) stats.missed.push(`${String(method).toUpperCase()} ${url}`);
      if (missAs === 'throw') throw new ReplayMiss(k);
      stats.synthetic++;
      return new Response('replay: not in the capture', { status: missAs, headers: { 'content-type': 'text/plain', 'x-replay': 'miss' } });
    }
    const r = e.rows[Math.min(e.next, e.rows.length - 1)];
    e.next++;
    if (!r.sha256) {
      // the cycle got this answer without a stored body: an error status, a redirect the source follows itself, a binary body (not
      // replayable: counted as a miss), or no answer at all (a network error, thrown again like the live fetch threw)
      if (r.status === 0) { stats.failures++; const err = new TypeError('fetch failed (replayed failure)'); err.cause = { code: r.error ?? 'error' }; throw err; }
      if (r.status >= 200 && r.status < 300) { stats.noObject++; stats.misses++; throw new ReplayMiss(k); }
      stats.bodiless++;
      // a redirect: the live crawl's policy guard follows redirects hop by hop (each hop is its own captured request), so a caller that
      // asked fetch to follow gets the next hop here too, as fetch would (303, and 301/302 after a POST, continue as GET)
      if (r.status >= 300 && r.status < 400 && r.location && (init?.redirect ?? 'follow') === 'follow' && (init?.__hops ?? 0) < 20) {
        stats.followed = (stats.followed ?? 0) + 1;
        const toGet = r.status === 303 || ([301, 302].includes(r.status) && String(method).toUpperCase() === 'POST');
        const next = { ...(init ?? {}), __hops: (init?.__hops ?? 0) + 1, ...(toGet ? { method: 'GET', body: undefined } : {}) };
        return replayFetch(new URL(r.location, url).href, next);
      }
      const h ={ ...(r.ct ? { 'content-type': r.ct } : {}), ...(r.location ? { location: r.location } : {}) };
      return new Response(null, { status: r.status, headers: h });
    }
    const b = body(r.sha256);
    if (!b) { stats.noObject++; stats.misses++; throw new ReplayMiss(k); }
    stats.hits++;
    const signal = init?.signal;
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    return new Response(b, { status: r.status || 200, headers: r.ct ? { 'content-type': r.ct } : {} });
  }
  return { fetch: replayFetch, stats, keys: byKey };
}

/** Reads a raw index slice (JSONL) into rows; bad lines are counted, not fatal. */
export function readIndexRows(file) {
  const rows = []; let bad = 0;
  if (!existsSync(file)) return { rows, bad };
  for (const l of readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch { bad++; } }
  return { rows, bad };
}
