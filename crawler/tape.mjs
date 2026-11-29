// Provider tapes: the saved public answers of ONE real board, so a provider can be tested (and recorded) without a network.
//   makeRecorder(base, opts) -> { fetch, tape() }   wraps a fetch: records every answer (polite: robots is the base guard's job, ~1 request a
//                                                    second per host, hard caps on requests and bytes) and passes it on unchanged
//   makeReplayer(tape, { garbage }) -> fetch         answers from the tape; a request the tape does not hold gets a 404. With garbage: true
//                                                    every answer is a 200 HTML "maintenance" page (the unreadable-board case)
//   trimTape(tape, n)                                keeps a few postings in JSON arrays and XML/RSS lists, so a fixture stays small
// Tape: { schema:'jobcrawl-tape-v1', provider, entry, recorded, requests:[{ method, url, bodyHash?, status, type, body, b64? }] }.
import { createHash } from 'node:crypto';

export const TAPE_SCHEMA = 'jobcrawl-tape-v1';
export const GARBAGE_HTML = '<!doctype html><html><head><title>Service temporarily unavailable</title></head><body><h1>We will be right back</h1><p>Scheduled maintenance.</p></body></html>';

const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The key a request is matched by: method, url, and a hash of a string body (POST providers). */
export function tapeKey(method, url, body) {
  return `${String(method || 'GET').toUpperCase()} ${url}${typeof body === 'string' && body ? ` #${sha(body)}` : ''}`;
}

const inputUrl = (input) => (typeof input === 'string' || input instanceof URL ? String(input) : input?.url ?? String(input));

export class TapeCapError extends Error {}

/** A recording fetch over `base`. caps: maxRequests (40), maxBytes (3 MB of answers), gapMs (1100 between two requests to one host). */
export function makeRecorder(base = globalThis.fetch, { maxRequests = 40, maxBytes = 3e6, gapMs = 1100, now = Date.now, wait = sleep } = {}) {
  const requests = [];
  const nextAt = new Map();
  let bytes = 0;
  async function rec(input, init = {}) {
    const url = inputUrl(input);
    const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (requests.length >= maxRequests) throw new TapeCapError(`recording cap: more than ${maxRequests} requests`);
    let host = ''; try { host = new URL(url).host; } catch { /* base reports it */ }
    const at = nextAt.get(host) ?? 0, t = now();
    nextAt.set(host, Math.max(at, t) + gapMs);
    if (at > t) await wait(at - t);
    const res = await base(input, init);
    const buf = Buffer.from(await res.arrayBuffer());
    bytes += buf.length;
    if (bytes > maxBytes) throw new TapeCapError(`recording cap: more than ${maxBytes} bytes of answers`);
    const type = res.headers.get('content-type') ?? '';
    const text = buf.toString('utf8');
    const binary = text.includes('\uFFFD') || /^\x1f\x8b/.test(buf.toString('latin1'));
    const row = { method, url, ...(body ? { bodyHash: sha(body) } : {}), status: res.status, type, ...(binary ? { b64: buf.toString('base64') } : { body: text }) };
    requests.push(row);
    const headers = new Headers(); if (type) headers.set('content-type', type);
    return new Response(buf, { status: res.status, headers });
  }
  return { fetch: rec, requests: () => requests, bytes: () => bytes };
}

/** Serves a tape. */
export function makeReplayer(tape, { garbage = false } = {}) {
  const byKey = new Map();
  for (const r of tape.requests) { const k = tapeKey(r.method, r.url, null) + (r.bodyHash ? ` #${r.bodyHash}` : ''); if (!byKey.has(k)) byKey.set(k, r); }
  return async function replay(input, init = {}) {
    const url = inputUrl(input);
    const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? init.body : undefined;
    const k = tapeKey(method, url, body);
    const row = byKey.get(k) ?? byKey.get(tapeKey(method, url, null)) ?? null;
    if (garbage) return new Response(GARBAGE_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (!row) return new Response('not in tape', { status: 404, headers: { 'content-type': 'text/plain' } });
    const payload = row.b64 != null ? Buffer.from(row.b64, 'base64') : row.body;
    return new Response(payload, { status: row.status, headers: row.type ? { 'content-type': row.type } : {} });
  };
}

function trimJson(v, n) {
  if (Array.isArray(v)) return (v.length > n ? v.slice(0, n) : v).map((x) => trimJson(x, n));
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = trimJson(x, n); return o; }
  return v;
}

const XML_ITEMS = /<(url|item|entry|job|position|sitemap|vacancy|offer)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
function trimXml(text, n) {
  const seen = new Map();
  return text.replace(XML_ITEMS, (m, tag) => { const c = (seen.get(tag) ?? 0) + 1; seen.set(tag, c); return c <= n ? m : ''; });
}

/** A copy of the tape with arrays in JSON answers and repeated items in XML answers cut to n entries. n = 0 or Infinity: unchanged. */
export function trimTape(tape, n, maxBody = 0) {
  const out = structuredClone(tape);
  for (const r of out.requests) {
    if (r.b64 != null || typeof r.body !== 'string') continue;
    let json = false;
    if (n && (/json/i.test(r.type) || /^\s*[[{]/.test(r.body))) {
      try { r.body = JSON.stringify(trimJson(JSON.parse(r.body), n)); json = true; } catch { /* not JSON after all */ }
    }
    if (!json && n && (/xml|rss|atom/i.test(r.type) || /^\s*<\?xml/.test(r.body))) r.body = trimXml(r.body, n);
    if (!json && maxBody && r.body.length > maxBody) {   // a long HTML or text answer: cut at a tag boundary
      const cut = r.body.lastIndexOf('>', maxBody);
      r.body = r.body.slice(0, cut > maxBody / 2 ? cut + 1 : maxBody);
    }
  }
  return out;
}

/** The trim levels, smallest first: [postings kept per list, body cap in characters (0 = none)]. */
export const TRIM_LEVELS = [[3, 40000], [3, 100000], [3, 250000], [8, 250000], [25, 400000], [0, 0]];

export const tapeBytes = (tape) => JSON.stringify(tape).length;
