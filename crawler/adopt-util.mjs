// Small shared helpers of the "adopt" provider batches (crawler/providers-adopt-*.mjs). Plain functions, no state.
// Everything here is linear in the input: no regex with nested quantifiers over untrusted markup, no repeated rescans.
import { UA } from './useragent.mjs';

export const TIMEOUT = 25000;

/** GET -> { text, url (final), status }. Throws on a non-2xx answer; redirects are followed unless redirect:'manual'. */
export async function get(url, { accept = '*/*', redirect = 'follow', headers = {} } = {}) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept, ...headers }, redirect, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok && !(redirect === 'manual' && res.status >= 300 && res.status < 400)) throw new Error(`HTTP ${res.status} ${url}`);
  return { text: await res.text(), url: res.url || url, status: res.status, headers: res.headers };
}
export const getText = async (url, accept) => (await get(url, { accept })).text;
export async function getJson(url, tag) {
  const { text } = await get(url, { accept: 'application/json' });
  try { return JSON.parse(text); } catch { throw new Error(`${tag}: ${url} did not answer JSON`); }
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', euro: '€' };
/** HTML/XML entities to text (numeric and the few named ones the boards use). */
export const decodeEntities = (s = '') => String(s).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (m, d, h, n) => {
  if (n) return ENT[n.toLowerCase()] ?? m;
  const c = d ? Number(d) : parseInt(h, 16);
  return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
});

/** Markup to plain text in ONE pass (indexOf scan): a '<' without a closing '>' is kept as text, never rescanned. */
export function stripTags(html = '') {
  const s = String(html);
  let out = '', i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    const gt = s.indexOf('>', lt + 1);
    if (gt < 0) { out += s.slice(lt); break; }
    out += ' ';
    i = gt + 1;
  }
  return decodeEntities(out).replace(/\s+/g, ' ').trim();
}

/** Text (or already-decoded CDATA) of a plain text node: trims and collapses space. */
export const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Value -> 'YYYY-MM-DD' (from an ISO date, a Date-parsable string or epoch ms), or ''. */
export function isoDay(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/** "Aug 04, 2026" -> '2026-08-04', else ''. */
export function monDayYear(v) {
  const m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(String(v ?? '').trim());
  const mon = m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]) + 1 : 0;
  return mon ? `${m[3]}-${String(mon).padStart(2, '0')}-${m[2].padStart(2, '0')}` : '';
}

/** A DNS label that is safe to put into a URL host: 1 to 63 of [a-z0-9-], no leading or trailing dash. */
export const isLabel = (s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(String(s ?? ''));

/** The hostname of a URL string (lower case), or ''. */
export function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } }

/**
 * Walk numbered pages. `load(n)` returns { rows, total } (total may be null). The walk ends when `total` rows were collected, or on an EMPTY
 * page; a page that adds nothing new while fewer than `total` rows are in hand THROWS (it is a repeat, not the end), and so does an empty
 * page before `total`. Rows are keyed by `key(row)`; the first copy wins. `maxPages` bounds a runaway board and throws when hit.
 */
export async function walkPages(tag, load, { key = (r) => r.id, first = 1, maxPages = 60 } = {}) {
  const seen = new Map();
  let total = null;
  for (let n = first, pages = 0; ; n++, pages++) {
    if (pages >= maxPages) throw new Error(`${tag}: more than ${maxPages} pages (${seen.size} of ${total ?? '?'} rows read)`);
    const { rows, total: t } = await load(n);
    if (t != null) {
      if (!Number.isInteger(t) || t < 0) throw new Error(`${tag}: page ${n} reports an invalid total (${t})`);
      total = t;
    }
    let fresh = 0;
    for (const r of rows) { const k = key(r); if (!seen.has(k)) { seen.set(k, r); fresh++; } }
    // a total that the rows already read exceed is a contradiction (a shrinking or zero total beside a non-empty page), never "done"
    if (total != null && seen.size > total) throw new Error(`${tag}: page ${n} has ${seen.size} rows but the total is ${total}`);
    if (total != null && seen.size === total) return [...seen.values()];
    if (!rows.length) {
      if (total != null) throw new Error(`${tag}: page ${n} is empty after ${seen.size} of ${total} rows`);
      return [...seen.values()];
    }
    if (!fresh) {
      if (total == null) return [...seen.values()];
      throw new Error(`${tag}: page ${n} repeats rows already read (${seen.size} of ${total})`);
    }
  }
}
