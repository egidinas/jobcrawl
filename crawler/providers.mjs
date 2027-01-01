// ATS providers for the portal scanner. Each fetches a company's public job feed
// and returns [{ title, url, location, department, postedAt }]. No auth, no scraping of
// logged-in pages; only the public JSON/XML/RSS feeds the ATS vendors expose.

import { VENDOR_SHELL_LABELS } from './career-words.mjs';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { extraProviders } from './providers-extra.mjs';
import { researchProviders } from './providers-research.mjs';
import { genericProviders } from './providers-generic.mjs';
import { fwNordicAProviders } from './providers-fw-nordic-a.mjs';
import { fwNordicBProviders } from './providers-fw-nordic-b.mjs';
import { fwNordicCProviders } from './providers-fw-nordic-c.mjs';
import { adoptAProviders } from './providers-adopt-a.mjs';
import { usajobsDetect, usajobsFetch } from './providers-usajobs.mjs';
import { eures } from './providers-eures.mjs';
import { UA } from './useragent.mjs';
import { requireMarkup, lostPosting } from './parse-guard.mjs';
import { PolicyError, retryAfterSeconds, MAX_COOLDOWN_WAIT_MS } from './policy.mjs';
import { entryTimeoutMs } from './profile.mjs';
import { makeGuardedFetch } from '../core/fetch/guard.mjs';
import { SsrfError } from '../core/fetch/ssrf.mjs';
import { currentSignal } from '../core/fetch/context.mjs';
import { PostingClosedError, DetailFetchError } from './resilience.mjs';
import { placeJoin, placeList, addressText, pagePlacesOf, workdayPlacesOf } from './place-read.mjs';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// A pause that ends at once, with the abort reason, when the board's ambient signal fires (core/fetch/context.mjs): a retry backoff or a
// Retry-After wait must not outlive the board's budget or a SIGTERM.
const sleep = (ms) => new Promise((ok, no) => {
  const sig = currentSignal();
  if (sig?.aborted) return no(sig.reason);
  const t = setTimeout(() => { sig?.removeEventListener('abort', onAbort); ok(); }, ms);
  const onAbort = () => { clearTimeout(t); no(sig.reason); };
  sig?.addEventListener('abort', onAbort, { once: true });
});

/**
 * fetch with a timeout and up to two retries on 429, 5xx and network errors (backoff 1 s, 2 s plus jitter). A Retry-After header (seconds
 * or a date) is honoured: the retry waits that long, and when it asks for more than 20 s the request fails at once instead of retrying
 * early (the crawl policy's guard keeps the host on a cooldown for every later request). Other 4xx fail at once, and so do refusals of
 * the crawl policy (policy.mjs). Pattern from career-ops-hq/career-ops providers/_http.mjs (MIT), reduced to what public feeds need.
 */
async function request(url, init = {}, { timeoutMs = 20000, retries = 2, fetchImpl = globalThis.fetch } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    currentSignal()?.throwIfAborted();
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || res.status === 304) return res;   // 304 Not Modified is returned to the caller (conditionalGet turns it into NotModified)
    } catch (err) {
      if (err instanceof PolicyError || err instanceof SsrfError || attempt >= retries || currentSignal()?.aborted) throw err;   // an aborted board is not retried
    }
    const transient = !res || res.status === 429 || res.status >= 500;
    if (!transient || attempt >= retries) {
      const status = res?.status;
      const msg = `HTTP ${status} ${url}`;
      if (status === 404 || status === 410) throw new PostingClosedError(msg, { status, url, bodyStart: '' });
      if (status === 403 || status === 429 || status >= 500) throw new DetailFetchError(msg, { status, url });
      throw new Error(msg);
    }
    const retryAfter = retryAfterSeconds(res?.headers.get('retry-after'));   // res is undefined after a network error (retried, not a TypeError)
    if (retryAfter != null && retryAfter * 1000 > MAX_COOLDOWN_WAIT_MS) throw new Error(`HTTP ${res.status} ${url} (Retry-After ${retryAfter} s: not retried before then)`);
    await sleep(retryAfter != null ? Math.max(500, retryAfter * 1000) : 1000 * 2 ** attempt + Math.random() * 500);
  }
}

// join.com company and job pages: the page data under either shape (see providers.join), or null when the page carries neither
export function joinPageProps(html) {
  const next = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (next) return JSON.parse(next[1]).props?.pageProps ?? null;
  const island = html.match(/<script(?=[^>]*\bid="island-page-data")[^>]*>([\s\S]*?)<\/script>/);
  if (island) return JSON.parse(island[1]);
  return null;
}

async function get(url, { json = true, timeoutMs = 20000, fetchImpl, posting = false } = {}) {
  const res = await request(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : '*/*' } }, { timeoutMs, fetchImpl });
  if (posting && res.redirected && lostPosting(url, res.url)) return '';
  if (json) return res.json();
  // A sitemap served as a raw gzip file (jobs.b-ite.com/sitemap.xml.gz) has no Content-Encoding, so fetch does not inflate it.
  if (/\.gz(?:[?#]|$)/i.test(url)) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  }
  return res.text();
}

/** Signalled by conditionalGet when the server answers 304 Not Modified: the caller keeps its previous data, never an empty board. */
export class NotModified extends Error {
  constructor() { super('not modified'); this.name = 'NotModified'; this.code = 'not_modified'; }
}

/** Conditional read of a provider list: sends If-None-Match / If-Modified-Since when validators are given.
 * A 304 throws NotModified (a 304 is never an empty board). A 200 returns the Response; the caller reads ETag /
 * Last-Modified from its headers and stores them only after a fully successful read. Opt-in per provider: a
 * provider that wants conditional reads calls conditionalGet with the validators it kept from the last successful
 * read instead of get(). conditionalGet itself never stores validators.
 */
export async function conditionalGet(url, validators = {}, { timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  const headers = { 'user-agent': UA, accept: '*/*' };
  if (validators.etag) headers['if-none-match'] = validators.etag;
  if (validators.lastModified) headers['if-modified-since'] = validators.lastModified;
  const res = await request(url, { headers }, { timeoutMs, fetchImpl });
  if (res.status === 304) throw new NotModified();
  return res;
}

/** Effective per-provider detail-fetch concurrency: providerDef.detailConcurrency clamped to 1-8; returns `def`
 * (the current behaviour) when not set or invalid, so the default is unchanged. */
// SmartRecruiters and others state the country as a two-letter code; written into a place text it reads as a US state
const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
export function countryName(code) {
  const c = String(code ?? '').toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'US' ? REGION_NAMES.of(c) ?? c : c;
}

export const detailConcurrencyOf = (providerDef, def) => {
  let n = providerDef == null ? null : Number(providerDef.detailConcurrency);
  if (!Number.isFinite(n)) return def;
  return Math.min(8, Math.max(1, n));
};

const decode = (s = '') =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .trim();

const tag = (block, name) => {
  const m = block.match(new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i'));
  return m ? decode(m[1]) : '';
};

const isoDate = (raw = '') => {
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
};

function workdayDetail(job, slug) {
  const [tenant, wd, site] = slug.split('|');
  const path = job.externalPath ?? new URL(job.url).pathname.replace(new RegExp(`^/${site}`), '');
  return get(`https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}${path}`);
}

// Place backfill extensions live separately from the frozen Source interface.
export const placeReaders = {
  async workday(job, slug) {
    const d = await workdayDetail(job, slug);
    return { places: workdayPlacesOf(d.jobPostingInfo), source: 'detail' };
  },
};

// Workday's list gives only a relative label: "Posted Today", "Posted Yesterday", "Posted 5 Days Ago", "Posted 30+ Days Ago".
// "30+" has no date, so it stays empty rather than guessed.
const workdayPosted = (label = '') => {
  const m = /today|yesterday|(\d+)\+? days? ago/i.exec(label);
  if (!m || /\+/.test(label)) return '';
  const days = /today/i.test(m[0]) ? 0 : /yesterday/i.test(m[0]) ? 1 : Number(m[1]);
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
};

/** HTML (possibly entity-escaped, as Greenhouse sends it) to readable plain text. */
export function plain(html = '') {
  let s = String(html);
  if (/&lt;\/?[a-z]/i.test(s)) s = decode(s);
  s = s.replace(/<(?:br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, ' ');
  return decode(s).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}


/** The element whose start tag `open` matches, up to the end tag that balances it (same-name tags nested inside are counted). */
function balancedElement(html, open) {
  const m = open.exec(html);
  if (!m) return '';
  const name = m[0].match(/^<(\w+)/)[1];
  const re = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
  re.lastIndex = m.index + m[0].length;
  let depth = 1, t;
  while ((t = re.exec(html))) { depth += t[1] ? -1 : 1; if (!depth) return html.slice(m.index, t.index + t[0].length); }
  return html.slice(m.index);
}

/**
 * Fallback for career sites whose provider has no fetchDescription: the schema.org JobPosting JSON-LD if the page has one, else
 * the JobPosting microdata description (SAP SuccessFactors RMK sites such as jobs.hensoldt.net publish itemprop="description" and
 * no JSON-LD, seen 2026-11-01), else the page's <main>/<article> text, else its body text (without scripts, navigation and footer).
 * Returns '' when the page yields less than 600 characters, which means a JavaScript-rendered page this crawler cannot read.
 */
// Diehl left Umantis for its own portal (31 Dec 2026); the old posting links redirect to the job board.
const DIEHL = 'https://new.diehl.com/career/';
// The portal serves every division in one list and its host is paced (10 s a page, minutes for the whole walk), so the entries that
// share it read it together: three walks at once queued behind each other until every request timed out (1 Jan 2027).
let diehlWalk = null;
async function diehlPortal(entry) {
  const want = entry.filter_text ? new RegExp(entry.filter_text, 'i') : null;
  diehlWalk ??= walkDiehl().finally(() => { diehlWalk = null; });   // shared only while it runs: a later cycle reads afresh
  return (await diehlWalk).filter(({ division, title }) => !want || want.test(`${division} ${title}`)).map(({ division, ...job }) => job);
}

async function walkDiehl() {
  const jobs = [], seen = new Set();
  for (let page = 1; page <= PAGE_CAP; page++) {
    let html;
    try { html = await get(`${DIEHL}de/vacancy/search-result?p=${page}`, { json: false, timeoutMs: 60000 }); }   // the wait for the host's turn counts
    catch (e) { if (page > 1 && e instanceof PostingClosedError) break; throw e; }   // 404 past the last page
    if (page === 1) requireMarkup(html, /title-block|stellenboerse/i, 'umantis', 'Diehl result list');
    let fresh = 0;
    for (const m of String(html).matchAll(/<a href="(\/career\/[^"]*\/vacancies\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
      const url = `https://new.diehl.com${m[1]}`, card = m[2];
      if (seen.has(url)) continue;
      seen.add(url);
      fresh++;
      const pick = (re) => plain(decode(card.match(re)?.[1] ?? '')).trim();
      const title = pick(/<h3[^>]*>([\s\S]*?)<\/h3>/), division = pick(/class="tag [^"]*">([^<]*)</);
      if (!title) continue;
      const day = card.match(/class="date">\s*(\d{2})\.(\d{2})\.(\d{4})/);
      jobs.push({ title, division, url, location: pick(/class="city">[\s\S]*?<span class="icon-location"[^>]*><\/span>\s*<span>([\s\S]*?)<\/span>/) || 'Germany', postedAt: day ? `${day[3]}-${day[2]}-${day[1]}` : '' });
    }
    if (!fresh) break;
  }
  return jobs;
}

export async function pageDescription(job) {
  const cxs = workdaySiteDetailUrl(job.url);
  if (cxs) return plain((await detailGet(cxs)).jobPostingInfo?.jobDescription ?? '');   // the page itself is an empty shell
  try {
    return pageDescriptionOf(await get(job.url, { json: false, timeoutMs: 15000, posting: true }), job);
  } catch {
    return '';
  }
}

/** A posting's own answer for the detail readers: gone means closed, any other failure is tried again later. */
async function detailGet(url, { json = true } = {}) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: json ? 'application/json' : 'text/html' }, signal: AbortSignal.timeout(20000) });
  if (r.status === 404 || r.status === 410) throw new PostingClosedError(`HTTP ${r.status}`, { status: r.status, url });
  if (!r.ok) throw new DetailFetchError(`HTTP ${r.status}`, { status: r.status, url });
  if (!json) return r.text();
  try { return await r.json(); } catch { throw new DetailFetchError('not JSON', { url }); }
}

/** wdN.myworkdaysite.com/[locale/]recruiting/<tenant>/<site>/job/... -> the address of the posting's data; '' for any other URL. */
export function workdaySiteDetailUrl(url) {
  const m = String(url ?? '').match(/^(https:\/\/wd\d+\.myworkdaysite\.com)\/(?:[a-z]{2}-[A-Z]{2}\/)?recruiting\/([\w-]+)\/([\w-]+)(\/job\/[^?#]+)/);
  return m ? `${m[1]}/wday/cxs/${m[2]}/${m[3]}${m[4]}` : '';
}

/** pageDescription that lets a failed fetch throw (the caller counts a try), through the egress guard; '' only for a page that was read and has no text. */
export async function pageDescriptionStrict(job) {
  return pageDescriptionOf(await get(job.url, { json: false, timeoutMs: 15000, fetchImpl: makeGuardedFetch(), posting: true }), job);
}

/**
 * Place ladder rung 2, the generic reader: the places the job's own page states (schema.org JobPosting jobLocation, microdata, meta tags;
 * see place-read.mjs). { places: [], source: '' } for a page that states none; a failed fetch throws (the caller counts a try).
 */
export async function pagePlaces(job) {
  return pagePlacesOf(await get(job.url, { json: false, timeoutMs: 15000, fetchImpl: makeGuardedFetch() }));
}

/**
 * "Contact: <name>, <contactType>, <e-mail>, <telephone>" from a JobPosting's applicationContact (a schema.org ContactPoint, or a list of
 * them) and the hiringOrganization's e-mail and telephone, when the posting publishes any; '' otherwise. Collected with the posting
 * (owner's rule, 2026-11-01); the public outputs drop it elsewhere.
 */
function jsonLdContact(jp) {
  const s = (v) => (v == null || typeof v === 'object' ? '' : plain(String(v)).replace(/^(?:mailto|tel):/i, '').replace(/\s+/g, ' ').trim());
  const point = (c) => (c && typeof c === 'object' ? [s(c.name), s(c.contactType), s(c.email), s(c.telephone)].filter(Boolean).join(', ') : s(c));
  const parts = [].concat(jp.applicationContact ?? []).map(point).filter(Boolean);
  for (const o of [].concat(jp.hiringOrganization ?? [])) {
    const reach = [s(o?.email), s(o?.telephone)].filter(Boolean);
    if (reach.length) parts.push([s(o.name), ...reach].filter(Boolean).join(', '));
  }
  return parts.length ? `Contact: ${parts.join('; ')}` : '';
}

/**
 * Oracle Recruiting (ORC CE): the details call for a role. jobUrl is the page the provider lists
 * (<origin>/hcmUI/CandidateExperience/<lang>/sites/<site>/requisitions/preview/<Id>/), slug "<origin>|<site>". '' when the URL has no id.
 */
export function oracleDetailUrl(jobUrl, slug = '') {
  const m = String(jobUrl ?? '').match(/^(https?:\/\/[^/]+)\/.*\/sites\/([A-Za-z0-9_-]+)\/(?:requisitions\/preview|job)\/([A-Za-z0-9_-]+)/);
  if (!m) return '';
  const [origin, site] = String(slug).includes('|') ? String(slug).split('|') : [m[1], m[2]];
  return `${(origin || m[1]).replace(/\/+$/, '')}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true`
    + `&finder=ById;Id=%22${encodeURIComponent(m[3])}%22,siteNumber=${encodeURIComponent(site || m[2])}`;
}

/** The description in the answer of that call: the posting text, then responsibilities and qualifications under their own headings. */
export function oracleDescriptionOf(json) {
  const it = json?.items?.[0];
  if (!it) return '';
  const part = (title, html) => { const t = plain(String(html ?? '')); return t ? (title ? `${title}\n${t}` : t) : ''; };
  const text = [part('', it.ExternalDescriptionStr), part('Responsibilities', it.ExternalResponsibilitiesStr), part('Qualifications', it.ExternalQualificationsStr)]
    .filter(Boolean).join('\n\n');
  return text || part('', it.ShortDescriptionStr);
}

/**
 * UKG Pro Recruiting (UltiPro) detail page: the posting is an object literal in a script
 * (new US.Opportunity.CandidateOpportunityDetail({"Id":...,"Description":"<p>..."})), not in the markup, so pageDescriptionOf
 * finds nothing. Returns the "Description" string as plain text, '' when the page has none.
 */
export function ultiproDescriptionOf(html) {
  const at = String(html ?? '').indexOf('CandidateOpportunityDetail(');
  if (at < 0) return '';
  let best = '';   // nested objects (locations, categories) may have a "Description" of their own: the posting's is the longest
  for (const m of String(html).slice(at).matchAll(/"Description"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try { const t = plain(JSON.parse(`"${m[1]}"`)); if (t.length > best.length) best = t; } catch { /* not a JSON string: skip */ }
  }
  return best;
}

/** Parse JSON-LD safely, tolerating literal ASCII control chars inside strings (some CMSes emit raw newlines/tabs). */
function parseLdJson(raw) {
  try { return JSON.parse(raw); } catch {
    return JSON.parse(String(raw).replace(/[\x00-\x1f]/g, ' '));
  }
}

/** Strip <script>/<style> blocks before plain() so full HTML documents inside JSON-LD (e.g. CSOD) yield clean prose. */
const ldHtmlToText = (html = '') => plain(String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' '));

/** pageDescription on a page already fetched; pure, so the tests can run it on captured pages. */
export function pageDescriptionOf(html, job = {}) {
  html = String(html);
  // RMK pages write their line breaks as &#13; entities, which decode to CRs after plain() has collapsed the whitespace.
  const tidy = (t) => t.replace(/\r/g, '').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let hasJobPostingLd = false;
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const d = parseLdJson(m[1]);
      for (const x of Array.isArray(d) ? d : (d['@graph'] ?? [d])) {
        const t = x?.['@type'];
        if (Array.isArray(t) ? t.includes('JobPosting') : t === 'JobPosting') {
          hasJobPostingLd = true;
          const desc = x.description ?? x.Description;   // CSOD emits PascalCase keys ("Description")
          if (desc) {
            const text = tidy(ldHtmlToText(String(desc)));
            if (text.length >= 600) return [text, jsonLdContact(x)].filter(Boolean).join('\n\n');
          }
        }
      }
    } catch { /* not valid JSON: ignore this block */ }
  }
  // Microdata description: some SAP SuccessFactors RMK sites (e.g. careers.nus.edu.sg) omit itemtype="JobPosting" on ancestors.
  const itempropDesc = balancedElement(html, /<(?:div|span|section|p)\b[^>]*\bitemprop=["']description["'][^>]*>/i);
  if (itempropDesc) {
    const text = tidy(ldHtmlToText(itempropDesc));
    if (text.length >= 600) return text;
  }
  const strip = (h) => plain(h.replace(/<(script|style|nav|header|footer|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')).replace(/\u00ad/g, '');
  // Page text, not a structured JobPosting: start at the line that is the job title (drops menus and leaked script), and
  // insist on 1,500 characters, because a shorter page is usually posting metadata (company, department, job id) without the role.
  const fromTitle = (t) => {
    const want = (job.title ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    const lines = t.split('\n');
    const i = want ? lines.findIndex((l, n) => n > 0 && l.toLowerCase().replace(/\s+/g, ' ').trim() === want) : -1;
    return i > 0 ? lines.slice(i).join('\n') : t;
  };
  let text = fromTitle(strip(html.match(/<(main|article)[\s\S]*?<\/\1>/i)?.[0] ?? ''));
  if (text.length < 1500 && hasJobPostingLd) {
    // Pages that declare @type: JobPosting with a teaser-only JSON-LD description (e.g. ipaxx.com) often hold the full posting
    // in a main content container that is shorter than 1,500 chars.
    const box = balancedElement(html, /<(?:div|section)\b[^>]*\bclass=["'][^"']*\b(?:content__main|job-description|job_description|jobDescription|job-detail|jobdetail)\b[^"']*["'][^>]*>/i);
    const boxText = fromTitle(strip(box));
    if (boxText.length >= 600) return boxText;
  }
  if (text.length < 1500) text = fromTitle(strip(html.match(/<body[\s\S]*<\/body>/i)?.[0] ?? ''));
  return text.length >= 1500 ? text : '';
}


// ---- page budgets (owner 2026-11-07: be generous with pages, within the cycle) ----
export const SITEMAP_MAX_JOBS = 10000;      // sitemap provider default max_jobs (was 3000)
export const SITEMAP_CHILDREN_CAP = 500;    // child sitemaps read from one sitemap index (was 10)
// Pagination is followed to the end: every paging loop stops at an empty page, a page without new postings or the stated total;
// PAGE_CAP is only a safety stop against a server that never ends (the loops had fixed caps of 10 to 150 pages before).
export const PAGE_CAP = 500;
export const SR_MAX_PAGES = 100;              // SmartRecruiters: 100 postings a page, so up to 10,000 postings per board
export const DASSAULT_MAX_PAGES = 400;        // 3ds card search: 10 cards a page, up to 4,000
export const RS_MAX_PAGES = 200;              // Rohde & Schwarz search: 6 jobs a page, up to 1,200
const posIntOr = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
/**
 * The page budget of one board fetch: page requests stop starting once it is spent, so the fetch returns (and saves its cache) inside
 * the crawl's per-board budget. entry.page_budget_ms when set, else the board's timeout (entry.timeout_ms, default 35 s) minus 10 s.
 * pageTimeout(ms): a page request's timeout, shortened so it cannot outlast the board's budget.
 */
export function pageBudget(entry = {}, started = Date.now()) {
  const hard = entryTimeoutMs(entry);
  const ms = Number(entry.page_budget_ms) > 0 ? Math.min(Number(entry.page_budget_ms), hard - 3000) : Math.max(5000, hard - 10000);
  return {
    ms,
    spent: () => Date.now() - started > ms,
    pageTimeout: (want) => Math.max(3000, Math.min(want, started + hard - 3000 - Date.now())),
  };
}
/** Marks a provider result as an incomplete fill (pages left for the next cycle); crawl.mjs makes the board due again. */
const gemBoards = new Map();   // board slug -> { at, p }: the Gem job board API answers once per board for all its roles
export function markIncomplete(jobs, left, note = '') {
  if (left > 0 || note) Object.defineProperty(jobs, 'incomplete', { value: { left, note }, enumerable: false });
  return jobs;
}

// ---- sitemap provider helpers ----
let cacheDir = null;
/** Where providers may keep small caches (the crawl's data folder). Without it the sitemap provider re-fetches pages. */
export function setCacheDir(dir) { cacheDir = dir; }
const cacheFile = (slug) => (cacheDir ? join(cacheDir, `sitemap-cache-${createHash('sha1').update(slug).digest('hex').slice(0, 10)}.json`) : null);
export function loadSitemapCache(slug) {
  try { return JSON.parse(readFileSync(cacheFile(slug), 'utf8')); } catch { return {}; }
}
export function saveSitemapCache(slug, c) {
  const f = cacheFile(slug);
  // written to a temporary file and renamed, so a reader (another process filling the same cache) never sees half a file
  if (f) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(`${f}.${process.pid}.tmp`, JSON.stringify(c)); renameSync(`${f}.${process.pid}.tmp`, f); }
}
const attr = (html, prop) => html.match(new RegExp(`<meta[^>]+itemprop="${prop}"[^>]+content="([^"]*)"`, 'i'))?.[1] ?? '';
const dateOnly = (raw) => { const d = isoDate(decode(raw || '')); return /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : ''; };

/** One job page to { title, url, location, postedAt, description } from JobPosting JSON-LD, else microdata. */
export function parseJobPage(html, url) {
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    const nodes = [].concat(data, data?.['@graph'] ?? []).flat();
    const jp = nodes.find((n) => n && [].concat(n['@type']).includes('JobPosting'));
    if (!jp) continue;
    const loc = [].concat(jp.jobLocation ?? []).map((l) => [l?.address?.addressLocality, l?.address?.addressCountry?.name ?? l?.address?.addressCountry].filter(Boolean).join(', ')).filter(Boolean).join(' | ');
    const org = [].concat(jp.hiringOrganization ?? []).map((o) => (typeof o === 'string' ? o : o?.name ?? o?.legalName ?? '')).find(Boolean) ?? '';
    // A JSON-LD title can carry markup (mpg.de: "...Biology<br>"): tags go, whitespace collapses.
    return { title: plain(jp.title ?? '').replace(/\s+/g, ' ').trim(), url, location: loc, postedAt: dateOnly(jp.datePosted), description: plain(jp.description ?? ''), ...(org ? { organization: decode(String(org)) } : {}) };
  }
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i)?.[1];
  const tagTitle = html.match(/<title>([^<]*?)(?:\s+(?:Job Details|at|\|)|$).*?<\/title>/i)?.[1];
  const rawTitle = (html.match(/<span[^>]+itemprop="title"[^>]*>([\s\S]*?)<\/span>/i)?.[1] ||
    attr(html, 'title') ||
    ogTitle ||
    tagTitle ||
    '').replace(/<[^>]+>/g, '');
  const title = decode(rawTitle).trim();
  const desc = html.match(/itemprop="description"[^>]*>([\s\S]*?)<\/(?:div|span)>\s*<\/(?:div|span)>/i)?.[1] ??
               html.match(/class=["'][^"']*(?:jobdescription|job-description)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i)?.[1] ?? '';
  const geoLoc = html.match(/class=["'][^"']*jobGeoLocation[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i)?.[1]?.replace(/<[^>]+>/g, '').trim();
  const loc = decode(attr(html, 'streetAddress') || attr(html, 'addressLocality') || geoLoc || '');
  return { title, url, location: loc, postedAt: dateOnly(attr(html, 'datePosted')), description: plain(desc) };
}

/** Board metadata of one posting, kept as the board gave it: empty values dropped, so a role without any returns undefined. */
export function metaOf(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    const x = Array.isArray(v) ? [...new Set(v.map((e) => (Array.isArray(e) ? e.join(': ') : String(e ?? '').trim())).filter(Boolean))] : typeof v === 'boolean' ? v : String(v ?? '').trim();
    if (x === false || x === '' || (Array.isArray(x) && !x.length)) continue;
    out[k] = Array.isArray(x) && x.length === 1 && k !== 'custom' && k !== 'locations' ? x[0] : x;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---- feed item -> job mappings kept pure so the tests can run them on captured documents ----

/** One item of a Teamtailor JSON Feed (/jobs.json). The posting's numeric id (the one in the URL) is _jobposting.identifier.value. */
export function teamtailorJob(item) {
  const jp = item._jobposting ?? {};
  const places = Array.isArray(jp.jobLocation) ? jp.jobLocation : [jp.jobLocation].filter(Boolean);
  const location = places.map((p) => [p?.address?.addressLocality, p?.address?.addressCountry].filter(Boolean).join(', ')).filter(Boolean);
  if (jp.jobLocationType === 'TELECOMMUTE') location.push('Remote');
  return {
    id: item.id,
    title: item.title ?? jp.title ?? '',
    url: item.url,
    location: location.join(' | '),
    postedAt: isoDate(item.date_published || jp.datePosted),
    description: plain(item.content_html ?? jp.description ?? ''),
    meta: metaOf({ employment: jp.employmentType, ref: jp.identifier?.value, remote: jp.jobLocationType === 'TELECOMMUTE', country: places.map((p) => p?.address?.addressCountry) }),
  };
}

/** One <item> of a Teamtailor RSS feed (/jobs.rss): title, link, city/country/remoteStatus, department, a partial description. */
export function teamtailorRssJob(b) {
  const city = tag(b, 'city') || tag(b, 'name');
  const country = tag(b, 'country');
  const remote = tag(b, 'remoteStatus');
  return {
    title: tag(b, 'title'),
    url: tag(b, 'link'),
    location: [city, country, remote === 'fully' ? 'Remote' : ''].filter(Boolean).join(', '),
    department: tag(b, 'department'),
    postedAt: isoDate(tag(b, 'pubDate')),
    description: plain(tag(b, 'description')),
  };
}

/** The posting's numeric id: the number in /jobs/<id>-<slug>. */
const teamtailorId = (url = '') => url.match(/\/jobs\/(\d+)/)?.[1] ?? '';

/**
 * A board's JSON Feed items joined with its RSS <item>s by posting id. The JSON item gives the posting (full description, date,
 * url, title, employment, address); the RSS item adds department and the location string the RSS mapping always produced
 * ("City, Country[, Remote]"), so neither changes for postings already stored. items null (no JSON feed): the RSS mapping alone.
 */
export function teamtailorMerge(items, xml = '') {
  const rss = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, b]) => teamtailorRssJob(b));
  if (!items) return rss;
  const byId = new Map(rss.filter((j) => teamtailorId(j.url)).map((j) => [teamtailorId(j.url), j]));
  return items.map((item) => {
    const job = teamtailorJob(item);
    const r = byId.get(String(item._jobposting?.identifier?.value ?? '') || teamtailorId(item.url));
    return r ? { ...job, location: r.location || job.location, department: r.department } : job;
  });
}

/** One entry of a Rippling board list (api.rippling.com/platform/api/ats/v1/board/<slug>/jobs); no description or date there. */
export function ripplingJob(j, slug) {
  return {
    id: j.uuid,
    title: j.name?.trim() ?? '',
    url: j.url ?? `https://ats.rippling.com/${slug}/jobs/${j.uuid}`,
    location: j.workLocation?.label ?? '',
    department: j.department?.label ?? '',
    postedAt: '',
    meta: metaOf({ departments: [j.department?.label] }),
  };
}

/** The per-job document of the Rippling board API: description is HTML, either a string or sections ({company, role}) in order. */
export function ripplingDescription(d) {
  const desc = d?.description;
  const parts = typeof desc === 'string' ? [desc] : Object.values(desc ?? {});
  return parts.filter((h) => typeof h === 'string').map((h) => plain(h)).filter(Boolean).join('\n\n');
}

/** The Date field of an RMK tile, "Nov 1, 2026" on English sites, to YYYY-MM-DD; any other format stays empty rather than guessed. */
const tileDate = (raw = '') => {
  if (!/^[A-Za-z]{3,9} \d{1,2}, \d{4}$/.test(raw)) return '';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * The job tiles of one SAP SuccessFactors RMK /tile-search-results/?startrow=N page (25 per page): one entry per
 * <li class="job-tile">, null for a tile without link or title, so the caller can page by the tile count. The location is the
 * tile's city, location or multilocation field, the date the posting date the tile shows. No tile at all: an empty array, which
 * the caller treats as the end of the listing, never as a listing of nothing.
 */
export function successfactorsTileJobs(html, origin) {
  return [...String(html).matchAll(/<li class="job-tile job-id-\d+\b[\s\S]*?<\/li>/g)].map(([block]) => {
    const urlM = block.match(/data-url="([^"]+)"/);
    const titleM = block.match(/class="jobTitle-link[^"]*"[^>]*>([\s\S]*?)<\/a>/) || block.match(/title="([^"]+)"/);
    const title = titleM ? plain(titleM[1]) : '';
    if (!urlM || !title) return null;
    const field = (name) => block.match(new RegExp(`id="[^"]*-section-${name}-value">([\\s\\S]*?)<\\/div>`))?.[1];
    const loc = field('city') ?? field('location') ?? field('multilocation') ?? '';
    const url = /^https?:\/\//i.test(urlM[1]) ? urlM[1] : `${origin}${urlM[1].startsWith('/') ? '' : '/'}${urlM[1]}`;
    return { title, url, location: plain(loc).replace(/^Locations?\s*/i, '').trim(), postedAt: tileDate(plain(field('date') ?? '')) };
  });
}

/** ReachMee list page -> rows. The header ids name the columns (col-1 title, col-9 place, col-6 deadline); a missing header falls
 * back to the first column for the title and to a header text that reads like a place (Ort, Sted, Place, Plats, Paikka, Location). */
export function reachmeeRows(html, origin) {
  const table = html.match(/<table[^>]*id=['"]jobsTable['"][\s\S]*?<\/table>/i)?.[0] ?? '';
  if (!table) return [];
  const heads = [...(table.match(/<thead[\s\S]*?<\/thead>/i)?.[0] ?? '').matchAll(/<th([^>]*)>([\s\S]*?)<\/th>/gi)].map((m) => ({ id: m[1].match(/id=['"]([^'"]+)/)?.[1] ?? '', text: plain(m[2]) }));
  const col = (id, rx) => { const i = heads.findIndex((h) => h.id === id); return i >= 0 ? i : heads.findIndex((h) => rx.test(h.text)); };
  const iTitle = Math.max(0, col('col-1', /^(stilling|tjänst|position|job|titel|title|befattning)/i));
  const iPlace = col('col-9', /^(ort|sted|place|plats|paikka|location|arbetsort|kommune)/i);
  const iDue = col('col-6', /(frist|sista|deadline|hakuaika|ansök)/i);
  const out = [];
  // A table without an explicit <tbody> keeps its rows directly under <table>; header rows hold no <td> and are skipped.
  for (const row of (table.match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] ?? table).split(/<tr[^>]*>/i).slice(1)) {
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    const a = (cells[iTitle] ?? '').match(/<a[^>]+href=['"]([^'"]+job_id=\d+[^'"]*)['"][^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const href = decode(a[1]);
    const due = (cells[iDue] ?? '').match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '';
    out.push({
      title: plain(a[2]).trim(),
      url: /^https?:/i.test(href) ? href : new URL(href, origin).href,
      location: iPlace >= 0 ? plain(cells[iPlace] ?? '').replace(/\s+/g, ' ').trim() : '',
      postedAt: '',
      ...(due ? { validThrough: due } : {}),
    });
  }
  return out;
}

const csodTokens = new Map();   // career site -> { at, token, culture } for single postings
const csodShared = new Map();   // site URL -> { at, p }: one read per career site per cycle
const CSOD_SHARE_MS = 20 * 60 * 1000;
function adpPage(body) {
  const rows = body?.jobRequisitions;
  const valid = Array.isArray(rows) && rows.filter(row => String(row?.itemID ?? '').trim());
  if (!valid || (rows.length && !valid.length))
    throw new Error('adp: malformed job requisitions page');
  if (valid.length !== rows.length) console.warn(`adp: skipped ${rows.length - valid.length} rows without itemID`);
  return valid;
}
const adpItemIds = new Map();   // "cid|ccId" -> { map: Map<baseId, fullItemID>, at }
const ADP_CACHE_MS = 30 * 60 * 1000;
/** Clear the ADP itemID cache (for unit tests). */
export function resetAdpItemIdCache() { adpItemIds.clear(); }

/**
 * Zoho Recruit detail page: extracts Job_Description from the embedded `var jobs = JSON.parse('...');` JS literal
 * (where characters like quotes, slashes, and hyphens are escaped as `\x22`, `\/`, `\-`). Returns plain text, or ''.
 */
export function zohoDescriptionOf(html, jobUrl = '') {
  const m = String(html ?? '').match(/var\s+jobs\s*=\s*JSON\.parse\('((?:[^'\\]|\\.)*)'\)/);
  if (!m) return '';
  const unescaped = m[1].replace(/\\(x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|.)/g, (_, __, hex2, hex4) => {
    if (hex2) return String.fromCharCode(parseInt(hex2, 16));
    if (hex4) return String.fromCharCode(parseInt(hex4, 16));
    if (__ === 'n') return '\n';
    if (__ === 'r') return '\r';
    if (__ === 't') return '\t';
    return __;
  });
  let arr;
  try { arr = JSON.parse(unescaped); } catch { return ''; }
  if (!Array.isArray(arr) || !arr.length) return '';
  const id = String(jobUrl ?? '').match(/\/jobs\/Careers\/(\d+)(?:\/|$|\?)/)?.[1];
  const j = (id && arr.find((x) => String(x?.id ?? '') === id)) || arr[0];
  const raw = j?.Job_Description ?? '';
  if (!raw) return '';
  return ldHtmlToText(raw);
}
// space-careers.com listing parser. A job is an <h3><a href="/job_display/..."> followed, in the same card, by div.companyName and
// div.location (the two may sit directly after the h3 or inside their own rows: the site has used both layouts) and a
// div.postedDate ("Posted 6 days ago"). Exported for the fixture test.
export function parseSpaceCareers(html = '', now = new Date()) {
  const heads = [...html.matchAll(/<h3><a href="(\/job_display\/[^"]+)">([^<]+)<\/a><\/h3>/g)];
  const jobs = [];
  heads.forEach((m, i) => {
    const seg = html.slice(m.index, heads[i + 1]?.index ?? m.index + 6000);
    const company = seg.match(/class="companyName">([^<]*)</)?.[1];
    if (!company || !decode(company)) return;
    const posted = seg.match(/class="postedDate">\s*Posted\s+([^<&]*?)\s*(?:&nbsp;|<)/i)?.[1] ?? '';
    jobs.push({
      title: decode(m[2]),
      company: decode(company),
      location: decode(seg.match(/class="location">([^<]*)</)?.[1] ?? ''),
      url: `https://www.space-careers.com${m[1]}`,
      postedAt: spaceCareersDate(posted, now),
    });
  });
  return jobs;
}
export function spaceCareersDate(label = '', now = new Date()) {
  const t = label.trim().toLowerCase();
  let days = null;
  if (/^(today|just now|\d+ (second|minute|hour)s? ago)/.test(t)) days = 0;
  else if (t === 'yesterday') days = 1;
  else {
    const m = t.match(/^(\d+|an?) (day|week|month|year)s? ago/);
    if (m) days = (m[1][0] === 'a' ? 1 : Number(m[1])) * { day: 1, week: 7, month: 30, year: 365 }[m[2]];
  }
  return days == null ? '' : new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
}
// The "Jobs by Location" sidebar block: /jobs/<country> paths.
export function spaceCareersLocationLinks(html = '') {
  const from = html.indexOf('Jobs by Location');
  if (from < 0) return [];
  const to = html.indexOf('Jobs by Type', from);
  const block = html.slice(from, to > from ? to : from + 8000);
  return [...new Set([...block.matchAll(/href="(\/jobs\/[^"]+)"/g)].map((m) => m[1]))];
}

const HRLAB_DETAIL_CAP = 60;
/** Cards of an hrlab list page: [{ id, title, url, note }] (note = the free-text line under the title). */
export function parseHrlabList(html, slug) {
  const out = [], seen = new Set();
  for (const m of String(html).matchAll(/<a\b[^>]*href="(\/(?:[a-z]{2}\/)?jobs\/([\w-]+)\/(\d+))"[^>]*>\s*<h3>([\s\S]*?)<\/h3>([\s\S]*?)<\/a>/gi)) {
    if (m[2] !== slug || seen.has(m[3])) continue;
    seen.add(m[3]);
    const title = plain(m[4]).replace(/\s+/g, ' ').trim();
    if (!title) continue;
    out.push({ id: m[3], title, url: `https://app.hrlab.de/en/jobs/${slug}/${m[3]}`, location: '', postedAt: '', note: plain(m[5]).replace(/\s+/g, ' ').trim() });
  }
  return out;
}
/** Place, date and text of an hrlab posting page. */
export function parseHrlabJob(html) {
  const h = String(html);
  const about = (label) => plain(h.match(new RegExp('<b>\\s*(?:' + label + ')\\s*</b>\\s*<span[^>]*>([\\s\\S]*?)</span>', 'i'))?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const d = h.match(/Online since\s+(\d{2})\/(\d{2})\/(\d{4})/i) ?? h.match(/Online seit\s+(\d{2})\.(\d{2})\.(\d{4})/i);
  const art = h.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ?? '';
  const body = art.replace(/<h1[\s\S]*?<\/h1>/i, '').replace(/Online (?:since|seit)\s+[\d./]+/i, '').replace(/<div class=.\[ inline-details[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/i, '').replace(/<a\b[^>]*\/apply[\s\S]*?<\/a>/gi, '');
  return {
    location: about('Location|Standort|Ort'),
    postedAt: d ? `${d[3]}-${d[2]}-${d[1]}` : '',
    description: plain(body).replace(/[ \t]+\n/g, '\n').trim(),
  };
}

export const providers = {
  greenhouse: {
    detect: (u) => u.match(/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([\w-]+)/)?.[1],
    async fetch(slug) {
      const d = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
      return d.jobs.map((j) => ({
        title: j.title,
        url: j.absolute_url,
        location: placeJoin(j.location?.name, (j.offices ?? []).map((x) => x.location || x.name)),   // the board's place first, then every office (place ladder rung 1)
        postedAt: j.first_published || '',   // the original publish date (updated_at moves on every edit)
        description: plain(j.content),
        meta: metaOf({ departments: (j.departments ?? []).map((x) => x.name), offices: (j.offices ?? []).map((x) => x.name), language: j.language, req: j.requisition_id, updated: j.updated_at, custom: (j.metadata ?? []).map((m) => [m.name, m.value]) }),
      }));
    },
  },

  ashby: {
    detect: (u) => u.match(/jobs\.ashbyhq\.com\/([\w.%-]+)/)?.[1],
    async fetch(slug) {
      const boardUrl = new URL(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`);
      boardUrl.searchParams.set('includeCompensation', 'true');   // without it the compensation block is absent on many boards
      const d = await get(boardUrl.href);
      return d.jobs
        .filter((j) => j.isListed !== false)
        .map((j) => ({
          title: j.title,
          url: j.jobUrl,
          location: placeJoin(j.location, addressText(j.address?.postalAddress), (j.secondaryLocations ?? []).map((l) => [l.location, addressText(l.address?.postalAddress)])),   // place ladder rung 1: the board's place, its address, every secondary place
          department: j.department ?? j.team ?? '',
          postedAt: j.publishedAt,
          description: j.descriptionPlain ?? plain(j.descriptionHtml),
          compensation: j.compensation?.compensationTierSummary || j.compensation?.scrapeableCompensationSalarySummary || '',
          meta: metaOf({ departments: [j.department], teams: [j.team], employment: j.employmentType, workplace: j.workplaceType, remote: j.isRemote, region: j.address?.postalAddress?.addressRegion, country: j.address?.postalAddress?.addressCountry }),
        }));
    },
  },

  lever: {
    detect: (u) => u.match(/jobs(?:\.eu)?\.lever\.co\/([\w.-]+)/)?.[1],
    async fetch(slug, entry = {}) {
      const host = entry?.region === 'eu' ? 'api.eu.lever.co' : 'api.lever.co';
      const d = await get(`https://${host}/v0/postings/${slug}?mode=json`);
      return d.map((j) => ({
        title: j.text,
        url: j.hostedUrl,
        location: placeJoin(j.categories?.location, j.categories?.allLocations, j.country),
        department: j.categories?.team ?? '',
        postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : '',
        description: [j.descriptionPlain, ...(j.lists ?? []).map((l) => l.text + '\n' + plain(l.content)), j.additionalPlain].filter(Boolean).join('\n\n'),
        meta: metaOf({ departments: [j.categories?.department], teams: [j.categories?.team], employment: j.categories?.commitment, workplace: j.workplaceType, country: j.country, locations: j.categories?.allLocations, salary: j.salaryRange ? [j.salaryRange.currency, j.salaryRange.min, j.salaryRange.max, j.salaryRange.interval].join(' ') : '' }),
      }));
    },
  },

  personio: {
    detect: (u) => u.match(/([\w-]+)\.jobs\.personio\.(?:de|com)/)?.[1],
    async fetch(slug, entry) {
      const tld = entry?.careers_url?.match(/personio\.(de|com)/)?.[1] ?? 'de';
      const base = `https://${slug}.jobs.personio.${tld}`;
      let xml;
      try {
        xml = await get(`${base}/xml`, { json: false });
      } catch {
        // Some tenants disable the XML feed; fall back to the server-rendered list ("Title | City, Country").
        const html = await get(`${base}/`, { json: false });
        requireMarkup(html, /personio|jb-title/i, 'personio', 'Personio page markup');
        return [...html.matchAll(/href="\/job\/(\d+)"[\s\S]*?jb-title">([^<]+)</g)].map(([, id, t]) => {
          const [title, ...loc] = decode(t).split(' | ');
          return { title, url: `${base}/job/${id}`, location: loc.join(' | '), department: '', postedAt: '' };
        });
      }
      requireMarkup(xml, /<workzag-jobs[ >/]/, 'personio', '<workzag-jobs> feed');
      return [...xml.matchAll(/<position>([\s\S]*?)<\/position>/g)].map(([, b]) => ({
        title: tag(b, 'name'),
        url: `${base}/job/${tag(b, 'id')}`,
        location: placeJoin(tag(b, 'office'), [...b.matchAll(/<additionalOffices>([\s\S]*?)<\/additionalOffices>/g)].flatMap(([, a]) => [...a.matchAll(/<office>([\s\S]*?)<\/office>/g)].map((m) => decode(m[1])))),
        department: tag(b, 'department'),
        postedAt: isoDate(tag(b, 'createdAt')),
        meta: metaOf({ departments: [tag(b, 'department')], category: tag(b, 'recruitingCategory'), employment: tag(b, 'employmentType'), schedule: tag(b, 'schedule'), level: tag(b, 'seniority'), experience: tag(b, 'yearsOfExperience'), keywords: tag(b, 'keywords'), occupation: tag(b, 'occupationCategory') }),
        description: [...b.matchAll(/<jobDescription>([\s\S]*?)<\/jobDescription>/g)].map(([, d]) => tag(d, 'name') + '\n' + plain(tag(d, 'value'))).join('\n\n'),
      }));
    },
    async fetchDescription(job) {
      if (job.description) return job.description;
      const html = await get(job.url, { json: false });
      const body = html.match(/<main[\s\S]*?<\/main>|<article[\s\S]*?<\/article>/i)?.[0] ?? html;
      return plain(body);
    },
  },

  smartrecruiters: {
    detect: (u) => u.match(/(?:jobs|careers)\.smartrecruiters\.com\/([\w-]+)/)?.[1],
    async fetch(slug) {
      // the whole board: offset pages up to the stated totalFound (was a fixed 500, which cut large boards such as Bosch and made the
      // postings beyond it look gone); SR_MAX_PAGES is a safety stop, and reaching it is a partial answer, never a gone signal
      const out = [];
      let total = Infinity, page = 0;
      for (let offset = 0; offset < total && page < SR_MAX_PAGES; offset += 100, page++) {
        const d = await get(`https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=100&offset=${offset}`);
        total = Number.isFinite(Number(d.totalFound)) ? Number(d.totalFound) : total;
        for (const j of d.content) {
          const locality = j.location?.city || j.location?.region;
          const country = countryName(j.location?.country);      // never the bare code: "Rabat, MA" was read as Massachusetts
          out.push({
            id: j.id,
            title: j.name,
            url: `https://jobs.smartrecruiters.com/${slug}/${j.id}`,
            location: locality ? [locality, country].filter(Boolean).join(', ') : placeJoin(j.location?.fullLocation) || country || '',
            department: j.department?.label ?? '',
            postedAt: isoDate(j.releasedDate),
            meta: metaOf({ departments: [j.department?.label], function: j.function?.label, industry: j.industry?.label, employment: j.typeOfEmployment?.label, level: j.experienceLevel?.label, remote: j.location?.remote, hybrid: j.location?.hybrid, ref: j.refNumber }),
          });
        }
        if (!d.content?.length || out.length >= total) break;
      }
      if (Number.isFinite(total) && out.length < total) markIncomplete(out, 0, `page stop: ${out.length} of ${total} read`);
      return out;
    },
    async fetchDescription(job, slug) {
      const id = job.id ?? job.url.split('/').pop();
      const d = await get(`https://api.smartrecruiters.com/v1/companies/${slug}/postings/${id}`);
      const s = d.jobAd?.sections ?? {};
      return [s.companyDescription, s.jobDescription, s.qualifications, s.additionalInformation]
        .filter((sec) => sec?.text)
        .map((sec) => (sec.title ? `${sec.title}\n` : '') + plain(sec.text))
        .join('\n\n');
    },
  },

  // Teamtailor: /jobs.json is a JSON Feed 1.1 whose items carry the full HTML description (content_html) and a schema.org
  // JobPosting (_jobposting: identifier, datePosted, employmentType, jobLocation) but no department; /jobs.rss has the department
  // and the location names. Both are fetched and merged per posting (teamtailorMerge); the RSS alone when the JSON feed fails.
  teamtailor: {
    detect: (u) => {
      if (/careers\.reorbit\.space/i.test(u)) return 'reorbit';
      if (/careers\.revolvspace\.com/i.test(u)) return 'https://careers.revolvspace.com';
      if (/careers\.open-cosmos\.com/i.test(u)) return 'https://careers.open-cosmos.com';
      const own = u.match(/^(https?:\/\/[\w.-]+)\/jobs\/\d{6,}-[\w-]+/i)?.[1];
      if (own && !/teamtailor\.com/i.test(own)) return own;
      const sub = u.match(/([\w-]+)\.teamtailor\.com/)?.[1];
      return sub && !VENDOR_SHELL_LABELS.has(sub.toLowerCase()) ? sub : undefined;   // app. / tt. are login shells, no tenant
    },
    async fetch(slug) {
      const base = slug.startsWith('http') ? slug.replace(/\/jobs\.rss$/, '').replace(/\/+$/, '') : `https://${slug}.teamtailor.com`;
      let items = null, xml;
      try {
        const feed = JSON.parse(await get(`${base}/jobs.json`, { json: false }));
        if (Array.isArray(feed.items)) items = feed.items;
      } catch { /* not served or not JSON: the RSS alone */ }
      try {
        xml = await get(`${base}/jobs.rss`, { json: false });
      } catch (err) {
        if (!items) throw err;   // neither feed answered
      }
      if (!items) requireMarkup(xml, /<rss[ >][^]*<channel[ >]/, 'teamtailor', 'RSS feed');
      return teamtailorMerge(items, xml ?? '');
    },
  },

  // Recruitee: public offers API per company subdomain or custom career domain.
  recruitee: {
    detect: (u) => {
      const s = u.match(/([\w-]+)\.recruitee\.com/)?.[1];
      if (s && !['www', 'api', 'app', 'careers-analytics'].includes(s)) return s;
      if (/career\.quantum-systems\.com/i.test(u)) return 'https://career.quantum-systems.com';
      if (/careers\.maia-space\.com/i.test(u)) return 'maiaspace';
      if (/careers\.morpheus\.space/i.test(u)) return 'https://careers.morpheus.space';
      return null;
    },
    async fetch(slug, entry = {}) {
      const origin = entry.api || (slug.startsWith('http') ? slug.replace(/\/+$/, '') : `https://${slug}.recruitee.com`);
      const data = await get(`${origin}/api/offers/`);
      return (data.offers ?? []).filter((o) => o.status === undefined || o.status === 'published').map((o) => ({
        title: o.title ?? '',
        url: o.careers_url ?? `${origin}/o/${o.slug}`,
        location: placeJoin(o.location || [o.city, o.country].filter(Boolean).join(', '), (o.locations ?? []).map((l) => [l?.city || l?.name, l?.state_name || l?.state, l?.country || l?.country_code].filter(Boolean).join(', '))),
        department: o.department ?? '',
        postedAt: isoDate(o.published_at || o.created_at),
        description: plain(`${o.description ?? ''} ${o.requirements ?? ''}`),
        meta: metaOf({ departments: [o.department], employment: (o.employment_type_code ?? '').replace(/_/g, ' '), level: (o.experience_code ?? '').replace(/_/g, ' '), category: (o.category_code ?? '').replace(/_/g, ' '), education: (o.education_code ?? '').replace(/_/g, ' '),
          remote: o.remote, hybrid: o.hybrid, tags: o.tags, country: o.country, salary: o.salary?.min ? [o.salary.currency, o.salary.min, o.salary.max, o.salary.period].join(' ') : '' }),
      }));
    },
  },

  // Generic fallback for career sites without a job-board API (SAP SuccessFactors, custom sites): read the public
  // sitemap, then each job page's schema.org JobPosting markup (JSON-LD or microdata), which employers publish for
  // Google for Jobs and which carries the original datePosted. Entry: { provider: 'sitemap', slug: <sitemap url>,
  // url_pattern: <regex a job URL must match>, max_jobs (default 10000) }. A sitemap index is followed into all its child sitemaps
  // (up to 500). Pages already fetched are cached by sitemap lastmod, so a cycle only downloads new or changed jobs. At most 4
  // page requests at a time (page_concurrency lowers it), 150 ms apart per worker; robots.txt and Crawl-delay are the crawl
  // policy's (policy.mjs).
  sitemap: {
    detect: () => null,
    async fetch(slug, entry = {}) {
      const started = Date.now();
      let xml = await get(slug, { json: false, timeoutMs: 30000 });
      requireMarkup(xml, /<urlset|<sitemapindex/i, 'sitemap', 'sitemap XML (urlset or sitemapindex)');
      let capped = 0, failedKids = 0;   // failedKids: child sitemaps that did not load: the answer is partial, nothing is marked gone for it
      if (/<sitemapindex/i.test(xml)) {   // an index: read its child sitemaps (all of them, at most SITEMAP_CHILDREN_CAP)
        const all = [...xml.matchAll(/<sitemap>\s*<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1]));
        const kids = all.slice(0, SITEMAP_CHILDREN_CAP);
        capped = all.length - kids.length;
        const parts = [];
        for (let k = 0; k < kids.length; k += 4) parts.push(...await Promise.all(kids.slice(k, k + 4).map((u) => get(u, { json: false, timeoutMs: 30000 }).catch(() => { failedKids++; return ''; }))));
        xml = parts.join(' ');
      }
      const pat = entry.url_pattern ? new RegExp(entry.url_pattern) : /./;
      const urls = [...xml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>(?:\s*<lastmod>([^<]*)<\/lastmod>)?/g)]
        .map((m) => ({ url: decode(m[1]), lastmod: m[2] || '' }))
        .filter((u) => pat.test(u.url))
        .slice(0, posIntOr(entry.max_jobs, SITEMAP_MAX_JOBS));
      const cache = loadSitemapCache(slug);
      const todo = urls.filter((u) => cache[u.url]?.lastmod !== u.lastmod || !cache[u.url]?.job);
      // Page budget (pageBudget): page fetches stop starting before the board's fetch budget (entry.timeout_ms, default 35 s) runs
      // out, and the cache keeps what was read, so a first fill of thousands of pages spreads over several cycles (the crawl makes an
      // incomplete board due again in the next cycle) instead of timing out and losing its work. entry.page_budget_ms sets it explicitly.
      const budget = pageBudget(entry, started);
      const workers = Math.min(4, Math.max(1, Number(entry.page_concurrency) || 4));
      let i = 0;
      await Promise.all(Array.from({ length: workers }, async () => {
        while (i < todo.length) {
          if (budget.spent()) break;
          const u = todo[i++];
          try {
            cache[u.url] = { lastmod: u.lastmod, job: parseJobPage(await get(u.url, { json: false, timeoutMs: budget.pageTimeout(25000) }), u.url) };
          } catch { /* transient fetch/HTTP error: leave uncached so the next cycle retries */ }
          await new Promise((r) => setTimeout(r, 150));
        }
      }));
      // Keep the cache in sitemap order regardless of which parallel request finished first.
      const live = urls.filter(({ url }) => Object.hasOwn(cache, url)).map(({ url }) => [url, cache[url]]);
      saveSitemapCache(slug, Object.fromEntries(live));
      // entry.org_filter (regex, case-insensitive): on a sitemap shared by many employers (jobs.b-ite.com lists every BITE tenant's
      // postings under /jobposting/<hash>, no tenant in the URL) keep only the postings whose JSON-LD hiringOrganization matches.
      const orgPat = entry.org_filter ? new RegExp(entry.org_filter, 'i') : null;
      const out = urls.map((u) => cache[u.url]?.job).filter((j) => j?.title && (!orgPat || orgPat.test(j.organization ?? '')));
      // entry.employer_from_jsonld: a multi-employer board's sitemap (findaspacejob.com): the employer is the posting's JSON-LD
      // hiringOrganization, written "<employer> (via <board>)" like the other aggregator providers; a posting without one keeps the board's name.
      if (entry.employer_from_jsonld && entry.name) {
        const board = String(entry.name).replace(/\s*\(via [^)]*\)\s*$/i, '');
        for (const [k, j] of out.entries()) if (j.organization && !/^(?:confidential|anonymous|n\/a|-)$/i.test(j.organization.trim())) out[k] = { ...j, company: `${j.organization.trim()} (via ${board})` };
      }
      return markIncomplete(out, Math.max(0, todo.length - i), [capped ? `${capped} child sitemaps past the ${SITEMAP_CHILDREN_CAP} cap` : '', failedKids ? `${failedKids} child sitemaps failed to load` : ''].filter(Boolean).join('; '));
    },
  },

  // Cornerstone OnDemand career sites (<tenant>.csod.com/ux/ats/careersite/<id>/home?c=<corp>). The home page embeds an
  // anonymous bearer token (plus session cookies some tenants insist on); the public search API takes it. Approach as
  // documented in the MIT-licensed career-ops project (providers/csod.mjs). slug = the career-site home URL.
  csod: {
    detailSince: '2026-12-24',   // the day this vendor got a reader for single postings: failures from before are tried again (detail-backfill.mjs)
    // One posting: the page is an empty shell, its own query answers with the whole description. The anonymous token comes from the career
    // site's home page and is kept for 20 minutes per site. A language the posting does not have answers with one it has.
    async fetchDescription(job) {
      const u = new URL(job.url), siteId = u.pathname.match(/careersite\/(\d+)/)?.[1], id = u.pathname.match(/requisition\/(\d+)/)?.[1];
      if (!siteId || !id) return '';
      const corp = u.searchParams.get('c') || u.host.split('.')[0], key = `${u.origin}/${siteId}?c=${corp}`;
      let s = csodTokens.get(key);
      if (!s || Date.now() - s.at > 20 * 60e3) {
        const home = await fetch(`${u.origin}/ux/ats/careersite/${siteId}/home?c=${encodeURIComponent(corp)}`, { headers: { 'user-agent': UA }, redirect: 'error', signal: AbortSignal.timeout(20000) });
        if (!home.ok) throw new DetailFetchError(`HTTP ${home.status} csod home`, { status: home.status, url: home.url });
        const html = await home.text(), token = html.match(/"token"\s*:\s*"([\w.-]+)"/)?.[1];
        if (!token) throw new DetailFetchError('csod: no anonymous token', { url: home.url });
        s = { at: Date.now(), token, culture: Number(html.match(/"cultureID"\s*:\s*(\d+)/)?.[1] ?? 1) };
        csodTokens.set(key, s);
      }
      let best = '';
      for (const culture of [...new Set([s.culture, 1])]) {
        const res = await fetch(`${u.origin}/services/x/job-requisition/v2/requisitions/${id}/jobDetails?cultureId=${culture}`, { headers: { 'user-agent': UA, accept: 'application/json', authorization: `Bearer ${s.token}` }, redirect: 'error', signal: AbortSignal.timeout(20000) });
        if (res.status === 401 || res.status === 403) { csodTokens.delete(key); throw new DetailFetchError(`HTTP ${res.status} csod posting`, { status: res.status, url: res.url }); }
        if (res.status === 404 || res.status === 410) throw new PostingClosedError(`HTTP ${res.status}`, { status: res.status, url: res.url });
        if (!res.ok) throw new DetailFetchError(`HTTP ${res.status} csod posting`, { status: res.status, url: res.url });
        const d = (await res.json())?.data ?? {};
        const text = plain(String(d.externalDescription ?? '').replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' '));   // some tenants store a whole styled page
        if (text.length > best.length) best = text;
        if (best.length >= 200 && !/^insert title/i.test(String(d.displayTitle ?? ''))) break;
      }
      return best;
    },
    detect: (u) => (/^https:\/\/[\w-]+\.csod\.com\/ux\/ats\/careersite\/\d+/i.test(u) ? u.split('#')[0] : null),
    // Several entries can name the same career site (OHB SE, MT Aerospace, OHB-System AG, KIRK: one board, four entries). csod.com asks for
    // Crawl-delay 10, so each full read costs 1 + pages x 10 s (OHB: 267 postings = 12 requests = 2 min); reading it once per cycle for all
    // entries is what keeps them inside their time budget (they all timed out after 35 s from 2026-11-07, when the policy began to honour it).
    fetch(slug, entry) {
      // key on what fetchOnce reads: tenant origin, career-site id and corp (entries may carry a requisition path or other query parameters)
      let key = String(slug).split('#')[0];
      try { const u = new URL(slug); key = `${u.origin}/${u.pathname.match(/careersite\/(\d+)/)?.[1] ?? ''}?c=${u.searchParams.get('c') || u.host.split('.')[0]}`; } catch { /* keep the raw slug */ }
      const hit = csodShared.get(key);
      if (hit && hit.f === globalThis.fetch && Date.now() - hit.at < CSOD_SHARE_MS) return hit.p.then((a) => a.map((j) => ({ ...j })));
      const p = providers.csod.fetchOnce(slug, entry);
      csodShared.set(key, { at: Date.now(), p, f: globalThis.fetch });
      p.catch(() => { if (csodShared.get(key)?.p === p) csodShared.delete(key); });
      return p.then((a) => a.map((j) => ({ ...j })));
    },
    async fetchOnce(slug) {
      const u = new URL(slug);
      const siteId = Number(u.pathname.match(/careersite\/(\d+)/)[1]);
      const corp = u.searchParams.get('c') || u.host.split('.')[0];
      const home = await fetch(`${u.origin}/ux/ats/careersite/${siteId}/home?c=${encodeURIComponent(corp)}`, { headers: { 'user-agent': UA }, redirect: 'error', signal: AbortSignal.timeout(20000) });
      if (!home.ok) throw new Error(`HTTP ${home.status} ${home.url}`);
      const token = (await home.text()).match(/"token"\s*:\s*"([\w.-]+)"/)?.[1];
      if (!token) throw new Error(`no anonymous token on ${u.origin}`);
      const cookie = (home.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
      const crawlCulture = async (cultureId, cultureName) => {
      const out = [], seen = new Set();
      for (let page = 1; page <= PAGE_CAP; page++) {
        if (page > 1) await new Promise((r) => setTimeout(r, 120));
        const res = await fetch(`${u.origin}/services/x/career-site/v1/search`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { 'user-agent': UA, 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}`, ...(cookie ? { cookie } : {}) },
          body: JSON.stringify({ careerSiteId: siteId, careerSitePageId: siteId, pageNumber: page, pageSize: 25, cultureId, cultureName, searchText: '', states: [], countryCodes: [], cities: [], placeID: '', radius: null, postingsWithinDays: null, customFieldCheckboxKeys: [], customFieldDropdowns: [], customFieldRadios: [] }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} csod search`);
        const body = await res.json();
        if (!body || typeof body !== 'object' || !body.data || typeof body.data !== 'object') throw new Error('csod: unexpected answer (no data object in the search reply)');
        const d = body.data;
        const rows = d.requisitions ?? [];
        let fresh = 0;
        for (const r of rows) {
          const id = String(r.requisitionId ?? '');
          if (!id || seen.has(id)) continue;
          seen.add(id); fresh++;
          const m = String(r.postingEffectiveDate ?? '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);   // US order M/D/YYYY
          out.push({
            title: decode(String(r.displayJobTitle ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' '),
            url: `${u.origin}/ux/ats/careersite/${siteId}/home/requisition/${id}?c=${encodeURIComponent(corp)}`,
            location: (r.locations ?? []).map((l) => [l.city, l.country].filter(Boolean).join(', ')).filter(Boolean).join(' / '),
            postedAt: m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : '',
          });
        }
        if (!fresh || page * 25 >= (d.totalCount ?? 0) || rows.length < 25) break;
      }
      return out;
      };
      // Postings written only in German carry the template title "insert title of the position (m/f/d)" in the English view (seen on
      // OHB / MT Aerospace). For those the German view holds the real title, so it is fetched once and used where the English one is a placeholder.
      const out = await crawlCulture(1, 'en-US');
      const isPlaceholder = (t) => /^insert title of the position/i.test(t);
      if (out.some((r) => isPlaceholder(r.title))) {
        const de = new Map((await crawlCulture(3, 'de-DE')).map((r) => [r.url, r.title]));
        for (const r of out) if (isPlaceholder(r.title) && de.get(r.url)) r.title = de.get(r.url);
      }
      return out;
    },
  },

  // Eightfold AI: public positions API on <tenant>.eightfold.ai (10 per page). slug = the career-site URL; add
  // ?domain=<company domain> when the tenant needs it. Approach as in career-ops (MIT) providers/eightfold.mjs; its
  // newer /api/pcsx/search fallback for tenants that answer 403 here is not ported.
  eightfold: {
    detect: (u) => (/^https:\/\/[\w-]+\.eightfold\.ai\//i.test(u) ? u.split('#')[0] : null),
    async fetch(slug) {
      const u = new URL(slug);
      const domain = u.searchParams.get('domain');
      const out = [];
      // Tenants migrated to Eightfold's newer career-site API answer /api/apply/v2/jobs with 403 "Not authorized for PCSX"; their board is
      // on /api/pcsx/search instead (same host; fields postedTs, positionUrl, locations[]). Approach as in career-ops (MIT) eightfold.mjs.
      let pcsx = false;
      for (let start = 0; start < 3000; start += 10) {
        if (start) await new Promise((r) => setTimeout(r, pcsx ? 400 : 250));
        let d;
        if (!pcsx) {
          try { d = await get(`${u.origin}/api/apply/v2/jobs?${domain ? `domain=${encodeURIComponent(domain)}&` : ''}start=${start}&num=10`); }
          catch (e) {
            if (start || !/HTTP 403/.test(String(e.message))) throw e;
            pcsx = true;
          }
        }
        if (pcsx) d = (await get(`${u.origin}/api/pcsx/search?${domain ? `domain=${encodeURIComponent(domain)}&` : ''}start=${start}&num=10`)).data ?? {};
        const pos = d.positions ?? [];
        for (const p of pos) {
          const ts = Number(p.t_create ?? p.t_update ?? p.postedTs ?? p.creationTs);
          const locs = [p.location, ...(p.locations ?? []), ...(pcsx ? (p.standardizedLocations ?? []) : [])];
          out.push({
            title: String(p.name ?? p.posting_name ?? '').trim(),
            url: p.canonicalPositionUrl || (p.positionUrl ? `${u.origin}${p.positionUrl}${domain ? `?domain=${encodeURIComponent(domain)}` : ''}` : `${u.origin}/careers?pid=${p.id}${domain ? `&domain=${encodeURIComponent(domain)}` : ''}`),
            location: [...new Set(locs.filter((x) => typeof x === 'string' && x.trim()))].join(' · '),
            postedAt: ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : '',
          });
        }
        if (pos.length < 10 || (typeof d.count === 'number' && start + 10 >= d.count)) break;
      }
      return out.filter((j) => j.title);
    },
  },

  // softgarden: server-rendered widget listing every posting with its date (M/D/Y or D.M.Y). Approach as in
  // career-ops providers/softgarden.mjs. slug = the tenant host, e.g. acme.softgarden.io.
  // Not on the Frontend API v3 (api.softgarden.io/api/rest/v3/frontend/jobslist/{channelId}, one job with its HTML jobAdText at
  // .../jobslist/{channelId}/job/{jobDbId}, HTTP Basic "clientId:" with no secret): the client id is created by the tenant under
  // Settings > Integrations > softgarden API and is nowhere on the public career page (infodas.softgarden.io, 2026-11-01: a Wicket
  // page, no API host, no client or channel id; its UUIDs are job categories), so the API needs the tenant's cooperation.
  softgarden: {
    detect: (u) => u.match(/([\w-]+\.softgarden\.io)/i)?.[1],
    async fetch(slug) {
      const host = slug.includes('.') ? slug : `${slug}.softgarden.io`;
      const url = `https://${host}/de/widgets/jobs`;
      const html = await get(url, { json: false });
      requireMarkup(html, /softgarden|matchElement|class="[^"]*\bjobs?\b/i, 'softgarden', 'softgarden widget markup');
      const out = [], seen = new Set();
      for (const block of html.split(/<div class="matchElement" id="job_id_/).slice(1)) {
        const id = block.match(/^(\d+)"/)?.[1];
        const a = block.match(/<a href="([^"]*\/job\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/);
        if (!id || !a || seen.has(id)) continue;
        seen.add(id);
        const cities = [...block.matchAll(/class="location-view-item"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => plain(m[1])).filter(Boolean);
        const raw = plain(block.match(/class="matchValue date"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '');
        const slash = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/), dot = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
        const [mo, da, yr] = slash ? [slash[1], slash[2], slash[3]] : dot ? [dot[2], dot[1], dot[3]] : [];
        const y = yr ? (yr.length === 2 ? '20' + yr : yr) : '';
        out.push({ title: plain(a[2]), url: new URL(decode(a[1]), url).href, location: [...new Set(cities)].join(' / '), postedAt: y ? `${y}-${mo.padStart(2, '0')}-${da.padStart(2, '0')}` : '' });
      }
      return out;
    },
  },

  // Rheinmetall: server-rendered vacancy list, 10 per page, no dates; so it belongs on a long crawl interval
  // (interval_hours) with only_locations. Approach as in career-ops providers/rheinmetall.mjs.
  rheinmetall: {
    detect: (u) => (/^https:\/\/(?:www\.)?rheinmetall\.com\//i.test(u) ? 'vacancies' : null),
    async fetch() {
      const out = [], seen = new Set();
      for (let page = 1; page <= PAGE_CAP; page++) {
        if (page > 1) await new Promise((r) => setTimeout(r, 150));
        const html = await get(`https://www.rheinmetall.com/en/career/vacancies?page=${page}`, { json: false });
        requireMarkup(html, /rheinmetall/i, 'rheinmetall', 'Rheinmetall vacancy page');
        let fresh = 0;
        for (const block of html.split(/<div class="flex gap-0\.5 group">/).slice(1)) {
          const link = block.match(/href="(\/[a-z]{2}\/job\/[^"]+\/(\d+))"/);
          if (!link || seen.has(link[2])) continue;
          seen.add(link[2]); fresh++;
          const t = block.match(/md:text-xl[^"]*">([\s\S]*?)<\/div>/);
          const slug = decodeURIComponent(link[1].split('/')[3] || '').replace(/_/g, ' ');
          const org = plain(block.match(/class="flex flex-wrap mr-6">([\s\S]*?)<\/div>/)?.[1] ?? '');
          out.push({ title: plain(t?.[1] ?? slug), url: 'https://www.rheinmetall.com' + link[1], location: org.includes('|') ? org.split('|').pop().trim() : '', postedAt: '' });
        }
        if (!fresh) break;
      }
      return out.filter((j) => j.title);
    },
  },

  // Workable: public widget API per account.
  workable: {
    detect: (u) => {
      const s = u.match(/apply\.workable\.com\/([\w-]+)/)?.[1];
      return s && !['api', 'j', 'www'].includes(s) ? s : null;
    },
    async fetch(slug) {
      const data = await get(`https://apply.workable.com/api/v1/widget/accounts/${slug}?details=true`);
      return (data.jobs ?? []).map((j) => ({
        title: j.title ?? '',
        url: j.url ?? j.application_url ?? `https://apply.workable.com/${slug}/j/${j.shortcode}/`,
        location: placeJoin([j.city, j.state, j.country].filter(Boolean).join(', '), (j.locations ?? []).map((l) => [l?.city, l?.region ?? l?.state, l?.country].filter(Boolean).join(', '))),
        department: j.department ?? '',
        postedAt: isoDate(j.published_on || j.created_at),
        description: plain(j.description ?? ''),
      }));
    },
  },

  workday: {
    detect: (u) => {
      const m = u.match(/https?:\/\/([\w-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([\w-]+)/);
      return m ? `${m[1]}|${m[2]}|${m[3]}` : null;
    },
    // Workday pages by 20 and clamps every query at 2000 rows: past that, `total` stays 2000 and offset 2000 repeats offset 0 (seen on
    // Airbus: 2000 reported, about 3000 real). A clamped query is therefore re-run once per value of a facet (job family, company,
    // country ...) until each slice fits. `entry.facets` ({ facetParameter: [id] }) can narrow a huge board up front, e.g. one country.
    async fetch(slug, entry = {}) {
      const [tenant, wd, site] = slug.split('|');
      const base = `https://${tenant}.${wd}.myworkdayjobs.com`;
      const api = `${base}/wday/cxs/${tenant}/${site}/jobs`;
      const searchText = entry.search_text ?? entry.query ?? '';
      const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const CLAMP = 2000;
      const out = new Map();
      // entry.workday_session (opt-in): some tenants (Novartis, 2026-11-27) answer the search API with 429 unless the call comes from
      // a visitor of the board page: read the page once, then send its cookies with origin and referer, as the page's own script does
      let session = {};
      if (entry.workday_session === true) {
        const page = await request(`${base}/${site}`, { headers: { 'user-agent': BROWSER_UA, accept: 'text/html' } });
        const cookie = (page.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
        try { await page.body?.cancel(); } catch { /* nothing to drop */ }
        session = { ...(cookie ? { cookie } : {}), origin: base, referer: `${base}/${site}` };
      }
      const post = async (appliedFacets, offset) => (await request(api, {
        method: 'POST',
        headers: { 'user-agent': BROWSER_UA, 'content-type': 'application/json', accept: 'application/json', ...session },
        body: JSON.stringify({ appliedFacets, limit: 20, offset, searchText }),
      })).json();
      // Facets can nest (a group holding facets); flatten to { facetParameter, values }. Date buckets overlap, so never split on them.
      const flat = (fs = []) => fs.flatMap((f) => (f.facetParameter ? [f] : flat(f.values))).filter((f) => f.values?.length && f.facetParameter !== 'startDate');
      // entry.server_countries (["Germany", "Deutschland", "Austria", ...]): the board's country facet (locationMainGroup > locationCountry) is
      // applied server-side, so a worldwide board is not walked page by page only to be dropped for its place afterwards. Only for boards
      // whose roles are filtered by place anyway (an entry with any_location keeps every country and must not set this). A tenant without a
      // country facet, or none of the names matching, is read unfiltered (said in the board's incomplete note: never a silent loss).
      const findFacet = (fs = [], re) => { for (const f of fs) { if (f.facetParameter && re.test(f.facetParameter)) return f; const d = findFacet(f.values?.some?.((v) => v.values || v.facetParameter) ? f.values : [], re); if (d) return d; } return null; };
      const fold = (x) => String(x ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
      // entry.max_pages (opt-in): stop after this many list pages of 20 per slice; what is cut off is named in the note and the answer is partial
      const MAXP = Number(entry.max_pages) > 0 ? Number(entry.max_pages) : Infinity;
      let cutOff = 0, facetNote = '';
      async function crawl(applied, depth = 0) {
        let first = await post(applied, 0), total = first.total ?? 0;
        if (depth === 0 && Array.isArray(entry.server_countries) && entry.server_countries.length) {
          const want = entry.server_countries.map(fold);
          const f = findFacet(first.facets, /country/i);
          const ids = (f?.values ?? []).filter((v) => v.id && want.some((w) => fold(v.descriptor).includes(w))).map((v) => v.id);
          if (f && ids.length && !(f.facetParameter in applied)) {
            applied = { ...applied, [f.facetParameter]: ids };
            const before = total;
            first = await post(applied, 0); total = first.total ?? 0;
            facetNote = `country filter ${f.facetParameter} (${ids.length} of ${f.values.length} countries): ${total} of ${before} roles`;
          } else facetNote = f ? 'country facet has none of the wanted countries: read unfiltered' : 'no country facet: read unfiltered';
        }
        if (total >= CLAMP && depth < 2) {
          // Split on a facet that covers (nearly) the whole board, not a partial one such as a national grade list, and among
          // those on the one whose largest slice is smallest. Facets already applied are skipped.
          const sum = (f) => f.values.reduce((a, v) => a + (v.count ?? 0), 0), big = (f) => Math.max(...f.values.map((v) => v.count ?? 0));
          const usable = flat(first.facets).filter((f) => !(f.facetParameter in applied) && f.values.every((v) => v.id));
          const size = Math.max(0, ...usable.map(sum));
          const best = usable.filter((f) => sum(f) >= 0.9 * size).sort((x, y) => big(x) - big(y))[0];
          if (best) {
            for (const v of best.values) if (v.count) await crawl({ ...applied, [best.facetParameter]: [v.id] }, depth + 1);
            return;
          }
        }
        for (let offset = 0; ; offset += 20) {
          const d = offset ? await post(applied, offset) : first;
          const rows = d.jobPostings ?? [];
          for (const j of rows) {
            if (!j.externalPath || out.has(j.externalPath)) continue;
            out.set(j.externalPath, {
              externalPath: j.externalPath,
              title: j.title ?? '',
              url: `${base}/${site}${j.externalPath}`,
              location: j.locationsText ?? '',
              postedAt: workdayPosted(j.postedOn),
            });
          }
          if (!rows.length || offset + 20 >= Math.min(total, CLAMP)) break;
          if (offset / 20 + 1 >= MAXP) { cutOff += Math.max(0, Math.min(total, CLAMP) - offset - 20); break; }
          await sleep(120);
        }
      }
      await crawl(entry.facets ?? {});
      const list = [...out.values()];
      if (facetNote) console.log(`[workday] ${tenant}/${site}: ${facetNote}`);
      if (cutOff) list.incomplete = { left: 0, note: `page cap ${MAXP}: ${cutOff} roles not read` };   // partial: nothing is marked gone for it this cycle
      return list;
    },
    async fetchDescription(job, slug) {
      const d = await workdayDetail(job, slug);
      return plain(d.jobPostingInfo?.jobDescription ?? '');
    },
  },

  mycareersfuture: {
    detect: (u) => (/mycareersfuture\.gov\.sg/.test(u) ? 'singapore' : null),
    async fetch(slug, entry = {}) {
      const queries = entry.queries && entry.queries.length ? entry.queries : ['optics', 'satellite', 'aerospace', 'cleanroom', 'photonics'];
      const seen = new Map();
      let answered = 0, lastErr = null;
      for (const q of queries) {
        try {
          const res = await get(`https://api.mycareersfuture.gov.sg/v2/jobs?limit=50&page=0&search=${encodeURIComponent(q)}`);
          if (!Array.isArray(res?.results)) throw new Error('mycareersfuture: unexpected answer (no results array)');
          answered++;
          for (const j of res.results ?? []) {
            if (!seen.has(j.uuid)) {
              seen.set(j.uuid, {
                title: j.title ?? '',
                company: j.postedCompany?.name ? `${j.postedCompany.name} (via MyCareersFuture)` : 'MyCareersFuture',
                url: `https://www.mycareersfuture.gov.sg/job/${j.uuid}`,
                location: 'Singapore',
                postedAt: j.metadata?.originalPostingDate ?? '',
                compensation: j.salary?.min && j.salary?.max ? `S$${j.salary.min}–S$${j.salary.max}/mo` : undefined,
                description: plain(j.description ?? ''),
                // Board's own labels, kept as a signal for the company scope check (see board-labels.mjs).
                orgMeta: j.postedCompany?.name ? {
                  board: 'mycareersfuture', id: j.postedCompany.uen ?? '', name: j.postedCompany.name,
                  ssic: j.postedCompany.ssicCode2020 ?? j.postedCompany.ssicCode ?? '', ssic_desc: j.postedCompany.ssicDescription2020 ?? '',
                  employees: j.postedCompany.employeeCount ?? null, url: j.postedCompany.companyUrl ?? '',
                  description: plain(j.postedCompany.description ?? '').slice(0, 1500),
                  categories: (j.categories ?? []).map((c) => c.category), skills: (j.skills ?? []).slice(0, 8).map((x) => x.skill),
                } : undefined,
                // Employer metadata for the strict relevance gate (relevance.mjs); crawl.mjs ignores it otherwise.
                sg: {
                  employer: j.postedCompany?.name ?? '',
                  hiring: j.hiringCompany?.name ?? '',
                  ssic: [j.postedCompany?.ssicCode2020, j.postedCompany?.ssicCode, j.hiringCompany?.ssicCode2020, j.hiringCompany?.ssicCode].filter(Boolean),
                  skills: (j.skills ?? []).map((s) => s.skill).filter(Boolean),
                  onBehalf: !!j.metadata?.isPostedOnBehalf,
                },
              });
            }
          }
        } catch (e) { lastErr = e; }
      }
      // Every query failed: the board was not read at all (a maintenance page or a changed API), which is not an empty board.
      if (!answered) throw lastErr instanceof PolicyError ? lastErr : new Error(/unexpected answer/.test(lastErr?.message ?? '') ? lastErr.message : `mycareersfuture: unexpected answer (${lastErr?.message ?? 'no query answered'})`);
      return [...seen.values()];
    },
  },

  spacecareers: {
    detect: (u) => (/space-careers\.com/.test(u) ? 'global' : null),
    // The board's listing page shows only the newest ~24 jobs and has no paging. The whole board is reachable through the sidebar's
    // "Jobs by Location" pages (/jobs/<country>, every job of that country, no cap), so the board entry reads the listing plus every
    // location page (1 s apart) and joins them by URL. entry.queries (an employer watch) uses the site's path search
    // (/job_search/keyword/<term>) instead, one request per term, and keeps the jobs whose company matches a term.
    // A page that parses to nothing logs a warning with the HTTP status, URL and size: an empty answer is never silent.
    async fetch(slug, entry = {}) {
      const base = 'https://www.space-careers.com';
      const page = async (url) => {
        const res = await request(url, { headers: { 'user-agent': UA, accept: 'text/html,*/*' } });
        const html = await res.text();
        requireMarkup(html, /[/]job_search|Jobs by Location/i, 'spacecareers', 'Space-Careers page markup');
        const jobs = parseSpaceCareers(html);
        if (!jobs.length) console.warn(`spacecareers: 0 jobs parsed from ${url} (HTTP ${res.status}, ${html.length} bytes, ${(html.match(/\/job_display\//g) ?? []).length} job_display links)`);
        return { html, jobs };
      };
      const byUrl = new Map();
      const add = (jobs) => { for (const j of jobs) if (!byUrl.has(j.url)) byUrl.set(j.url, j); };
      if (entry.queries?.length) {
        const want = new RegExp(entry.queries.map((q) => q.replace(/[^\w ]/g, '.')).join('|'), 'i');
        for (const [i, q] of entry.queries.entries()) {
          if (i) await sleep(entry.pauseMs ?? 1000);
          add((await page(`${base}/job_search/keyword/${encodeURIComponent(q.toLowerCase().replace(/ /g, '_'))}`)).jobs.filter((j) => want.test(j.company)));
        }
      } else {
        const first = await page(`${base}/job_search`);
        add(first.jobs);
        const links = spaceCareersLocationLinks(first.html);
        if (!links.length) console.warn(`spacecareers: no "Jobs by Location" links found on ${base}/job_search; only the newest ${first.jobs.length} jobs are listed`);
        for (const path of links) {
          await sleep(entry.pauseMs ?? 1000);
          try { add((await page(`${base}${path}`)).jobs); } catch (e) { console.warn(`spacecareers: ${base}${path}: ${e.message}`); }
        }
      }
      const jobs = [...byUrl.values()].map((j) => ({ ...j, company: `${j.company} (via Space-Careers)` }));
      if (!jobs.length) console.warn(`spacecareers: ${slug}: 0 jobs in total${entry.queries?.length ? ` for the watch terms ${entry.queries.join(', ')}` : ''}`);
      return jobs;
    },
    async fetchDescription(job) {
      try {
        const html = await get(job.url, { json: false });
        const start = html.indexOf('<h3>About the Role</h3>');
        const end = html.indexOf('class="apply', start);
        if (start !== -1 && end > start) {
          return plain(html.slice(start, end));
        }
        return '';
      } catch {
        return '';
      }
    },
  },

  // spaceindividuals.com publishes its whole job board as one JSON document; each job carries its own company.
  spaceindividuals: {
    detect: (u) => (/spaceindividuals\.com/.test(u) ? 'global' : null),
    async fetch() {
      const data = await get('https://spaceindividuals.com/get-all-jobs-published');
      return data.map((j) => ({
        title: (j.jobTitle ?? '').trim(),
        company: `${(j.companyName ?? 'Unknown').trim()} (via Space Individuals)`,
        location: (j.jobLocation ?? '').trim(),
        url: j.applyExternalSiteInput || `https://spaceindividuals.com/job/${j._id}`,
        postedAt: (j.createdAt ?? '').slice(0, 10),
        description: plain(`${j.jobDescription ?? ''} ${j.jobRequirements ?? ''} ${j.jobResponsibilities ?? ''}`),
        orgMeta: { board: 'space-individuals', id: j.companyID ?? '', name: (j.companyName ?? '').trim(), contract: j.contractType ?? '' },
      })).filter((j) => j.title);
    },
  },

  jobsinphotonics: {
    detect: (u) => (/jobs-in-photonics\.com/.test(u) ? 'global' : null),
    async fetch(slug, entry = {}) {
      const queries = entry.queries && entry.queries.length ? entry.queries : ['laser', 'optical', 'photonics', 'cleanroom', 'test'];
      const seen = new Map();
      let answered = 0, last = null;   // queries that answered with the expected JSON array (an empty one is a genuine empty board)
      for (const q of queries) {
        try {
          const res = await get(`https://jobs-in-photonics.com/wp-json/wp/v2/jobs?search=${encodeURIComponent(q)}&per_page=30`);
          if (!Array.isArray(res)) continue;
          answered++;
          for (const j of res) {
            if (!seen.has(j.id)) {
              const rawTitle = decode(j.title?.rendered ?? '');
              let company = 'Jobs-in-Photonics (EPIC)';
              let title = rawTitle;
              if (rawTitle.includes(' – ')) {
                const parts = rawTitle.split(' – ');
                title = parts[0].trim();
                company = `${parts.slice(1).join(' – ').trim()} (via Jobs-in-Photonics)`;
              } else if (rawTitle.includes(' - ')) {
                const parts = rawTitle.split(' - ');
                title = parts[0].trim();
                company = `${parts.slice(1).join(' - ').trim()} (via Jobs-in-Photonics)`;
              }
              const desc = plain(j.content?.rendered ?? '');
              const fullText = (rawTitle + ' ' + desc).toLowerCase();
              if (company === 'Jobs-in-Photonics (EPIC)') {
                if (fullText.includes('diehl defence') || fullText.includes('diehl')) {
                  company = 'Diehl Defence (via Jobs-in-Photonics)';
                } else if (fullText.includes('toptica')) {
                  company = 'TOPTICA Photonics (via Jobs-in-Photonics)';
                } else if (fullText.includes('trumpf')) {
                  company = 'TRUMPF (via Jobs-in-Photonics)';
                } else if (fullText.includes('zeiss')) {
                  company = 'ZEISS (via Jobs-in-Photonics)';
                } else if (fullText.includes('jenoptik')) {
                  company = 'Jenoptik (via Jobs-in-Photonics)';
                }
              }
              seen.set(j.id, {
                title,
                company,
                location: 'Europe',
                url: j.link,
                postedAt: j.date?.slice(0, 10) ?? '',
                description: plain(j.content?.rendered ?? ''),
              });
            }
          }
        } catch (e) { last = e; }
      }
      if (!answered) throw last instanceof PolicyError ? last : new Error('jobsinphotonics: unexpected answer (no query returned the job list)');
      return [...seen.values()];
    },
  },

  // Dover (app.dover.com): public careers-page list, Django-style pages of up to 300. Endpoint and location rules from
  // career-ops-hq/career-ops providers/dover.mjs (MIT). Slug: "<Company>|<board uuid>".
  dover: {
    detect: (u) => {
      const m = u.match(/app\.dover\.com\/([^/]+)\/careers\/([0-9a-f-]{36})/i);
      return m ? `${decodeURIComponent(m[1])}|${m[2].toLowerCase()}` : null;
    },
    async fetch(slug) {
      const [company, board] = slug.split('|');
      const out = [];
      let more = false;   // the API still offered a next page when the safety stop was reached: a partial answer
      for (let offset = 0, page = 0; page < PAGE_CAP; offset += 300, page++) {
        const d = await get(`https://app.dover.com/api/v1/careers-page/${board}/jobs?limit=300&offset=${offset}`);
        more = Boolean(d.next);
        for (const j of d.results ?? []) {
          if (j.is_published === false || j.is_sample === true || !j.title || !j.id) continue;
          const place = (l) => {
            const name = (l.location_option?.display_name || l.name || '').trim();
            const type = String(l.location_type ?? '').toUpperCase();
            return type === 'REMOTE' ? `Remote${name ? ` (${name})` : ''}` : type === 'HYBRID' ? `${name} (Hybrid)` : name;
          };
          out.push({
            title: j.title.trim(),
            url: `https://app.dover.com/apply/${encodeURIComponent(company)}/${encodeURIComponent(j.id)}`,
            location: (j.locations ?? []).map(place).filter(Boolean).join(' | ') || (/remote/i.test(j.workplace_type ?? '') ? 'Remote' : ''),
            postedAt: '',
          });
        }
        if (!d.next) break;
        await sleep(200);
      }
      if (more) markIncomplete(out, 0, 'page stop: the API offered more pages');
      return out;
    },
  },

  // Jobvite: the old JSON API is retired; the working public feed is XML keyed by an opaque companyEId that only appears in the
  // board page's inline script (documented in career-ops-hq/career-ops providers/jobvite.mjs, MIT). Slug: board name or "eid:<id>".
  jobvite: {
    detect: (u) => u.match(/jobs\.jobvite\.com\/(?:careers\/)?([\w-]+)/i)?.[1],
    async fetch(slug) {
      let eid = slug.startsWith('eid:') ? slug.slice(4) : '';
      if (!eid) {
        const page = await get(`https://jobs.jobvite.com/${slug}`, { json: false });
        eid = page.match(/companyEId\s*[:=]\s*['"]([\w-]+)['"]/)?.[1] ?? '';
        if (!eid) throw new Error(`jobvite: no companyEId on the board page of ${slug}`);
      }
      const xml = await get(`https://app.jobvite.com/CompanyJobs/Xml.aspx?c=${eid}`, { json: false });
      return [...xml.matchAll(/<job>([\s\S]*?)<\/job>/g)].map(([, b]) => {
        const [mo, da, yr] = tag(b, 'date').split('/');
        return {
          title: tag(b, 'title'),
          url: tag(b, 'detail-url') || tag(b, 'apply-url'),
          location: tag(b, 'location'),
          department: tag(b, 'category'),
          postedAt: yr ? `${yr}-${mo.padStart(2, '0')}-${da.padStart(2, '0')}` : '',
        };
      }).filter((j) => j.title && j.url);
    },
  },

  // Phenom People ("CareerConnect" sites on a company's own domain): a public POST {origin}/widgets "refineSearch" call, 100 per page.
  // No auto-detection (tenants sit on branded domains): set provider "phenom" and slug to the careers origin. Shape from
  // career-ops-hq/career-ops providers/phenom.mjs (MIT). Optional entry.phenom: { lang, country, urlPrefix, selectedFields }.
  phenom: {
    detect: () => null,
    async fetch(slug, entry = {}) {
      const origin = new URL(slug).origin, cfg = entry.phenom ?? {};
      const prefix = String(cfg.urlPrefix ?? 'global/en').replace(/^\/+|\/+$/g, '');
      const out = [];
      for (let from = 0; from < 2000; from += 100) {
        const res = await request(`${origin}/widgets`, {
          method: 'POST',
          headers: { 'user-agent': UA, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ lang: cfg.lang ?? 'en_global', country: cfg.country ?? 'global', ddoKey: 'refineSearch', pageName: 'search-results',
            siteType: 'external', jobs: true, counts: false, from, size: 100, keywords: '', selected_fields: cfg.selectedFields ?? {}, all_fields: [] }),
          redirect: 'error',
        });
        const rs = (await res.json()).refineSearch ?? {};
        const rows = rs.data?.jobs ?? [];
        for (const j of rows) {
          if (!j.jobId || !j.title) continue;
          const title = plain(String(j.title));
          out.push({
            title,
            url: `${origin}/${prefix}/job/${j.jobId}/${title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'job'}`,
            location: plain(String(j.location || j.cityStateCountry || [j.city, j.state, j.country].filter(Boolean).join(', '))),
            postedAt: isoDate(j.postedDate),
          });
        }
        if (!rows.length || from + 100 >= (rs.totalHits ?? 0)) break;
        await sleep(150);
      }
      return out;
    },
  },

  // Rippling: the board API lists {uuid, name, department, url, workLocation} without a description or date (no key needed);
  // the per-job call adds description {company, role} (HTML), workLocations, employmentType and createdOn.
  rippling: {
    detect: (u) => u.match(/ats\.rippling\.com\/([\w-]+)/)?.[1],
    async fetch(slug) {
      const d = await get(`https://api.rippling.com/platform/api/ats/v1/board/${slug}/jobs`);
      return (Array.isArray(d) ? d : d.items ?? []).map((j) => ripplingJob(j, slug));
    },
    async fetchDescription(job, slug) {
      const id = job.id ?? job.url.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
      if (id) {
        try {
          const text = ripplingDescription(await get(`https://api.rippling.com/platform/api/ats/v1/board/${slug}/jobs/${id}`));
          if (text) return text;
        } catch { /* the job page below */ }
      }
      return pageDescription(job);
    },
  },

  bamboohr: {
    detect: (u) => u.match(/([\w-]+)\.bamboohr\.com/)?.[1],
    async fetch(slug) {
      const d = await get(`https://${slug}.bamboohr.com/jobs/embed2.php`);
      const jobs = [];
      for (const dept of d.departments ?? []) {
        for (const pos of dept.positions ?? []) {
          jobs.push({
            title: pos.name?.trim() ?? '',
            url: pos.url ?? `https://${slug}.bamboohr.com/careers/${pos.id}`,
            location: pos.location ?? '',
            department: dept.label ?? '',
            postedAt: '',
          });
        }
      }
      return jobs;
    },
    detailSince: '2026-12-24',
    async fetchDescription(job) {
      const id = String(job.url).match(/^(https:\/\/[\w-]+\.bamboohr\.com)\/(?:careers|jobs\/view\.php\?id=)\/?(\d+)/);
      if (id) {   // the posting's own data; the page's meta tag holds only its opening sentence
        const o = (await detailGet(`${id[1]}/careers/${id[2]}/detail`)).result?.jobOpening;
        if (o?.description) return plain(o.description);
      }
      try {
        const html = await get(job.url, { json: false });
        const og = html.match(/<meta property="og:description" content="([\s\S]*?)"/i) ||
                   html.match(/<meta name="description" content="([\s\S]*?)"/i) ||
                   html.match(/<meta property="twitter:description" content="([\s\S]*?)"/i);
        return og ? plain(og[1]) : '';
      } catch {
        return '';
      }
    },
  },

  cailabs: {
    detect: (u) => (/cailabs\.com/.test(u) ? 'cailabs' : null),
    async fetch() {
      const html = await get('https://www.cailabs.com/fr/nos-offres-demploi/', { json: false });
      requireMarkup(html, /cailabs\.com/i, 'cailabs', 'cailabs.com page markup');
      const articles = [...html.matchAll(/<article[^>]*>([\s\S]*?)<\/article>/gi)];
      const jobs = [];
      for (const [, a] of articles) {
        const titleM = a.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
        const locM = a.match(/<span class="address">([\s\S]*?)<\/span>/i);
        const urlM = a.match(/href="([^"]+)"/i);
        if (titleM && urlM) {
          jobs.push({
            title: decode(titleM[1]).trim(),
            location: locM ? decode(locM[1]).trim() : 'France',
            url: urlM[1].trim(),
            department: 'Photonics / Laser Comms',
            postedAt: '',
          });
        }
      }
      return jobs;
    },
    async fetchDescription(job) {
      try {
        const html = await get(job.url, { json: false });
        const bodyM = html.match(/<div class="[^"]*(?:rich-text|description)[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
                      html.match(/<main[^>]*>([\s\S]*?)<\/main>/i) ||
                      html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
        return bodyM ? plain(bodyM[1]) : '';
      } catch {
        return '';
      }
    },
  },

  spacecapital: {
    detect: (u) => (/jobs\.spacecapital\.com/.test(u) ? '338' : null),
    async fetch(slug = '338', entry = {}) {
      const queries = entry.queries && entry.queries.length ? entry.queries : ['optical', 'laser', 'spacecraft', 'payload', 'cleanroom', 'thermal', 'cryogenic', 'satellite'];
      const seen = new Map();
      let answered = 0, last = null;   // queries that returned the expected job list (an empty one is a genuine empty board)
      for (const q of queries) {
        try {
          const res = await fetch(`https://api.getro.com/api/v2/collections/${slug}/search/jobs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
            body: JSON.stringify({ hitsPerPage: 30, page: 0, query: q }),
            signal: AbortSignal.timeout(15000),
          });
          if (!res.ok) continue;
          const data = await res.json();
          if (Array.isArray(data.results?.jobs)) answered++;
          for (const j of data.results?.jobs ?? []) {
            if (!seen.has(j.url)) {
              seen.set(j.url, {
                title: j.title?.trim() ?? '',
                company: j.organization?.name ? `${j.organization.name} (via Space Capital)` : 'Space Capital',
                url: j.url,
                location: j.locations?.join(' | ') || (j.searchable_locations?.[0] ?? ''),
                postedAt: j.created_at ? new Date(j.created_at * 1000).toISOString().slice(0, 10) : '',
                compensation: (j.compensation_amount_min_cents && j.compensation_amount_max_cents)
                  ? `$${Math.round(j.compensation_amount_min_cents / 100).toLocaleString()}–$${Math.round(j.compensation_amount_max_cents / 100).toLocaleString()}`
                  : undefined,
                orgMeta: j.organization?.name ? {
                  board: 'space-capital', id: String(j.organization.id ?? ''), name: j.organization.name,
                  industry_tags: j.organization.industry_tags ?? [], topics: j.organization.topics ?? [],
                  head_count: j.organization.head_count ?? null, stage: j.organization.stage ?? null,
                  seniority: j.seniority ?? '', work_mode: j.work_mode ?? '', skills: (j.skills ?? []).slice(0, 8),
                } : undefined,
              });
            }
          }
        } catch (e) { last = e; }
      }
      if (!answered) throw last instanceof PolicyError ? last : new Error('spacecapital: unexpected answer (no query returned the job list)');
      return [...seen.values()];
    },
    async fetchDescription(job) {
      for (const [name, p] of Object.entries(providers)) {
        if (name === 'spacecapital') continue;
        const slug = p.detect(job.url);
        if (slug && p.fetchDescription) {
          try {
            return await p.fetchDescription(job, slug);
          } catch {}
        }
      }
      return '';
    },
  },

  umantis: {
    detect: (u) => {
      const numMatch = u.match(/recruitingapp-(\d+)\.de\.umantis\.com/i)?.[1];
      if (numMatch) return numMatch;
      if (/career\.diehl\.com/i.test(u)) return 'career.diehl.com';
      if (/jobs\.facc\.com/i.test(u)) return 'jobs.facc.com';
      const m = u.match(/https?:\/\/(?:career\.diehl\.com|jobs\.facc\.com|[\w-]+\.umantis\.com)/i);
      return m ? u : null;
    },
    async fetch(slug, entry = {}) {
      const raw = slug || entry.slug || '5312';
      if (raw === 'career.diehl.com') return diehlPortal(entry);
      const isNum = /^\d+$/.test(raw);
      const base = isNum ? `https://recruitingapp-${raw}.de.umantis.com` : (raw.startsWith('http') ? raw.replace(/\/$/, '') : `https://${raw}`);
      const jobs = [];
      const seen = new Set();

      const pageUrls = isNum
        ? (p) => `${base}/Jobs/1?lang=ger&page=${p + 1}`
        : (p) => `${base}/Jobs/All?tc1152481=p${p + 1}`;   // custom-host umantis pages are 1-based: p0 and p1 are both page 1 (2 Dec: Diehl read 10 rows)

      for (let page = 0; page < PAGE_CAP; page++) {
        const url = pageUrls(page);
        let r;
        try {
          r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) });
        } catch (e) { if (page === 0) throw e; break; }
        if (!r.ok) { if (page === 0) throw new Error(`HTTP ${r.status} ${url}`); break; }
        const t = await r.text();
        if (page === 0) requireMarkup(t, /umantis|[/]Vacancies[/]|HSTable/i, 'umantis', 'Umantis page markup');

        const tableMatch = t.match(/<table[\s\S]*?<\/table>/i);
        if (tableMatch) {
          const rows = [...tableMatch[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => m[0]);
          if (rows.length <= 1) break;
          let found = 0;
          for (const row of rows.slice(1)) {
            const href = row.match(/href=["'](\/Vacancies\/\d+\/Description\/\d+)["']/i)?.[1];
            if (!href) continue;
            const fullUrl = `${base}${href}`;
            if (seen.has(fullUrl)) continue;
            seen.add(fullUrl);
            found++;

            const text = decode(row.replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
            const dateMatch = text.match(/Online seit:\s*(\d{2})\.(\d{2})\.(\d{4})/);
            const postedAt = dateMatch ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}` : '';

            const titleM = row.match(/class=["']HSTableLinkSubTitle["'][^>]*>([\s\S]*?)<\/a>/i) ||
                           row.match(/<h3[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
            let title = titleM ? plain(titleM[1]) : '';
            if (!title) {
              const tm = text.match(/Online seit:\s*\d{2}\.\d{2}\.\d{4}\s+(.*?)\s*\|\s*Stellennummer/i);
              if (tm) title = tm ? tm[1].trim() : '';
            }

            const locMatch = row.match(/icon-umantis-icon-404[^>]*><\/i><\/span><span class="column-value"[^>]*>([\s\S]*?)<\/span>/i) ||
                             text.match(/Unternehmensbereich:[^|]+\|\s*([^|]+)\s*\|/i);
            const loc = locMatch ? plain(locMatch[1]) : (/facc/i.test(base) ? 'Austria' : 'Germany');

            if (entry.filter_text && !new RegExp(entry.filter_text, 'i').test(text)) continue;
            if (title) {
              jobs.push({
                title,
                url: fullUrl,
                location: loc,
                postedAt,
                description: text,
              });
            }
          }
          if (!found) break;
        } else {
          const matches = [...t.matchAll(/<a[^>]+href="([^"]*\/Vacancies\/(\d+)\/Description\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)];
          if (!matches.length) break;
          let fresh = 0;
          for (const m of matches) {
            const rawUrl = m[1];
            const fullUrl = rawUrl.startsWith('http') ? rawUrl : `${base}${rawUrl}`;
            if (seen.has(fullUrl)) continue;
            seen.add(fullUrl);
            fresh++;
            const title = plain(decode(m[3]));
            if (!title) continue;
            jobs.push({
              title,
              url: fullUrl,
              location: isNum ? 'Seefeld / Inning / Bavaria / Germany' : 'Germany',
              postedAt: '',
            });
          }
          if (!fresh) break;
        }
      }
      return jobs;
    },
    async fetchDescription(job) {
      if (job.url?.startsWith(DIEHL)) return pageDescription(job);
      return job.description ?? '';
    },
  },

  // SAP SuccessFactors: Recruiting Marketing (RMK) HTML tiles, RSS feeds, or Career Site Builder JSON API.
  // Used by Hensoldt, Rohde & Schwarz, MTU Aero Engines, and German industrial heavyweights.
  successfactors: {
    // Detail page description is preferred; the RSS <description> is the fallback used only when
    // the page yields nothing (JS-rendered shell, missing itemprop, etc.).
    async fetchDescription(job) {
      const page = await pageDescription(job);
      if (page) return page;
      return job.description ?? '';
    },

    detect: (u) => {
      if (/jobs\.hensoldt\.net/i.test(u)) return 'jobs.hensoldt.net';
      if (/jobs\.rohde-schwarz\.com/i.test(u)) return 'jobs.rohde-schwarz.com';
      if (/jobs\.esa\.int/i.test(u)) return 'jobs.esa.int';
      if (/jobs\.knds\.de/i.test(u)) return 'jobs.knds.de';
      if (/jobs\.frequentis\.com/i.test(u)) return 'jobs.frequentis.com';
      if (/jobs\.avl\.com/i.test(u)) return 'jobs.avl.com';
      if (/careers\.vatvalve\.com/i.test(u)) return 'careers.vatvalve.com';
      if (/jobs\.webasto\.com/i.test(u)) return 'jobs.webasto.com';
      if (/jobs\.bmwgroup\.com/i.test(u)) return 'jobs.bmwgroup.com';
      const sap = u.match(/^https?:\/\/([a-z0-9-]+\.jobs\.hr\.cloud\.sap)(?:[/:?#]|$)/i);
      if (sap) return sap[1];   // SAP SuccessFactors cloud hosting: anchored tenant subdomain (bare jobs.hr.cloud.sap is not a board)
      const rmk = u.match(/^https?:\/\/([\w.-]+)\/(?:[\w-]+\/)?job\/[^/]+\/\d{7,}\/?(?:[?#].*)?$/i);
      if (rmk && !/\.(?:greenhouse|lever|ashbyhq|workable)\./i.test(rmk[1])) return rmk[1];
      const m = u.match(/https?:\/\/([^/]+)\/(?:tile-search-results|careers|jobsearch|search)\/?/i);
      if (m && /successfactors|jobs2web/i.test(u)) return m[1];
      return null;
    },
    async fetch(slug, entry = {}) {
      const origin = entry.api || (slug.startsWith('http') ? new URL(slug).origin : `https://${slug}`);
      const jobs = [];
      const seen = new Set();
      let tilesBroke = false;   // the tile walk failed after some pages: what C and D do not complete is a partial answer, not the whole board

      // Strategy A: If an RSS feed exists (e.g. Rohde & Schwarz, Frequentis /SearchJobs/feed/)
      const feedCandidates = entry.feed_url
        ? [entry.feed_url]
        : [
            `${origin}/careers/SearchJobs/feed/?jobRecordsPerPage=200`,
            `${origin}/en_US/careers/SearchJobs/feed/?jobRecordsPerPage=200`,
          ];
      for (const feedUrl of feedCandidates) {
        try {
          const xml = await get(feedUrl, { json: false, timeoutMs: 15000 });
          if (xml && xml.includes('<rss') && xml.includes('<item>')) {
            for (const item of xml.split(/<item>/i).slice(1)) {
              const title = tag(item, 'title');
              const link = tag(item, 'link') || tag(item, 'guid');
              const pub = tag(item, 'pubDate');
              const loc = tag(item, 'dc:coverage');
              const rawDesc = tag(item, 'description');
              const description = rawDesc ? plain(decode(rawDesc)) : '';
              if (title && link && !seen.has(link)) {
                seen.add(link);
                jobs.push({
                  title: plain(title),
                  url: link.trim(),
                  location: loc ? plain(loc) : '',
                  postedAt: pub ? isoDate(pub) : '',
                  description,
                });
              }
            }
            if (jobs.length) return jobs;
          }
        } catch {}
      }

      // Strategy B: RMK tile-search-results HTML fragment (e.g. Hensoldt, AVL), 25 tiles a page. A page without a tile ends the
      // strategy: jobs.bmwgroup.com answers with a bare "<!DOCTYPE html>" (16 bytes, 2026-11-01), which is no listing.
      try {
        let startrow = 0;
        // entry.max_pages (opt-in, default PAGE_CAP): page cap of the tile walk, 25 tiles a page. Hitting it is a partial answer (marked incomplete,
        // nothing is marked gone for the roles past it). The biggest SuccessFactors board here has 623 roles (2026-11-21), so no entry needs it yet.
        const sfPages = Number(entry.max_pages) > 0 ? Number(entry.max_pages) : PAGE_CAP;
        let sfCapped = false;
        for (let p = 0; p < Math.min(PAGE_CAP, sfPages); p++) {
          if (p === sfPages - 1 && Number(entry.max_pages) > 0) sfCapped = true;
          const page = successfactorsTileJobs(await get(`${origin}/tile-search-results/?startrow=${startrow}`, { json: false, timeoutMs: 15000 }), origin);
          if (!page.length) break;
          const before = seen.size;
          for (const j of page) if (j && !seen.has(j.url)) { seen.add(j.url); jobs.push(j); }
          if (seen.size === before) break;   // a page without new tiles: past the end
          startrow += page.length;
          await new Promise((r) => setTimeout(r, 200));
        }
        if (jobs.length) return sfCapped ? markIncomplete(jobs, 0, `page cap ${sfPages} reached`) : jobs;
      } catch { if (jobs.length) tilesBroke = true; }

      // Strategy C: Career Site Builder (CSB) unified JSON search (e.g. MTU Aero Engines, BMW Group)
      try {
        const locales = ['de_DE', 'en_US', 'en_GB'];
        const locQuery = entry.location_query ?? entry.location ?? '';
        for (const loc of locales) {
          for (let pageNumber = 0; pageNumber < PAGE_CAP; pageNumber++) {
            const res = await fetch(`${origin}/services/recruiting/v1/jobs`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'user-agent': BROWSER_UA,
                accept: 'application/json',
              },
              body: JSON.stringify({ keywords: '', locale: loc, location: locQuery, pageNumber, sortBy: 'recent' }),
              signal: AbortSignal.timeout(15000),
            });
            if (!res.ok) break;
            const data = await res.json();
            const list = data.jobSearchResult ?? [];
            if (!list.length) break;
            const before = seen.size;
            for (const item of list) {
              const resp = item.response ?? {};
              if (!resp.id) continue;
              const title = resp.unifiedStandardTitle || '';
              const urlTitle = resp.unifiedUrlTitle || '';
              const url = `${origin}/job/${urlTitle}/${resp.id}-${loc}/`;
              if (seen.has(resp.id)) continue;
              seen.add(resp.id);
              const locShort = (resp.jobLocationShort ?? []).map((l) => plain(l).replace(/<br\s*\/?>/gi, ' ').trim()).filter(Boolean).join(', ');
              const locCoords = resp.jobLocationShortWithCoordinates?.[0]?.value ? plain(resp.jobLocationShortWithCoordinates[0].value).replace(/<br\s*\/?>/gi, ' ').trim() : '';
              const location = locShort || locCoords || locQuery || resp.city || resp.location || '';
              jobs.push({
                title: plain(title),
                url,
                location,
                postedAt: resp.unifiedStandardStart ? isoDate(resp.unifiedStandardStart) : '',
              });
            }
            if (data.totalJobs && seen.size >= data.totalJobs) break;
            if (seen.size === before) break;   // a page without new postings: past the end
            await new Promise((r) => setTimeout(r, 150));
          }
          if (jobs.length) break;
        }
        if (jobs.length) return tilesBroke ? markIncomplete(jobs, 0, 'tile walk failed part-way') : jobs;
      } catch {}

      // Strategy D: the site's sitemap.xml lists every job page (jobs.bmwgroup.com: 762 <url>s with lastmod, 2026-11-01). The
      // sitemap provider reads those pages' JobPosting markup (JSON-LD or microdata), cached by lastmod, so after the first cycle this
      // costs one page fetch per new or changed posting.
      try {
        const fromSitemap = await providers.sitemap.fetch(`${origin}/sitemap.xml`, { url_pattern: '/job/', max_jobs: entry.max_jobs, timeout_ms: entry.timeout_ms });
        if (fromSitemap.length) return fromSitemap;
      } catch {}

      // Nothing listed anywhere: a failed board (crawl.mjs records the error and counts it against the board's health), never an
      // employer with no openings, which would mark every stored posting gone.
      throw new Error(`no job listing at ${origin}: RSS feed, tile search, CSB search and sitemap all empty`);
    },
  },

  // Thyssenkrupp Marine Systems (TKMS): Naval defense / submarine & surface vessel technology.
  tkms: {
    detect: (u) => (/jobs\.tkmsgroup\.com/i.test(u) ? 'tkms' : null),
    async fetch() {
      const out = [], seen = new Set();
      for (let page = 0; page < PAGE_CAP; page++) {
        const before = seen.size;
        const res = await fetch('https://jobs.tkmsgroup.com/api/filter/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': UA },
          body: JSON.stringify({ searchQuery: '', filter: {}, subclient: 'tkms', locale: 'en', page }),
        });
        if (!res.ok) { if (page === 0) throw new Error(`HTTP ${res.status} tkms`); break; }
        const data = await res.json();
        const list = data.jobs ?? [];
        if (!list.length) break;
        for (const item of list) {
          const d = item.data ?? {};
          if (!d.id || seen.has(d.id)) continue;
          seen.add(d.id);
          const slug = (d.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
          const url = `https://jobs.tkmsgroup.com/en/job/${slug}/${d.id}`;
          const loc = [d.city, d.country].filter(Boolean).join(', ');
          out.push({
            title: d.title ?? '',
            url,
            location: loc,
            department: d.functionalArea ?? '',
            postedAt: isoDate(d.postingDate),
          });
        }
        if (data.nextPage === null || data.nextPage === undefined || seen.size === before) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return out;
    },
  },

  // BWI GmbH: IT system house of the German Federal Armed Forces (Bundeswehr).
  bwi: {
    detect: (u) => (/bwi\.de/i.test(u) ? 'bwi' : null),
    async fetch() {
      const html = await get('https://www.bwi.de/karriere/stellenangebote', { json: false });
      requireMarkup(html, /bwi\.de\//i, 'bwi', 'bwi.de page markup');
      const ldMatches = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
      const out = [];
      let parsed = 0, lastErr = null;
      for (const m of ldMatches) {
        try {
          const data = JSON.parse(m[1]);
          parsed++;
          const list = data.mainEntity?.itemListElement ?? [];
          for (const item of list) {
            const url = item.url;
            if (!url) continue;
            const slug = url.split('/').filter(Boolean).pop() || '';
            const title = slug
              .replace(/-m-w-d$/i, ' (m/w/d)')
              .replace(/-w-m-d$/i, ' (w/m/d)')
              .replace(/-/g, ' ')
              .replace(/\b\w/g, (c) => c.toUpperCase());
            out.push({
              title,
              url,
              location: 'Germany',
              postedAt: '',
            });
          }
        } catch (e) { lastErr = e; }
      }
      if (ldMatches.length && !parsed && lastErr) throw lastErr;
      return out;
    },
  },

  // Dassault Systèmes / Dassault Aviation: Public Exalead card search API for careers.
  dassault: {
    detect: (u) => (/3ds\.com/i.test(u) ? 'dassault' : null),
    async fetch() {
      // every page until the search runs dry (was a fixed 500 cards, so the board always answered exactly 500 and looked complete);
      // DASSAULT_MAX_PAGES is a safety stop, and reaching it is a partial answer
      const out = [], seen = new Set();
      let ended = false;
      for (let offset = 0, page = 0; page < DASSAULT_MAX_PAGES; offset += 10, page++) {
        const url = `https://www.3ds.com/apisearch/card_search_api?lang=en&r=f/card_content_type/career&r=f/card_content_categories_facet/cards%20language/en&start=${offset}`;
        const xml = await get(url, { json: false, timeoutMs: 15000 });
        requireMarkup(xml, /<(?:\?xml|Answer|Hits?)\b/, 'dassault', 'Exalead search answer');
        const hits = xml.split(/<Hit /).slice(1);
        if (!hits.length) { ended = true; break; }
        let fresh = 0;
        for (const h of hits) {
          const title = h.match(/<Meta name="content_title"[^>]*>\s*<MetaString[^>]*>([\s\S]*?)<\/MetaString>/i)?.[1];
          const link = h.match(/<Meta name="content_cta_1_url"[^>]*>\s*<MetaString[^>]*>([\s\S]*?)<\/MetaString>/i)?.[1];
          const cats = h.match(/<Meta name="content_categories"[^>]*>\s*<MetaString[^>]*>([\s\S]*?)<\/MetaString>/i)?.[1] || '';
          const city = cats.match(/City\/([^\/]+?)(?=\s+[A-Z][a-z]+\/|$)/)?.[1]?.trim() || '';
          const country = cats.match(/Country\/([^\/]+?)(?=\s+[A-Z][a-z]+\/|$)/)?.[1]?.trim() || '';
          if (title && link) {
            const fullUrl = link.startsWith('http') ? link : `https://www.3ds.com${link}`;
            if (!seen.has(fullUrl)) {
              seen.add(fullUrl);
              fresh++;
              out.push({
                title: plain(title),
                url: fullUrl,
                location: [city, country].filter(Boolean).join(', '),
                postedAt: '',
              });
            }
          }
        }
        if (!fresh) { ended = true; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!ended) markIncomplete(out, 0, `page stop: ${DASSAULT_MAX_PAGES} pages read`);
      return out;
    },
  },

  // Breezy HR: public JSON feed per tenant board.
  breezy: {
    detect: (u) => {
      const m = u.match(/([a-z0-9-]+)\.breezy\.hr/i);
      return m && !['api', 'app', 'www'].includes(m[1]) ? m[1] : null;
    },
    async fetch(slug) {
      const data = await get(`https://${slug}.breezy.hr/json`);
      return (Array.isArray(data) ? data : []).map((j) => ({
        title: j.name ?? '',
        url: j.url ?? `https://${slug}.breezy.hr/p/${j._id}`,
        location: [j.location?.city, j.location?.country?.name].filter(Boolean).join(', '),
        department: j.department ?? '',
        postedAt: isoDate(j.published_date),
      }));
    },
  },

  // Pinpoint HQ: public postings.json per tenant board.
  pinpoint: {
    detect: (u) => {
      const m = u.match(/([a-z0-9-]+)\.pinpointhq\.com/i);
      return m && !['app', 'www', 'api'].includes(m[1]) ? m[1] : null;
    },
    async fetch(slug) {
      const data = await get(`https://${slug}.pinpointhq.com/postings.json`);
      return (data.data ?? []).map((j) => ({
        title: j.title ?? '',
        url: j.url ?? '',
        location: [j.location?.city, j.location?.country].filter(Boolean).join(', '),
        department: j.job?.department ?? '',
        postedAt: isoDate(j.created_at),
      }));
    },
  },

  // Avature: parses public server-rendered job list at /SearchJobs?jobOffset=N
  avature: {
    detailSince: '2026-12-24',
    // The posting is a list of labelled fields (article__content__view__field); the page around them is menu, imprint and contact.
    async fetchDescription(job) {
      const html = (await detailGet(job.url, { json: false })).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
      const out = [];
      for (const part of html.split(/<div[^>]*class="[^"]*article__content__view__field(?![\w-])[^"]*"[^>]*>/).slice(1)) {
        const label = plain(part.match(/view__field__label[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? ''), at = part.search(/view__field__value/);
        if (at < 0) continue;
        const value = plain(`<${part.slice(at).replace(/^[^>]*>/, 'div>')}`.split(/<\/article>|<footer|class="[^"]*section--(?:footer|banner)/)[0]);
        if (value && !/^(?:contact$|lead recruiter|job posting video)/i.test(label)) out.push(value.length < 60 && label ? `${label}: ${value}` : `${label && !/posting title|internal/i.test(label) ? `${label}\n` : ''}${value}`);
      }
      return out.join('\n\n');
    },
    detect: (u) => {
      if (/avature\.net/i.test(u)) return new URL(u).origin;
      if (/jobs\.rohde-schwarz\.com/i.test(u)) return 'https://jobs.rohde-schwarz.com';
      return null;
    },
    async fetch(slug, entry = {}) {
      const origin = entry.api || (slug?.startsWith('http') ? slug : 'https://jobs.rohde-schwarz.com');
      const searchPath = /\/SearchJobs\b/i.test(origin) ? '' : (origin.includes('/careers') ? '/SearchJobs' : '/en_US/careers/SearchJobs');
      const searchUrl = `${origin.replace(/\/+$/, '')}${searchPath}`;
      const out = [], seen = new Set();
      let ended = false;   // every page until the list runs dry (was a fixed 300); the safety stop is a partial answer
      for (let offset = 0, page = 0; page < RS_MAX_PAGES; offset += 6, page++) {
        const url = `${searchUrl}?jobOffset=${offset}`;
        const html = await get(url, { json: false, timeoutMs: 15000 });
        requireMarkup(html, /avature|SearchJobs/i, 'avature', 'Avature search page markup');
        const matches = [...html.matchAll(/<a[^>]+href="([^"]*JobDetail\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)];
        if (!matches.length) { ended = true; break; }
        let fresh = 0;
        for (const m of matches) {
          const rawUrl = m[1];
          const fullUrl = rawUrl.startsWith('http') ? rawUrl : `${new URL(searchUrl).origin}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
          if (seen.has(fullUrl)) continue;
          seen.add(fullUrl);
          fresh++;
          const title = decode(plain(m[2]));
          out.push({
            title,
            url: fullUrl,
            location: 'Germany / Global',
            postedAt: '',
          });
        }
        if (!fresh) { ended = true; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!ended) markIncomplete(out, 0, `page stop: ${RS_MAX_PAGES} pages read`);
      return out;
    },
  },

  // Oracle Cloud HCM Candidate Experience (ORC CE) REST API
  oraclecloud: {
    detect: (u) => {
      const m = u.match(/(https?:\/\/[a-z0-9_.-]+\.oraclecloud\.com)[^\s]*\/sites\/([a-zA-Z0-9_-]+)/i);
      return m ? `${m[1]}|${m[2]}` : null;
    },
    async fetch(slug, entry = {}) {
      const raw = slug || entry.slug || '';
      let origin, site;
      if (raw.includes('|')) {
        [origin, site] = raw.split('|');
      } else {
        const u = raw.startsWith('http') ? new URL(raw) : null;
        origin = u ? u.origin : (entry.api || raw);
        site = (raw.match(/\/sites\/([a-zA-Z0-9_-]+)/)?.[1]) || entry.site || 'CX_1';
      }
      const out = [];
      const seen = new Set();
      // Finite ceiling: offset steps of 200 up to 5000 (26 pages); the walk also stops on an empty or short page or at the stated total.
      for (let offset = 0; offset <= 5000; offset += 200) {
        // entry.oracle_keyword: the site's own keyword search (title, place), for one country or site of a large tenant (Honeywell
        // Aerospace: 854 rows, the Brno ones are a keyword away)
        const kw = entry.oracle_keyword ? `,keyword=${encodeURIComponent(String(entry.oracle_keyword)).replace(/,/g, '%2C')}` : '';
        const finder = `findReqs;siteNumber=${site},limit=200,offset=${offset}${kw}`;
        const url = `${origin.replace(/\/+$/, '')}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?finder=${finder}&expand=requisitionList`;
        let json;
        try {
          json = await get(url, { json: true, timeoutMs: 15000 });
        } catch (e) {
          if (offset === 0) throw new Error(`oraclecloud: unexpected answer (not the requisitions JSON: ${e.message})`);
          break;
        }
        if (offset === 0 && !Array.isArray(json?.items)) throw new Error('oraclecloud: unexpected answer (no items array)');
        const reqs = json.items?.[0]?.requisitionList || [];
        if (!reqs.length) break;
        for (const item of reqs) {
          if (!item.Title || !item.Id || seen.has(item.Id)) continue;
          seen.add(item.Id);
          const jobUrl = `${origin.replace(/\/+$/, '')}/hcmUI/CandidateExperience/en/sites/${site}/requisitions/preview/${item.Id}/`;
          out.push({
            title: plain(item.Title),
            url: jobUrl,
            location: item.PrimaryLocation || 'UAE / Global',
            postedAt: item.PostedDate || '',
          });
        }
        if (reqs.length < 200) break;
        const totalJobs = Number(json.items?.[0]?.TotalJobsCount);
        if (Number.isFinite(totalJobs) && totalJobs > 0 && seen.size >= totalJobs) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return out;
    },
    // The requisition list carries no description and the job page is a JavaScript shell (pageDescription reads nothing from it):
    // the text comes from the details resource of the same REST API, one request per role.
    async fetchDescription(job, slug) {
      const url = oracleDetailUrl(job.url, slug);
      if (!url) return '';
      try { return oracleDescriptionOf(await get(url, { json: true, timeoutMs: 15000 })); } catch { return ''; }
    },
  },

  // MBDA Deutschland: WordPress admin-ajax endpoint for job listings
  mbda: {
    detect: (u) => /mbda-careers\.de/i.test(u) ? 'mbda' : null,
    async fetch(_slug, entry = {}) {
      const ajaxUrl = 'https://www.mbda-careers.de/wp/wp-admin/admin-ajax.php';
      const out = [], seen = new Set();
      for (let page = 1; page <= PAGE_CAP; page++) {
        const body = new URLSearchParams({ action: 'load_job_results', page: String(page) });
        const res = await fetch(ajaxUrl, {
          method: 'POST',
          headers: {
            'user-agent': UA,
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'x-requested-with': 'XMLHttpRequest'
          },
          body: body.toString(),
          signal: AbortSignal.timeout(15000)
        });
        if (!res.ok) { if (page === 1) throw new Error(`HTTP ${res.status} mbda`); break; }
        const data = await res.json();
        if (!data?.html) break;
        // One block per role: title (h3), the specialty line under it, then reference id and site in the result columns. The specialty
        // is part of the title on the employer's own pages ("Senior Systems Engineer (w/m/d) Produktsicherheit und -zuverlässigkeit"),
        // so it is kept, and each role carries its own site instead of one fixed place.
        const blocks = data.html.split('<div class="single-result"').slice(1);
        if (!blocks.length) break;
        let fresh = 0;
        for (const blk of blocks) {
          const link = blk.match(/href="([^"]*\/stellen\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
          if (!link) continue;
          const fullUrl = link[1].startsWith('http') ? link[1] : `https://www.mbda-careers.de${link[1]}`;
          if (seen.has(fullUrl)) continue;
          seen.add(fullUrl);
          fresh++;
          const specialty = plain(blk.match(/result-secondary-text">([\s\S]*?)<\/div>/i)?.[1] ?? '');
          const cols = [...blk.matchAll(/class="result-text">([\s\S]*?)<\/div>/gi)].map((m) => plain(m[1]));
          const title = plain(link[2]);
          out.push({
            title: specialty && !title.toLowerCase().includes(specialty.toLowerCase()) ? `${title} ${specialty}` : title,
            url: fullUrl,
            location: cols[1] ? `${cols[1].replace(/\bam lnn\b/, 'am Inn')} / Germany` : 'Germany',   // the source misspells Aschau am Inn with a lower-case L
            postedAt: '',
            meta: metaOf({ departments: [specialty], req: cols[0] }),
          });
        }
        if (!fresh || (data.paging && page >= (data.paging.totalPages || 1))) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return out;
    },
  },

  // Lucca Software Careers widget: used by Atmos Space Cargo
  lucca: {
    detect: (u) => u.match(/jobs\.world\.luccasoftware\.com\/([a-zA-Z0-9_-]+)/i)?.[1],
    async fetch(slug, entry = {}) {
      const origin = 'https://jobs.world.luccasoftware.com';
      const s = slug || entry.slug || 'atmos-space-cargo';
      const url = `${origin}/${s}`;
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /class="jobBoard[ "]/, 'lucca', 'Lucca job board markup');
      const matches = [...html.matchAll(/<a[^>]+href="(\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
      const out = [], seen = new Set();
      for (const m of matches) {
        if (!m[1].startsWith(`/${s}/`)) continue;
        const fullUrl = `${origin}${m[1]}`;
        if (seen.has(fullUrl)) continue;
        seen.add(fullUrl);
        const title = decode(plain(m[2]));
        if (!title) continue;
        out.push({
          title,
          url: fullUrl,
          location: 'Munich / Bavaria / Germany',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Onlyfy / Prescreen ATS: Next.js server-rendered jobsData array
  onlyfy: {
    detailSince: '2026-12-24',
    async fetchDescription(job) {   // the whole advert stands in the page's description tag (the visible part is drawn by script)
      const html = await detailGet(job.url, { json: false });
      const tags = [...html.matchAll(/<meta (?:property|name)="(?:og:|twitter:)?description" content="([^"]*)"/gi)].map((m) => plain(decode(m[1])));
      return tags.sort((a, b) => b.length - a.length)[0] ?? '';
    },
    detect: (u) => u.match(/([\w-]+)\.onlyfy\.jobs/i)?.[1],
    async fetch(slug, entry = {}) {
      const tenant = slug || entry.slug;
      const out = [], seen = new Set();
      for (let page = 1; page <= PAGE_CAP; page++) {
        const url = `https://${tenant}.onlyfy.jobs/en?page=${page}`;
        const html = await get(url, { json: false, timeoutMs: 15000 });
        requireMarkup(html, /onlyfy/i, 'onlyfy', 'Onlyfy page markup');
        const m = html.match(/\\"jobsData\\":(\{(?:(?!\\"meta\\":).)*\\"meta\\":\{.*?\}\})/);
        if (!m) break;
        let parsed;
        try {
          parsed = JSON.parse(m[1].replace(/\\"/g, '"'));
        } catch {
          break;
        }
        const jobs = parsed.data || [];
        if (!jobs.length) break;
        let fresh = 0;
        for (const j of jobs) {
          if (!j.title || !j.jobAdUrl || seen.has(j.jobAdUrl)) continue;
          seen.add(j.jobAdUrl);
          fresh++;
          out.push({
            title: plain(j.title),
            url: j.jobAdUrl,
            location: j.cityName || 'Germany / Global',
            postedAt: (j.publishedAt || '').split('T')[0],
          });
        }
        if (!fresh || page >= (parsed.meta?.totalPages || 1)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return out;
    },
  },

  // ReachMee (Nordic ATS, 159 of the profiler's unreadable holdouts on 2026-11-06): a career page embeds
  // https://webNNN.reachmee.com/ext/<installation>/<customer>/main?site=<n>&validator=<v>&lang=<xx>; the validator is a public embed
  // parameter (the same for every visitor) without which the page answers 404. The list page is server-rendered: a table whose header
  // ids name the columns (col-1 title, col-9 place, col-6 application deadline, others department / business area) and whose rows
  // link /ext/<inst>/<cust>/job?...&job_id=<n>. The job page holds the ad in .jobad-body (lazy description). Measured on Andøya
  // Space (I010/2575) on 2026-11-07. slug = the main URL as embedded (rmpage/rmjob parameters are dropped).
  reachmee: {
    detect: (u) => {
      const attract = String(u).match(/^https?:\/\/([a-z0-9-]+\.attract\.reachmee\.com)(?:[/:?#]|$)/i);
      if (attract) return attract[1].toLowerCase();   // Attract board host; fetch() resolves its embedded ext link
      const m = String(u).match(/https?:\/\/web\d+\.reachmee\.com\/ext\/I\d+\/\d+\/main\?[^"'<>\s]*validator=[^"'<>\s&]+[^"'<>\s]*/i);
      return m ? m[0].replace(/&amp;|&#0?38;/g, '&').replace(/&rm(page|job)=[^&]*/g, '') : null;
    },
    async fetch(slug) {
      let target = slug;
      const host = String(slug).replace(/^https?:\/\//i, '').split('/')[0];
      if (/\.attract\.reachmee\.com$/i.test(host)) {
        // An Attract board's /jobs page embeds the tenant's ext profile link (webNNN…/ext/I…/…/profile?site=…&validator=…);
        // the same validator serves /main, which is the list page the parser below reads.
        const board = await get(`https://${host}/jobs`, { json: false, timeoutMs: 25000 });
        const m = board.match(/https?:\/\/web\d+\.reachmee\.com\/ext\/I\d+\/\d+\/(?:profile|main)\?[^"'<>\s]+/i);
        if (!m) throw new Error(`reachmee: no ext jobs link on https://${host}/jobs (markup drift?)`);
        target = m[0].replace(/&amp;|&#0?38;/g, '&').replace(/\/(?:profile|main)\?/, '/main?');
      }
      const u = new URL(String(target).replace(/&amp;/g, '&'));
      if (!/^web\d+\.reachmee\.com$/i.test(u.hostname) || !/\/ext\/I\d+\/\d+\/main$/i.test(u.pathname) || !u.searchParams.get('validator')) throw new Error(`reachmee: bad slug "${slug}"`);
      u.searchParams.delete('rmpage'); u.searchParams.delete('rmjob');
      const html = await get(u.href, { json: false, timeoutMs: 25000 });
      requireMarkup(html, /reachmee|jobsTable/i, 'reachmee', 'ReachMee page markup');
      return reachmeeRows(html, u.origin);
    },
    async fetchDescription(job) {
      const html = await get(job.url, { json: false, timeoutMs: 25000 });
      const body = html.match(/<div[^>]+class="[^"]*jobad-body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i)?.[1] ?? html.match(/class="[^"]*jobad-body[^"]*"[^>]*>([\s\S]*)/i)?.[1] ?? '';
      return plain(body);
    },
  },

  // BITE (b-ite.com, German mid-market ATS "Bewerbermanager"): a career page embeds the jobs-api loader with
  // data-bite-jobs-api-listing="<customer>:<listing>". The listing definition cs-assets.b-ite.com/<customer>/jobs-api/<listing>.min.js
  // carries the public API key; POST jobs.b-ite.com/api/v1/postings/search (Content-Type application/json;charset=utf-8, exactly:
  // without the charset the API answers 406) returns jobPostings (id, title, url on the tenant's career domain, address, startsOn,
  // employer.name) with page {offset, total}. No description in the list: the posting page carries JSON-LD (lazy JD). Reverse-engineered
  // from the loader (api-v5.min.js) on 2026-11-06, first tenant Vincorion; the posting pages are robots-allowed (Disallow only */apply).
  // slug = "<customer>:<listing>" (e.g. vincorion-jenoptik-advanced-systems:internet) or the listing's full cs-assets URL.
  bite: {
    detect: (u) => u.match(/data-bite-jobs-api-listing="([\w.-]+:[\w-]+)"/)?.[1] ?? u.match(/cs-assets\.b-ite\.com\/([\w.-]+)\/jobs-api\/([\w-]+)(?:\.min)?\.js/)?.slice(1, 3).join(':') ?? null,
    async fetch(slug) {
      const [customer, listing = 'internet'] = String(slug).split(':');
      if (!/^[\w.-]+$/.test(customer) || !/^[\w-]+$/.test(listing)) throw new Error(`bite: bad slug "${slug}"`);
      const def = await get(`https://cs-assets.b-ite.com/${customer}/jobs-api/${listing}.min.js`, { json: false });
      const key = def.match(/\bkey\s*:\s*["']([A-Za-z0-9_-]{16,})["']/)?.[1];
      if (!key) throw new Error(`bite: no API key in the listing definition of ${slug}`);
      const out = [];
      for (let offset = 0, total = Infinity, page = 0; offset < total && page < PAGE_CAP; page++) {
        const res = await request('https://jobs.b-ite.com/api/v1/postings/search', {
          method: 'POST',
          headers: { 'user-agent': UA, accept: 'application/json', 'content-type': 'application/json;charset=utf-8', 'Bite-JobsApi-Client': 'v5-20230925-9df79de' },
          body: JSON.stringify({ key, filter: {}, limit: 100, offset }),
        }, { timeoutMs: 25000 });
        const d = await res.json();
        const rows = d.jobPostings ?? [];
        total = Number(d.page?.total ?? rows.length);
        for (const p of rows) {
          const a = p.address ?? {};
          out.push({
            title: decode(String(p.title ?? '')).trim(),
            url: p.url || `https://jobs.b-ite.com/jobposting/${p.id}`,
            location: [a.city, a.country ? String(a.country).toUpperCase() : ''].filter(Boolean).join(', '),
            postedAt: isoDate(p.startsOn || p.activatedOn || p.createdOn || ''),
            company: p.employer?.name || undefined,
            employmentType: [].concat(p.employmentType ?? []).join(', ') || undefined,
          });
        }
        if (!rows.length) break;
        offset += rows.length;
        await sleep(200);
      }
      return out;
    },
  },

  // Lufthansa Group careers (www.lufthansagroup.careers, an Angular front end by milch & zucker). The site reads its postings from the
  // public search API https://api-apply.lufthansagroup.careers/search/?data=<JSON> (USAJOBS-shaped: SearchResult.SearchResultItems[].
  // MatchedObjectDescriptor), no key or login; its robots.txt is absent (404) and apply.lufthansagroup.careers/robots.txt has no Disallow.
  // Request: {SearchParameters:{FirstItem (1-based), CountItem, Sort:[{Criterion:'PublicationStartDate',Direction:'DESC'}],
  // MatchedObjectDescriptor:[]}, SearchCriteria:[], LanguageCode:'DE'}; SearchResultCountAll is the total. Measured 2026-12-02: 366 postings
  // Group-wide in 4 pages of 100. One shared board for the whole Group: entry.org_ids (ParentOrganization ids, e.g. 772 = Lufthansa
  // Technik AG) and/or entry.org_filter (regex on the company name) and entry.countries (ISO codes of any posting location) pick the
  // postings, so several entries (Technik, Aviation Training, ...) read the same API. The list has no description: the detail page
  // (PositionURI) carries a JobPosting JSON-LD whose description is entity-escaped HTML. slug is unused ('lh').
  lufthansagroup: {
    detect: (u) => (/lufthansagroup\.careers/i.test(u) ? 'lh' : null),
    async fetch(_slug, entry = {}) {
      const ids = new Set([].concat(entry.org_ids ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean));
      const orgPat = entry.org_filter ? new RegExp(entry.org_filter, 'i') : null;
      const countries = new Set([].concat(entry.countries ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim().toUpperCase()).filter(Boolean));
      const out = [], seen = new Set();
      const raw = new Set();   // every posting id the API listed (before the entry's filters)
      let total = Infinity;
      for (let first = 1, page = 0; first <= total && page < PAGE_CAP; page++) {
        const data = JSON.stringify({
          SearchParameters: { FirstItem: first, CountItem: 100, Sort: [{ Criterion: 'PublicationStartDate', Direction: 'DESC' }], MatchedObjectDescriptor: [] },
          SearchCriteria: [], LanguageCode: 'DE',
        });
        const d = await get(`https://api-apply.lufthansagroup.careers/search/?data=${encodeURIComponent(data)}`, { timeoutMs: 25000 });
        const res = d.SearchResult;
        if (!res || !Array.isArray(res.SearchResultItems)) throw new Error('lufthansagroup: no SearchResult in the answer (API changed?)');
        total = Number(res.SearchResultCountAll ?? res.SearchResultItems.length);
        const rows = res.SearchResultItems;
        if (!rows.length) break;
        const before = raw.size;
        for (const it of rows) {
          const p = it.MatchedObjectDescriptor ?? {};
          raw.add(String(p.ID ?? p.PositionURI ?? raw.size));
          const url = p.PositionURI || (p.ID ? `https://apply.lufthansagroup.careers/index.php?ac=jobad&id=${p.ID}` : '');
          const company = String(p.ParentOrganizationName ?? '').trim();
          const locs = Array.isArray(p.PositionLocation) ? p.PositionLocation : [];
          if (!url || !p.PositionTitle || seen.has(url)) continue;
          if (ids.size && !ids.has(String(p.ParentOrganization))) continue;
          if (orgPat && !orgPat.test(company)) continue;
          if (countries.size && !locs.some((l) => countries.has(String(l.CountryCode ?? '').toUpperCase()))) continue;
          seen.add(url);
          const names = (a) => (Array.isArray(a) ? a.map((x) => x?.Name).filter(Boolean) : []);
          const place = (l) => [l.CityName, l.CountryCode ? String(l.CountryCode).toUpperCase() : ''].filter(Boolean).join(', ');
          out.push({
            id: p.PositionID || String(p.ID ?? ''),
            title: decode(String(p.PositionTitle)).trim(),
            url,
            location: [...new Set(locs.map(place).filter(Boolean))].join(' / '),
            company: company || undefined,
            department: names(p.JobCategory).join(', '),
            postedAt: isoDate(p.PublicationStartDate),
            meta: metaOf({
              org_id: p.ParentOrganization, site: p.OrganizationName, valid_through: p.PublicationEndDate,
              employment: names(p.PositionOfferingType).join(', '), schedule: names(p.PositionSchedule).join(', '),
              level: [...new Set(names(p.CareerLevel))].join(', '), target_group: names(p.TargetGroup).join(', '),
            }),
          });
        }
        if (raw.size === before) break;   // a page without new postings (the server ignored FirstItem): stop, the rest is reported as missing
        first += rows.length;
        await sleep(300);
      }
      return markIncomplete(out, Number.isFinite(total) ? Math.max(0, total - raw.size) : 0);
    },
    // The detail page's JobPosting JSON-LD (description: entity-escaped HTML); the generic page reader is the fallback.
    async fetchDescription(job) {
      const html = await get(job.url, { json: false, timeoutMs: 20000 });
      for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try {
          const j = JSON.parse(m[1]);
          for (const x of Array.isArray(j) ? j : (j['@graph'] ?? [j])) {
            const t = x?.['@type'];
            if ((Array.isArray(t) ? t.includes('JobPosting') : t === 'JobPosting') && x.description) {
              const text = plain(String(x.description));
              if (text) return text;
            }
          }
        } catch { /* not valid JSON: try the next block */ }
      }
      return pageDescriptionOf(html, job);
    },
  },

  // Concludis: used by TOPTICA Photonics
  concludis: {
    detect: (u) => /careers\.toptica\.com/i.test(u) ? 'toptica' : null,
    async fetch(_slug, entry = {}) {
      const url = entry.api || 'https://careers.toptica.com/prj/lst/a181a603769c1f98ad927e7367c7aa51/GesamtlisteOffenePositionen.htm';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /cJobboard/, 'concludis', 'the concludis job board script');
      const blocks = html.split(/onclick="cJobboard\.openJob\('/);
      const out = [], seen = new Set();
      for (const b of blocks.slice(1)) {
        const jobUrl = b.split("'")[0];
        if (!jobUrl || seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        const titleMatch = b.match(/class="[^"]*stellenlink[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
        const title = titleMatch ? plain(decode(titleMatch[1])) : '';
        if (!title) continue;
        out.push({
          title,
          url: jobUrl,
          location: 'Gräfelfing / Munich / Germany',
          postedAt: '',
        });
      }
      return out;
    },
  },


  // JazzHR ATS: used by EnduroSat and space ventures (applytojob.com)
  jazzhr: {
    detect: (u) => u.match(/([\w-]+)\.applytojob\.com/i)?.[1],
    async fetch(slug, entry = {}) {
      const tenant = slug || entry.slug;
      const url = `https://${tenant}.applytojob.com/apply/`;
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /applytojob\.com/i, 'jazzhr', 'JazzHR page markup');
      const out = [], seen = new Set();
      const re = /<li class="list-group-item[^"]*">([\s\S]*?)<\/li>/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        const block = m[1];
        const linkM = block.match(/href="([^"]+)"/);
        const titleM = block.match(/<h3 class=['"]list-group-item-heading['"][^>]*>([\s\S]*?)<\/h3>/i);
        const locM = block.match(/<i class=['"]fa fa-map-marker['"][^>]*><\/i>([^<]+)/i);
        const depM = block.match(/<i class=['"]fa fa-building['"][^>]*><\/i>([^<]+)/i);
        if (!linkM || !titleM) continue;
        const jobUrl = linkM[1].trim();
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        const title = plain(titleM[1]);
        const loc = locM ? plain(locM[1]) : '';
        const dep = depM ? plain(depM[1]) : '';
        out.push({
          title,
          url: jobUrl,
          location: loc,
          department: dep,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Aerospacelab careers portal scraper
  aerospacelab: {
    detect: (u) => (/aerospacelab\.com\/jobs/i.test(u) ? 'aerospacelab' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.aerospacelab.com/jobs';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /aerospacelab/i, 'aerospacelab', 'Aerospacelab jobs page');
      const out = [], seen = new Set();
      const re = /<a href="(\/jobs\/detail\/[^"]+)">([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = re.exec(html)) !== null) {
        const path = m[1];
        const block = m[2];
        const jobUrl = `https://www.aerospacelab.com${path}`;
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        const titleM = block.match(/class="[^"]*x_wd_jobs_title[^"]*"[^>]*>([\s\S]*?)<\/h3>/i);
        const locM = block.match(/class="[^"]*x_wd_ff_cd[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
        const title = titleM ? plain(titleM[1]) : '';
        if (!title) continue;
        const loc = locM ? plain(locM[1]) : 'Mont-Saint-Guibert, Belgium';
        out.push({
          title,
          url: jobUrl,
          location: loc,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Prospective ATS (Switzerland): used by Pilatus Aircraft, Sensirion, and Swiss precision engineering
  prospective: {
    detect: (u) => {
      const m = u.match(/([\w-]+)\.prospective\.ch/i);
      return m ? m[1] : null;
    },
    async fetch(slug, entry = {}) {
      const tenant = slug || entry.slug;
      const base = `https://${tenant}.prospective.ch`;
      const out = [], seen = new Set();
      for (let page = 1; page <= PAGE_CAP; page++) {
        const url = `${base}/index.cfm?sprCd=en&wlgo=1&seq=${page}`;
        let html;
        try {
          html = await get(url, { json: false, timeoutMs: 15000 });
        } catch (e) { if (page === 1) throw e; break; }
        if (page === 1) requireMarkup(html, /itemlist|prospective/i, 'prospective', 'Prospective page markup');
        const re = /<div class="itemlist_title"><a[^>]+onclick="window\.open\('([^']+)'[^>]*>([\s\S]*?)<\/a><\/div>[\s\S]*?<div class="itemlist_niederlassung">([\s\S]*?)<\/div>/gi;
        let m;
        let fresh = 0;
        while ((m = re.exec(html)) !== null) {
          const rawUrl = m[1].trim();
          if (seen.has(rawUrl)) continue;
          seen.add(rawUrl);
          fresh++;
          const title = plain(m[2]);
          const loc = plain(m[3]);
          if (!title) continue;
          out.push({
            title,
            url: rawUrl,
            location: loc || 'Switzerland',
            postedAt: '',
          });
        }
        if (!fresh && page === 1) {
          const re2 = /<div class="itemlist_jobtitle">\s*<a href="([^"]+)"[^>]*title="([^"]+)">/gi;
          let m2;
          while ((m2 = re2.exec(html)) !== null) {
            const rawUrl = m2[1].trim();
            if (seen.has(rawUrl)) continue;
            seen.add(rawUrl);
            fresh++;
            const title = plain(m2[2]);
            if (!title) continue;
            out.push({
              title,
              url: rawUrl,
              location: 'Switzerland',
              postedAt: '',
            });
          }
        }
        if (!fresh) break;
      }
      return out;
    },
  },

  // Gilmour Space Technologies (Australia): orbital launch vehicles & spaceport
  gilmourspace: {
    detect: (u) => (/gspace\.com/i.test(u) ? 'gspace' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.gspace.com/career';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /data-testid="richTextElement"|gspace\.com/i, 'gilmourspace', 'gspace.com page markup');
      const re = /<div[^>]*data-testid="richTextElement"[^>]*>[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>[\s\S]*?<div[^>]*data-testid="richTextElement"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>[\s\S]*?<a[^>]+href="(https:\/\/external-jobboard\.myrecruitmentplus\.com\/job-details\/query\/(\d+)[^"]*)"/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const rawDeptLoc = plain(m[1]);
        const title = plain(m[2]);
        const jobUrl = m[3].trim();
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);

        let department = '';
        let location = 'Gold Coast, Australia';
        if (rawDeptLoc.includes('|')) {
          const parts = rawDeptLoc.split('|').map((s) => s.trim());
          department = parts[0] || '';
          location = parts[1] ? `${parts[1]}, Australia` : location;
        } else if (rawDeptLoc) {
          department = rawDeptLoc;
        }

        out.push({
          title,
          url: jobUrl,
          location,
          department,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // TTTech Group: deterministic safety networking & critical compute (Vienna HQ)
  tttech: {
    detect: (u) => (/tttech(?:-auto)?\.com/i.test(u) ? 'tttech' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.tttech.com/jobs-career/jobs';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /views-(?:row|field|view)|tttech[.]com/i, 'tttech', 'TTTech page markup');
      const re = /<div class="views-row">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const block = m[1];
        const titleM = block.match(/<div class="views-field views-field-title"><span class="field-content"><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        const applyM = block.match(/href="(https:\/\/career55\.sapsf\.eu\/[^"]+)"/i);
        const locM = block.match(/<\/span><\/div><div><span>([^<]+)<\/span><\/div>/i);
        if (titleM) {
          const relUrl = titleM[1];
          const title = plain(titleM[2]);
          const jobUrl = applyM ? decode(applyM[1]) : `https://www.tttech.com${relUrl}`;
          if (seen.has(jobUrl)) continue;
          seen.add(jobUrl);
          const location = locM ? plain(locM[1]) : 'Vienna, Austria';
          out.push({
            title,
            url: jobUrl,
            location,
            postedAt: '',
          });
        }
      }
      return out;
    },
  },

  // CVWarehouse: used by Antwerp Space (OHB Group) and European aerospace firms
  cvwarehouse: {
    detect: (u) => {
      const m = u.match(/companyGuid=([a-f0-9-]+)/i);
      return m ? m[1] : null;
    },
    async fetch(slug, entry = {}) {
      const guid = slug || entry.slug;
      const url = `https://jobpage.cvwarehouse.com/?companyGuid=${guid}&lang=en-US`;
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /cvwarehouse/i, 'cvwarehouse', 'CVWarehouse job page markup');
      const re = /<a[^>]+href="([^"]*job=(\d+)&amp;q=([^"&]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const rawHref = m[1].replace(/&amp;/g, '&');
        const jobId = m[2];
        const slugName = m[3];
        const inner = plain(m[4]);
        if (seen.has(jobId)) continue;
        seen.add(jobId);
        let title = inner;
        if (!title || title.length < 3) {
          title = slugName.replace(/-/g, ' ').trim();
        }
        const jobUrl = new URL(rawHref, 'https://jobpage.cvwarehouse.com/').href;
        out.push({
          title,
          url: jobUrl,
          location: 'Hoboken (Antwerp), Belgium',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Factorial ATS: used by Pangea Aerospace and European ventures
  factorial: {
    detect: (u) => {
      const m = u.match(/(?:https?:\/\/)?([\w.-]+\.factorial(?:hr)?\.(?:com|it|es|de|io|pt))/i);
      if (m) return m[1];
      const m2 = u.match(/([\w-]+)\.factorial\.com/i);
      return m2 ? m2[1] : null;
    },
    async fetch(slug, entry = {}) {
      const tenant = slug || entry.slug;
      const url = tenant.startsWith('http') ? tenant : `https://${tenant}${tenant.includes('.') ? '' : '.factorial.com'}/`;
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /factorial(?:hr)?\.(?:com|co)\b/i, 'factorial', 'Factorial page markup');
      const groups = html.split(/<div data-target='job-filters\.officeGroup'>/i);
      const out = [], seen = new Set();
      for (const group of groups.slice(1)) {
        const locMatch = group.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
        const location = locMatch ? plain(locMatch[1]) : 'Europe';
        const re = /<li class='job-offer-item[^']*'[^>]*data-job-postings-url='([^']*)'[^>]*>([\s\S]*?)<\/li>/gi;
        let m;
        while ((m = re.exec(group)) !== null) {
          const jobUrl = m[1].startsWith('http') ? m[1] : `https://${new URL(url).host}${m[1]}`;
          const block = m[2];
          if (seen.has(jobUrl)) continue;
          seen.add(jobUrl);
          const titleM = block.match(/<div class="[^"]*factorial__headingFontFamily">([\s\S]*?)<\/div>/i);
          const title = titleM ? plain(titleM[1]) : '';
          if (!title) continue;
          out.push({
            title,
            url: jobUrl,
            location,
            postedAt: '',
          });
        }
      }
      return out;
    },
  },

  // DSI Aerospace: space on-board computers, FPGA, mass memories (Bremen, Germany)
  dsi: {
    detect: (u) => (/dsi(?:-as)?\.space|dsi-as\.de/i.test(u) ? 'dsi' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.dsi.space/professionals/';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /dsi\.space\//i, 'dsi', 'dsi.space page markup');
      const re = /<a[^>]+href="(https:\/\/www\.dsi\.space\/joboffer\/[^"]+\/)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const jobUrl = m[1];
        const inner = plain(m[2]);
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        const title = inner.replace(/Read more\s*$/i, '').trim();
        if (!title || title.length < 3) continue;
        out.push({
          title,
          url: jobUrl,
          location: 'Bremen, Germany',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // HPS Munich: High Performance Space Structure Systems (deployable antennas, sails, arrays)
  hps: {
    detect: (u) => (/hps-gmbh\.com/i.test(u) ? 'hps' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.hps-gmbh.com/career-at-hps/';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /hps-gmbh\.com/i, 'hps', 'HPS site markup');
      const re = /<a[^>]+href="([^"]*\/uploads\/\d{4}\/\d{2}\/([^"]+)\.pdf)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const pdfUrl = m[1];
        const filename = m[2];
        const inner = plain(m[3]);
        if (seen.has(pdfUrl)) continue;
        seen.add(pdfUrl);
        let title = inner;
        if (!title || title.length < 3 || /download|pdf|view/i.test(title)) {
          title = filename.replace(/^[\d-]+_?/, '').replace(/[-_]/g, ' ').trim();
        }
        out.push({
          title,
          url: pdfUrl,
          location: 'Munich, Germany',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // AVILUS: autonomous medical evacuation heavy-lift eVTOL/drones (Munich, Germany)
  avilus: {
    detect: (u) => (/avilus\.com/i.test(u) ? 'avilus' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.avilus.com/career';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /avilus\.com/i, 'avilus', 'avilus.com page markup');
      const re = /<a[^>]+href="(\/careers\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const path = m[1];
        const block = m[2];
        const fullUrl = `https://www.avilus.com${path}`;
        if (seen.has(fullUrl)) continue;
        seen.add(fullUrl);

        const titleM = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
        const locM = block.match(/<span class="u-weight-bold">([^<]+)<\/span>/i);
        const deptM = block.match(/<div class="u-text-style-main">\s*<span>([^<]+)<\/span>/i);
        
        const title = titleM ? plain(titleM[1]) : '';
        if (!title) continue;
        const loc = locM ? `${plain(locM[1])}, Munich, Germany` : 'Munich, Germany';
        const dept = deptM ? plain(deptM[1]) : '';

        out.push({
          title,
          url: fullUrl,
          location: loc,
          department: dept,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // SwissTo12: 3D-printed RF products & HummingSat GEO small satellites (Renens, Switzerland)
  swissto12: {
    detect: (u) => (/swissto12\.com/i.test(u) ? 'swissto12' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://swissto12.com/careers/';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /swissto12|elementor/i, 'swissto12', 'SWISSto12 page markup');
      const chunks = html.split(/job-Apply/i);
      const out = [], seen = new Set();
      for (let i = 1; i < chunks.length; i++) {
        const after = chunks[i];
        const before = chunks[i - 1];
        const applyMatch = after.match(/href="([^"]+)"/i);
        if (!applyMatch) continue;
        const applyUrl = applyMatch[1].trim();
        if (seen.has(applyUrl)) continue;
        seen.add(applyUrl);

        const titleMatch = before.match(/elementor-widget-theme-post-title[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>/i);
        const locMatch = before.match(/elementor-button-text">([^<]+)<\/span>/i);
        const title = titleMatch ? plain(titleMatch[1]) : '';
        if (!title) continue;
        const rawLoc = locMatch ? plain(locMatch[1]) : '';
        const location = rawLoc && !/apply/i.test(rawLoc) ? `${rawLoc}, Switzerland` : 'Renens (Lausanne), Switzerland';

        out.push({
          title,
          url: applyUrl,
          location,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Infinite Orbits: GEO satellite life extension, docking & rendezvous servicing (Toulouse, France)
  infiniteorbits: {
    detect: (u) => (/infiniteorbits\.io/i.test(u) ? 'infiniteorbits' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://jobs.infiniteorbits.io/jobs';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /infiniteorbits\.io/i, 'infiniteorbits', 'Infinite Orbits job board markup');
      const re = /<a[^>]+href="(https:\/\/jobs\.infiniteorbits\.io\/jobs\/([^"\/]+))"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const jobUrl = m[1];
        const pathSlug = m[2];
        const inner = plain(m[3]);
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);

        let title = inner;
        if (!title || title.length < 3 || /view|apply|read/i.test(title)) {
          title = decodeURIComponent(pathSlug).replace(/–/g, '-').replace(/-/g, ' ').trim();
          title = title.charAt(0).toUpperCase() + title.slice(1);
        }

        out.push({
          title,
          url: jobUrl,
          location: 'Toulouse, France',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Sybilla Technologies: autonomous robotic observatories, space surveillance & tracking (SST)
  sybilla: {
    detect: (u) => (/sybillatechnologies\.com/i.test(u) ? 'sybilla' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://sybillatechnologies.com/career/';
      const html = await get(url, { json: false, timeoutMs: 15000 });
      requireMarkup(html, /sybilla/i, 'sybilla', 'Sybilla career page');
      const re = /<a[^>]+href="(https:\/\/sybillatechnologies\.com\/career\/([^"\/]+)\/)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const jobUrl = m[1];
        const inner = plain(m[3]);
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        if (!inner || inner.length < 3) continue;
        out.push({
          title: inner,
          url: jobUrl,
          location: 'Bydgoszcz, Poland (Remote / Hybrid)',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Telesat: global satellite communications & Lightspeed LEO constellation
  telesat: {
    detect: (u) => (/telesat\.com/i.test(u) ? 'telesat' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.telesat.com/careers/jobs/';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /telesat/i, 'telesat', 'Telesat page markup');
      const re = /<a[^>]+href=["'](?:\/careers\/jobs\/|https?:\/\/[^"']*telesat\.com\/careers\/jobs\/)([a-zA-Z0-9_-]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const id = m[1];
        const inner = m[2];
        const jobUrl = `https://www.telesat.com/careers/jobs/${id}`;
        if (seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        const titleMatch = inner.match(/<span class=['"]large['"]>([\s\S]*?)<\/span>/i);
        const title = titleMatch ? plain(titleMatch[1]) : '';
        if (!title) continue;
        const locMatch = inner.match(/<span class=['"]small['"]>([\s\S]*?)<\/span>/i);
        const location = locMatch ? plain(locMatch[1]) : 'Global / Canada';
        const deptMatch = inner.match(/<span class=['"]medium['"]>([\s\S]*?)<\/span>/i);
        const department = deptMatch ? plain(deptMatch[1]) : '';
        out.push({
          title,
          url: jobUrl,
          location,
          department,
          postedAt: '',
        });
      }
      return out;
    },
  },

  // THEVA: high-temperature superconductors (HTS) & fusion magnet tape (Ismaning / Munich)
  theva: {
    detect: (u) => (/theva\.de/i.test(u) ? 'theva' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.theva.de/karriere/';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /theva/i, 'theva', 'THEVA page markup');
      const re = /<a[^>]+href=["'](https:\/\/www\.theva\.de\/wp-content\/uploads\/[^"']+\.pdf)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const pdfUrl = m[1];
        const titleRaw = plain(m[2]);
        if (!titleRaw || seen.has(pdfUrl)) continue;
        if (/datenschutz|privacy|impressum/i.test(titleRaw) || /datenschutzerkl/i.test(pdfUrl)) continue;
        seen.add(pdfUrl);
        out.push({
          title: titleRaw,
          url: pdfUrl,
          location: 'Ismaning / Munich, Germany',
          department: 'High-Temperature Superconductors (HTS)',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // GomSpace: nanosatellite systems, cubesats & constellation solutions (Aalborg, Denmark / Luxembourg)
  gomspace: {
    detect: (u) => (/gomspace\.com/i.test(u) ? 'gomspace' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://gomspace.com/open-positions/';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /gomspace/i, 'gomspace', 'GomSpace page markup');
      const re = /<a[^>]+href=["'](https:\/\/gomspace\.hr-on\.com\/show-job\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const jobUrl = m[1].replace(/&#038;/g, '&');
        const title = plain(m[2]).replace(/^SEE\s+/i, '');
        if (!title || seen.has(jobUrl)) continue;
        seen.add(jobUrl);
        let loc = 'Aalborg, Denmark / Luxembourg / Europe';
        if (/aalborg/i.test(title)) loc = 'Aalborg, Denmark';
        else if (/luxembourg/i.test(title)) loc = 'Luxembourg';
        else if (/\(DK\/LU\)/i.test(title)) loc = 'Denmark / Luxembourg';
        out.push({
          title,
          url: jobUrl,
          location: loc,
          department: 'Nanosatellite Systems',
          postedAt: '',
        });
      }
      return out;
    },
  },

  // Qascom: GNSS cybersecurity & space navigation security (Bassano del Grappa, Italy)
  qascom: {
    detect: (u) => (/qascom\.com/i.test(u) ? 'qascom' : null),
    async fetch(slug, entry = {}) {
      const url = 'https://www.qascom.com/careers/';
      const html = await get(url, { json: false, timeoutMs: 20000 });
      requireMarkup(html, /qascom/i, 'qascom', 'Qascom page markup');
      const re = /<(?:h[2-4]|strong)[^>]*>([\s\S]*?)<\/(?:h[2-4]|strong)>/gi;
      let m;
      const out = [], seen = new Set();
      while ((m = re.exec(html)) !== null) {
        const t = plain(m[1]);
        if (t.length < 5 || !/\b(?:Engineer|Manager|Developer|Architect|Director|Lead)\b/i.test(t)) continue;
        if (/satellite navigation and communication security\s+engineers/i.test(t)) continue;
        if (/\b(?:architectures|team|department)\b/i.test(t)) continue;
        if (seen.has(t.toLowerCase())) continue;
        seen.add(t.toLowerCase());
        out.push({
          title: t,
          url: 'https://www.qascom.com/careers/',
          location: 'Bassano del Grappa, Italy / Europe',
          department: 'GNSS & PNT Security',
          postedAt: '',
        });
      }
      return out;
    },
  },

  join: {
    // Two page shapes (1 Dec 2026: about half the company pages moved): the Next.js pages router's <script id="__NEXT_DATA__"> with
    // props.pageProps.{pageData|initialState}, and the newer <script type="application/json" id="island-page-data"> holding {pageData, intl}
    // directly. Both carry the same pageData.jobs block (joinPageProps). The job urls keep the /jobs/<idParam> form (join.com answers it
    // with a 308 to /companies/<slug>/<idParam>), so a board moving to the new page changes no posting's url.
    detect: (u) => {
      const m = u.match(/join\.com\/companies\/([\w-]+)/);
      return m ? m[1] : null;
    },
    async fetch(slug) {
      // The company page moved its data from pageProps.initialState to pageProps.pageData (seen 2026-11-06); both shapes are read.
      // A page with neither is a fetch failure (counted by source health and retried next cycle), never "0 jobs": the old code
      // returned [] and 15 of 38 live boards were reported empty for weeks (audit 2026-11-06). Pages beyond the first follow
      // pagination.pageCount (?page=N).
      // A board that says it has postings but lists none is a failure too: pageCount > 0, or a facet (category, place) counting
      // postings, with no item is a parser that no longer fits. An empty board says pageCount 0 and has no facet counts (7 of 36
      // captured company pages, 2026-11-07). pagination.total is not used: it is one higher than the listed items on most boards.
      const items = [], seen = new Set();
      let pages = 1;
      for (let page = 1; page <= Math.min(pages, PAGE_CAP); page++) {
        if (page > 1) await new Promise((r) => setTimeout(r, 200));
        const url = `https://join.com/companies/${slug}${page > 1 ? `?page=${page}` : ''}`;
        const html = await get(url, { json: false });
        const pp = joinPageProps(html);
        if (!pp) throw new Error('join: neither __NEXT_DATA__ nor island-page-data on the company page (page structure changed?)');
        const jobs = pp?.pageData?.jobs ?? pp?.initialState?.jobs;
        if (!Array.isArray(jobs?.items)) throw new Error('join: unexpected page structure (no jobs.items in pageData or initialState)');
        const pageCount = Number(jobs.pagination?.pageCount) || 0;
        if (page === 1 && !jobs.items.length) {
          const facetCount = (jobs.aggregations ?? []).reduce((t, a) => t + (a?.values ?? []).reduce((s, v) => s + (Number(v?.count) || 0), 0), 0);
          if (pageCount > 0 || facetCount > 0) throw new Error(`join: the page reports postings (pageCount ${pageCount}, facet count ${facetCount}) but lists none`);
        }
        pages = pageCount || 1;
        let fresh = 0;
        for (const j of jobs.items) { const k = j.idParam || j.id; if (k != null && seen.has(k)) continue; if (k != null) seen.add(k); items.push(j); fresh++; }
        if (page > 1 && !fresh) break;   // a page that repeats the previous one ends the walk
      }
      return items.map((j) => {
        const idParam = j.idParam || j.id;
        const jobUrl = `https://join.com/companies/${slug}/jobs/${idParam}`;
        const locParts = [j.city?.cityName, j.city?.countryName || j.country?.iso3166].filter(Boolean);
        return {
          title: j.title || '',
          url: jobUrl,
          location: locParts.join(', ') || 'Remote',
          department: j.category?.name || '',
          postedAt: j.createdAt ? isoDate(j.createdAt) : '',
        };
      });
    },
    async fetchDescription(job) {
      try {
        const html = await get(job.url, { json: false });
        const pp = joinPageProps(html);
        if (pp) {
          const j = pp?.pageData?.job ?? pp?.initialState?.job;
          if (j?.sanitizedDescription || j?.description) {
            return plain(j.sanitizedDescription || j.description);
          }
        }
        return plain(html);
      } catch {
        return '';
      }
    },
  },

  siigroup: {
    detect: (u) => (/sii-group\.de/i.test(u) ? 'sii-germany' : null),
    async fetch(slug, entry = {}) {
      const base = 'https://sii-group.de';
      const res = await get(`${base}/jobs-api.php`, { json: true });
      const rawJobs = Array.isArray(res.jobs) ? res.jobs : [];
      return rawJobs.map((j) => {
        const locParts = [j.postalCode, j.city, j.state].filter(Boolean);
        return {
          title: plain(j.title || ''),
          url: `${base}/stelle/${encodeURIComponent(j.id)}`,
          location: locParts.join(', ') || 'Germany',
          department: plain(j.discipline || ''),
          postedAt: j.date ? isoDate(j.date) : '',
        };
      });
    },
    async fetchDescription(job) {
      try {
        const html = await get(job.url, { json: false });
        const body = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html;
        return plain(body);
      } catch {
        return '';
      }
    },
  },

  // hrlab (HRlab GmbH, app.hrlab.de/<lang>/jobs/<tenant>). The list page carries one card per vacancy: <h3> title, <span> a free-text line
  // (some tenants write "Full-time - City - Hybrid", others a sentence), link /<lang>/jobs/<tenant>/<id>. Place, date and text come from the
  // posting page (about-list "Location", "Online since dd/mm/yyyy", the <article>); its JSON-LD is invalid JSON (raw line breaks) and names
  // the position differently from the page, so it is not read. No place on the card: never a default place.
  hrlab: {
    detect: (u) => {
      const m = u.match(/app\.hrlab\.de\/(?:[a-z]{2}\/)?jobs\/([\w-]+)/);
      return m ? m[1] : null;
    },
    async fetch(slug, entry = {}) {
      const budget = pageBudget(entry);
      const html = await get(`https://app.hrlab.de/en/jobs/${slug}`, { json: false });
      requireMarkup(html, /hrlab/i, 'hrlab', 'hrlab page markup');
      const jobs = parseHrlabList(html, slug);
      let n = 0;
      for (const j of jobs) {
        if (budget.spent() || n >= HRLAB_DETAIL_CAP) { markIncomplete(jobs, jobs.length - n, 'hrlab'); break; }
        if (n++) await sleep(300);
        try {
          Object.assign(j, parseHrlabJob(await get(j.url, { json: false, timeoutMs: budget.pageTimeout(15000) })));
        } catch { /* the card alone is a usable row */ }
      }
      return jobs;
    },
    async fetchDescription(job) {
      if (job.description) return job.description;
      try { return parseHrlabJob(await get(job.url, { json: false })).description ?? ''; } catch { return ''; }
    },
  },

  eso: {
    detect: (u) => (/recruitment\.eso\.org/i.test(u) ? 'https://recruitment.eso.org/jobs.rss' : null),
    async fetch(slug, entry = {}) {
      const url = slug && slug.startsWith('http') ? slug : 'https://recruitment.eso.org/jobs.rss';
      const xml = await get(url, { json: false });
      requireMarkup(xml, /<channel[\s>]/i, 'eso', 'an RSS <channel>');
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      return items.map((m) => {
        const item = m[1];
        const title = tag(item, 'title');
        const link = tag(item, 'link');
        const pubDate = tag(item, 'pubDate');
        const desc = tag(item, 'description');
        return {
          title,
          url: link,
          location: 'Garching bei München, Germany',
          department: 'Astronomy & Engineering',
          postedAt: isoDate(pubDate),
          description: plain(desc),
        };
      }).filter((j) => j.title && j.url);
    },
  },

  // ---- ATS vendors added from the space-board harvest (crawler/ats-resolve.mjs). Each lists open jobs from the vendor's
  // public candidate-facing endpoint; none needs credentials. ----

  // ADP WorkforceNow (recruitment.html?cid=...&ccId=...): public JSON requisition list. slug = "cid|ccId".
  adp: {
    detect: (u) => {
      const cid = u.match(/workforcenow\.adp\.com[^#]*[?&]cid=([0-9a-f-]{36})/i)?.[1];
      if (!cid) return null;
      return `${cid}|${u.match(/[?&]ccId=([\w]+)/i)?.[1] ?? '19000101_000001'}`;
    },
    async fetch(slug) {
      const [cid, ccId] = slug.split('|');
      const map = new Map();
      const out = [];
      for (let skip = 0; skip < 2000; skip += 100) {
        const d = await get(`https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions?cid=${cid}&ccId=${ccId}&lang=en_US&locale=en_US&$top=100&$skip=${skip}`);
        const reqs = adpPage(d);
        for (const j of reqs) {
          const fullId = String(j.itemID ?? '');
          const baseId = fullId.split('_')[0];
          if (baseId && fullId) map.set(baseId, fullId);
          const loc = j.requisitionLocations?.[0];
          out.push({
            title: (j.requisitionTitle ?? '').trim(),
            url: `https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=${cid}&ccId=${ccId}&lang=en_US&jobId=${baseId}`,
            location: loc?.nameCode?.shortName ?? [loc?.address?.cityName, loc?.address?.countrySubdivisionLevel1?.codeValue].filter(Boolean).join(', '),
            postedAt: (j.postDate ?? '').slice(0, 10),
          });
        }
        if (d.jobRequisitions.length < 100) break;
      }
      if (map.size) adpItemIds.set(`${cid}|${ccId}`, { map, at: Date.now() });
      return out.filter((j) => j.title);
    },
    // The list carries no text. The detail endpoint wants the full itemID ("<jobId>_<rev>", e.g. _2, _8, _51, _63), whereas
    // role URLs only keep the part before "_" (measured 2026-12-29: guessing "_1" returns an empty shell whenever ADP bumps the revision).
    // Resolve the current itemID from a per-(cid, ccId) list cache (populated free by fetch(), or fetched once lazily), then fall back to _1 / bare id.
    async fetchDescription(job) {
      const cid = job.url.match(/[?&]cid=([0-9a-f-]{36})/i)?.[1];
      const ccId = job.url.match(/[?&]ccId=(\w+)/i)?.[1] ?? '19000101_000001';
      const rawId = job.url.match(/[?&]jobId=(\d+(?:_\d+)?)/)?.[1];
      if (!cid || !rawId) return '';
      const baseId = rawId.split('_')[0];
      const key = `${cid}|${ccId}`;
      const cached = adpItemIds.get(key);
      let mapped = (cached && Date.now() - cached.at < ADP_CACHE_MS) ? cached.map.get(baseId) : undefined;
      if (!mapped && (!cached || Date.now() - cached.at >= ADP_CACHE_MS)) {
        const map = new Map();
        for (let skip = 0; skip < 2000; skip += 100) {
          const d = await get(`https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions?cid=${cid}&ccId=${ccId}&lang=en_US&locale=en_US&$top=100&$skip=${skip}`);
          const reqs = adpPage(d);
          for (const j of reqs) {
            const fullId = String(j.itemID ?? '');
            const b = fullId.split('_')[0];
            if (b && fullId) map.set(b, fullId);
          }
          if (d.jobRequisitions.length < 100) break;
        }
        adpItemIds.set(key, { map, at: Date.now() });
        mapped = map.get(baseId);
      }
      const candidates = [...new Set([rawId.includes('_') ? rawId : null, mapped, `${baseId}_1`, baseId].filter(Boolean))];
      for (const item of candidates) {
        const d = await get(`https://workforcenow.adp.com/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions/${item}?cid=${cid}&ccId=${ccId}&lang=en_US&locale=en_US`);
        if (d?.requisitionDescription) return ldHtmlToText(d.requisitionDescription);
      }
      return '';
    },
  },

  // UKG Pro Recruiting / UltiPro job boards: POST search endpoint. slug = "host|tenant|boardGuid".
  ultipro: {
    detect: (u) => {
      const m = u.match(/(recruiting\d*\.ultipro\.(?:com|ca))\/([A-Za-z0-9]+)\/JobBoard\/([0-9a-f-]{36})/i);
      return m ? `${m[1]}|${m[2]}|${m[3]}` : null;
    },
    async fetch(slug) {
      const [host, tenant, guid] = slug.split('|');
      const base = `https://${host}/${tenant}/JobBoard/${guid}`;
      const out = [];
      for (let skip = 0; skip < 3000; skip += 50) {
        const res = await fetch(`${base}/JobBoardView/LoadSearchResults`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
          body: JSON.stringify({ opportunitySearch: { Top: 50, Skip: skip, QueryString: '', OrderBy: [{ Value: 'postedDateDesc', PropertyName: 'PostedDate', Ascending: false }], Filters: [] } }),
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${base}`);
        const d = await res.json();
        const rows = d.opportunities ?? [];
        for (const j of rows) {
          const a = j.Locations?.[0]?.Address;
          out.push({
            title: (j.Title ?? '').trim(),
            url: `${base}/OpportunityDetail?opportunityId=${j.Id}`,
            location: [a?.City, a?.State?.Name, a?.Country?.Name].filter(Boolean).join(', ') || (j.Locations?.[0]?.LocalizedDescription ?? ''),
            department: j.JobCategoryName ?? '',
            postedAt: (j.PostedDate ?? '').slice(0, 10),
          });
        }
        if (rows.length < 50 || skip + 50 >= (d.totalCount ?? 0)) break;
      }
      return out.filter((j) => j.title);
    },
    // The search answer carries no description; the detail page embeds the posting as a script object (ultiproDescriptionOf).
    async fetchDescription(job) {
      try { return ultiproDescriptionOf(await get(job.url, { json: false, timeoutMs: 15000 })); } catch { return ''; }
    },
  },

  // iCIMS career portals (careers-<tenant>.icims.com): server-rendered search results, ~20 per page. slug = the portal host.
  icims: {
    detect: (u) => u.match(/([\w-]+\.icims\.com)/i)?.[1],
    async fetch(slug) {
      const out = [], seen = new Set();
      let pages = 1;
      for (let pr = 0; pr < Math.min(pages, 60); pr++) {
        const html = await get(`https://${slug}/jobs/search?ss=1&in_iframe=1&pr=${pr}`, { json: false });
        // A tenant that left iCIMS (or closed its portal to the public) answers 200 with only a script that sends the browser elsewhere:
        // window.top.location.href = '<employer careers site>' (1 Dec 2026: Expleo, SYSTRA, the Viasat employee portal; same answer to a
        // browser user agent, so no bot wall). That is a stale entry, not a provider fault: a CONFIG failure ("bad slug"), which the
        // breaker ignores, naming where the board went; before, it was PARSE and three such tenants switched off every iCIMS board.
        const fwd = pr === 0 && html.length < 4000 && html.match(/window\.top\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/);
        if (fwd && !/icims/i.test(html.replace(fwd[0], ''))) throw new Error(`icims: bad slug: the portal ${slug} forwards to ${fwd[1].replace(/\\\//g, '/')} (the board moved off iCIMS; re-profile the entry)`);
        requireMarkup(html, /icims/i, 'icims', 'iCIMS page markup');
        if (pr === 0) pages = Number(html.match(/Page \d+ of (\d+)/)?.[1] ?? 1);
        for (const card of html.split('<li class="iCIMS_JobCardItem">').slice(1)) {
          const a = card.match(/<a href="([^"]*\/jobs\/\d+\/[^"]*)"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/);
          if (!a) continue;
          const url = decode(a[1]).replace(/[?&]in_iframe=1$/, '');
          if (seen.has(url)) continue;
          seen.add(url);
          const loc = card.match(/Job Locations<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/)?.[1];
          out.push({ title: plain(a[2]), url, location: plain(loc ?? '').replace(/^[A-Z]{2}-/, '').replace(/-/g, ', '), postedAt: '' });
        }
        if (pr > 0) await new Promise((r) => setTimeout(r, 150));
      }
      return out;
    },
  },

  // Jibe (iCIMS career sites on a company domain, e.g. careers.viasat.com): public JSON API. slug = host.
  jibe: {
    detect: (u) => u.match(/^https?:\/\/([\w.-]+)\/(?:[\w-]+\/)?jobs\/[\w-]+\?lang=[a-z-]+/i)?.[1],
    async fetch(slug) {
      const out = [];
      for (let page = 1; page <= PAGE_CAP; page++) {
        const d = await get(`https://${slug}/api/jobs?limit=100&page=${page}`);
        const rows = d.jobs ?? [];
        for (const r of rows) {
          const j = r.data ?? r;
          out.push({
            title: (j.title ?? '').trim(),
            url: `https://${slug}/jobs/${j.slug ?? j.req_id}?lang=${j.language ?? 'en-us'}`,
            location: j.location_name ? [j.location_name, j.state, j.country].filter(Boolean).join(', ') : [j.city, j.state, j.country].filter(Boolean).join(', '),
            department: j.department ?? '',
            postedAt: (j.posted_date ?? j.create_date ?? '').slice(0, 10),
            description: plain(`${j.description ?? ''} ${j.responsibilities ?? ''} ${j.qualifications ?? ''}`),
          });
        }
        if (rows.length < 100 || out.length >= (d.totalCount ?? 0)) break;
      }
      return out.filter((j) => j.title);
    },
  },

  // Comeet careers pages (comeet.com/jobs/<company>/<uid>): the page embeds the API token. slug = "company/uid".
  comeet: {
    detect: (u) => {
      const m = u.match(/comeet\.(?:com|co)\/jobs\/([\w-]+)\/([0-9A-F.]+)/i);
      return m ? `${m[1]}/${m[2]}` : null;
    },
    async fetch(slug) {
      const [company, uid] = slug.split('/');
      const html = await get(`https://www.comeet.com/jobs/${company}/${uid}`, { json: false });
      const token = html.match(/"token":\s*"([0-9A-Fa-f]+)"/)?.[1];
      if (!token) throw new Error(`comeet: no token for ${slug}`);
      const d = await get(`https://www.comeet.co/careers-api/2.0/company/${uid}/positions?token=${token}&details=false`);
      return (Array.isArray(d) ? d : []).map((j) => ({
        title: (j.name ?? '').trim(),
        url: j.url_comeet_hosted_page ?? j.url_active_page ?? `https://www.comeet.com/jobs/${company}/${uid}/${j.uid}`,
        location: [j.location?.city, j.location?.country].filter(Boolean).join(', ') || (j.location?.is_remote ? 'Remote' : j.location?.name ?? ''),
        department: j.department ?? '',
        postedAt: (j.time_updated ?? '').slice(0, 10),
      })).filter((j) => j.title);
    },
  },

  // Gem job boards (jobs.gem.com/<board>): public GraphQL. slug = board id.
  gem: {
    detect: (u) => u.match(/jobs\.gem\.com\/([\w-]+)/i)?.[1],
    async fetch(slug) {
      const res = await fetch('https://jobs.gem.com/api/public/graphql/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA },
        body: JSON.stringify([{ operationName: 'JobBoardList', variables: { boardId: slug }, query: 'query JobBoardList($boardId: String!) { oatsExternalJobPostings(boardId: $boardId) { jobPostings { id extId title locations { name } job { department { name } locationType } } } }' }]),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} gem ${slug}`);
      const d = await res.json();
      return (d?.[0]?.data?.oatsExternalJobPostings?.jobPostings ?? []).map((j) => ({
        title: (j.title ?? '').trim(),
        url: `https://jobs.gem.com/${slug}/${j.extId ?? j.id}`,
        location: (j.locations ?? []).map((l) => l.name).join(' | ') + (j.job?.locationType === 'REMOTE' ? ' (Remote)' : ''),
        department: j.job?.department?.name ?? '',
        postedAt: '',
      })).filter((j) => j.title);
    },
    // The GraphQL list has no text; the public Gem job board API (api.gem.com/job_board/v0/<board>/job_posts/) lists every post with its content.
    async fetchDescription(job, slug) {
      const hit = gemBoards.get(slug);
      let posts;
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) posts = await hit.p;
      else { const p = get(`https://api.gem.com/job_board/v0/${encodeURIComponent(slug)}/job_posts/`); gemBoards.set(slug, { at: Date.now(), p }); p.catch(() => gemBoards.delete(slug)); posts = await p; }
      const id = job.url.split('/').pop();
      const post = (Array.isArray(posts) ? posts : []).find((x) => String(x.absolute_url ?? '').split('/').pop() === id || String(x.id ?? '') === id);
      return post?.content ? plain(post.content) : '';
    },
  },

  // Deel ATS (jobs.deel.com/<board>): the board lists job URLs in JSON-LD; each job page carries a JobPosting. slug = board id.
  deel: {
    detect: (u) => u.match(/jobs\.deel\.com\/(?:job-boards\/)?([\w-]+)/i)?.[1],
    async fetch(slug) {
      const html = await get(`https://jobs.deel.com/job-boards/${slug}`, { json: false });
      requireMarkup(html, /jobs\.deel\.com/i, 'deel', 'Deel job board markup');
      const urls = [...new Set([...html.matchAll(/https:\/\/jobs\.deel\.com\/[\w-]+\/job-details\/[0-9a-f-]{36}\/overview/g)].map((m) => m[0]))].slice(0, 300);
      const out = [];
      for (let i = 0; i < urls.length; i += 5) {
        await Promise.all(urls.slice(i, i + 5).map(async (u) => {
          try {
            const page = await get(u, { json: false });
            const ld = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => { try { return JSON.parse(m[1]); } catch { return null; } }).find((x) => x?.['@type'] === 'JobPosting');
            if (!ld?.title) return;
            const a = ld.jobLocation?.address;
            out.push({ title: ld.title.trim(), url: u, location: [a?.addressLocality, a?.addressCountry?.name ?? a?.addressCountry].filter(Boolean).join(', '), postedAt: (ld.datePosted ?? '').slice(0, 10), description: plain(ld.description ?? '') });
          } catch { /* a single job page failing leaves it out of this cycle */ }
        }));
      }
      return out;
    },
  },

  // Paylocity Recruiting (recruiting.paylocity.com/recruiting/jobs/All/<board guid>/<name>): the board page embeds
  // window.pageData with every job. slug = "guid/name". A single job URL (/Jobs/Details/<id>) does not name its board.
  paylocity: {
    detect: (u) => {
      const m = u.match(/recruiting\.paylocity\.com\/recruiting\/jobs\/(?:All|Details)\/([0-9a-f-]{36})(?:\/([\w-]+))?/i);
      return m ? `${m[1]}/${m[2] ?? 'jobs'}` : null;
    },
    async fetch(slug) {
      const html = await get(`https://recruiting.paylocity.com/recruiting/jobs/All/${slug}`, { json: false });
      const raw = html.match(/window\.pageData\s*=\s*(\{[\s\S]*?\});\s*(?:<\/script>|window\.)/)?.[1];
      if (!raw) throw new Error(`paylocity: no pageData for ${slug}`);
      return (JSON.parse(raw).Jobs ?? []).filter((j) => !j.IsInternal).map((j) => ({
        title: (j.JobTitle ?? '').trim(),
        url: `https://recruiting.paylocity.com/Recruiting/Jobs/Details/${j.JobId}`,
        location: j.LocationName ?? [j.JobLocation?.City, j.JobLocation?.State].filter(Boolean).join(', '),
        department: j.HiringDepartment ?? '',
        postedAt: (j.PublishedDate ?? '').slice(0, 10),
        description: plain(j.Description ?? ''),
      })).filter((j) => j.title);
    },
  },

  // Zoho Recruit career sites (<tenant>.zohorecruit.<tld>/jobs/Careers or a company domain with /jobs/Careers): the page
  // embeds the job list as JSON in a hidden input. slug = the careers origin, e.g. https://careers.galaxeye.space.
  zohorecruit: {
    detect: (u) => u.match(/^(https?:\/\/[\w.-]+)\/jobs\/Careers/i)?.[1],
    async fetch(slug) {
      const html = await get(`${slug.replace(/\/+$/, '')}/jobs/Careers`, { json: false });
      const raw = html.match(/<input[^>]*value="(\[[^"]*)"[^>]*id="jobs"/)?.[1] ?? html.match(/id="jobs"[^>]*value="(\[[^"]*)"/)?.[1];
      if (!raw) throw new Error(`zohorecruit: no job list at ${slug}`);
      const arr = JSON.parse(raw.replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'"));
      return arr.filter((j) => j.Publish !== false).map((j) => ({
        title: (j.Posting_Title ?? j.Job_Opening_Name ?? '').trim(),
        url: `${slug.replace(/\/+$/, '')}/jobs/Careers/${j.id}/${encodeURIComponent((j.Posting_Title ?? '').trim().replace(/[^\w]+/g, '-'))}`,
        location: [j.City, j.State, j.Country].filter(Boolean).join(', '),
        department: j.Industry ?? '',
        postedAt: '',
      })).filter((j) => j.title);
    },
    async fetchDescription(job) {
      const html = await get(job.url, { json: false, timeoutMs: 15000 });
      return zohoDescriptionOf(html, job.url) || pageDescriptionOf(html, job);
    },
  },

  // Odoo Recruitment websites (<tenant>.odoo.com/jobs): server-rendered cards, paged at /jobs/page/N. slug = tenant host.
  odoo: {
    detect: (u) => u.match(/([\w-]+\.odoo\.com)\/jobs/i)?.[1],
    async fetch(slug) {
      const out = [], seen = new Set();
      for (let page = 1; page <= 30; page++) {
        const html = await get(`https://${slug}/jobs${page > 1 ? `/page/${page}` : ''}`, { json: false });
        requireMarkup(html, /odoo/i, 'odoo', 'Odoo website markup');
        const cards = html.split('<a href="/jobs/detail/').slice(1);
        let fresh = 0;
        for (const c of cards) {
          const path = c.match(/^([^"]+)"/)?.[1];
          const title = plain(c.match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? '');
          if (!path || !title || seen.has(path)) continue;
          seen.add(path); fresh++;
          const when = c.match(/Publication date[\s\S]*?<span>(\d{2})\/(\d{2})\/(\d{4})/);
          out.push({
            title,
            url: `https://${slug}/jobs/detail/${path}`,
            location: plain(c.match(/itemprop="streetAddress">([\s\S]*?)<\/span>/)?.[1] ?? ''),
            postedAt: when ? `${when[3]}-${when[1]}-${when[2]}` : '',
          });
        }
        if (!fresh) break;
      }
      return out;
    },
  },

  // JobScore career sites (careers.jobscore.com/careers/<slug>): public Atom feed. slug = company slug.
  jobscore: {
    detect: (u) => u.match(/jobscore\.com\/(?:careers|jobs)\/([\w-]+)/i)?.[1],
    async fetch(slug) {
      const xml = await get(`https://careers.jobscore.com/jobs/${slug}/feed.atom`, { json: false });
      requireMarkup(xml, /<feed[\s>]/i, 'jobscore', 'an Atom feed');
      return xml.split('<entry>').slice(1).map((e) => ({
        title: plain(tag(e, 'title')),
        url: decode(e.match(/<link rel="alternate" href="([^"]+)"/)?.[1] ?? '').replace(/[?&]ref=rss.*$/, ''),
        location: decode(e.match(/atom#location" term="([^"]*)"/)?.[1] ?? '').replace(/\s+,/g, ','),
        department: decode(e.match(/atom#department" term="([^"]*)"/)?.[1] ?? ''),
        postedAt: (tag(e, 'published') || tag(e, 'updated') || '').slice(0, 10),
      })).filter((j) => j.title && j.url);
    },
  },
};

// Providers ported from career-ops (see providers-extra.mjs). Appended after the built-ins and never overriding one, so resolve() order is unchanged.
for (const [id, p] of Object.entries(extraProviders)) if (!(id in providers)) providers[id] = p;
// Research-organisation portals (providers-research.mjs: mpg, desy, hzdr), same rule.
for (const [id, p] of Object.entries(researchProviders)) if (!(id in providers)) providers[id] = p;
// Config-driven boards (providers-generic.mjs: paginated_list, jsonld_direct), same rule.
for (const [id, p] of Object.entries(genericProviders)) if (!(id in providers)) providers[id] = p;
// Nordic and embed-widget systems found in the [P12] discovery rounds (2026-12-08): hrmanager, talentech (providers-fw-nordic-a.mjs),
// talentlink, dover_slug, jobylon_embed (-b), recman, yobber, verismo, ripplehire (-c). Same rule: appended, never overriding.
for (const src of [fwNordicAProviders, fwNordicBProviders, fwNordicCProviders, adoptAProviders]) for (const [id, p] of Object.entries(src)) if (!(id in providers)) providers[id] = p;
// USAJOBS Search API (providers-usajobs.mjs; key from the environment). Registered from its hoisted functions, not its `usajobs` object:
// that module imports plain() and metaOf() from here, and function declarations exist before either module runs, so the cycle is safe.
providers.usajobs = { detect: usajobsDetect, fetch: usajobsFetch };
// EURES portal search backend (providers-eures.mjs): unofficial endpoint, ELA attribution; detects only portal search URLs.
providers.eures = eures;

/** Work out { provider, slug } for a config entry from explicit fields or its careers URL. */
export function resolve(entry) {
  if (entry.provider && entry.slug) return { provider: entry.provider, slug: entry.slug };
  if (entry.provider && providers[entry.provider]) {
    const detected = providers[entry.provider].detect(entry.careers_url ?? '');
    return { provider: entry.provider, slug: detected || entry.slug || entry.careers_url || '' };
  }
  for (const [name, p] of Object.entries(providers)) {
    const slug = p.detect(entry.careers_url ?? '');
    if (slug) return { provider: name, slug };
  }
  return null;
}
