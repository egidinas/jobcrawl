// Two config-driven providers for boards without an ATS, merged into the registry by providers.mjs (after the built-ins, never
// overriding one). Both are explicit (`detect()` never matches): the entry names the provider and carries the configuration.
//
//   paginated_list   A list endpoint walked page by page: JSON (items at a dot path, fields at dot paths) or HTML (items by one
//                    regular expression, fields by one capture group each). For multi-employer boards and company sites with a
//                    search page. Config in entry.list, documented at `paginatedListConfig` below.
//   jsonld_direct    A company careers page: collect the posting links of the list page(s) (or of a job sitemap), fetch each posting
//                    once (cached by URL with a TTL) and read its schema.org JobPosting JSON-LD (title, location, date, description,
//                    hiring organisation). Config in the entry: slug = the list URL, optional pages, job_url_pattern, sitemap, max_jobs (default 1000),
//                    jsonld_only (a posting page without JobPosting markup is skipped instead of read by the generic page parser).
//
// The pure pieces (jsonPath, itemsOf, fieldsOf, jobLinks, jobsFromJsonLd, jsonLdMeta) are exported so the tests run them on captured documents.
import { UA } from './useragent.mjs';
import { requireMarkup } from './parse-guard.mjs';
// providers.mjs imports this module and merges genericProviders at its top level; importing it back statically would be a cycle whose
// order depends on which module is loaded first (a test importing this file first hit the TDZ), so the shared helpers load lazily.
const core = () => import('./providers.mjs');
const plain = (html = '') => String(html).replace(/<(?:br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '- ').replace(/<[^>]+>/g, ' ')
  .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decodeEntities = (s = '') => String(s)
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const decode = decodeEntities;
const text = (s = '') => decode(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const plainText = (h) => decode(plain(h));
const num = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : dflt);
const isoDate = (raw = '') => {
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = new Date(s);   // "October 29, 2026" parses as local midnight: format the local date, not the UTC one
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function fetchText(url, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { method, headers: { 'user-agent': UA, accept: 'application/json, text/html;q=0.9, */*;q=0.8', ...headers }, body, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

/** obj at a dot path ("data.jobs", "items.0.title", "locations.*.city" joins every element). */
export function jsonPath(obj, path) {
  if (path == null || path === '') return obj;
  let cur = [obj];
  for (const key of String(path).split('.')) {
    const next = [];
    for (const c of cur) {
      if (c == null) continue;
      if (key === '*') { if (Array.isArray(c)) next.push(...c); else if (typeof c === 'object') next.push(...Object.values(c)); }
      else next.push(c[key]);
    }
    cur = next;
  }
  if (cur.length === 1) return cur[0];
  const vals = cur.filter((v) => v != null);
  return vals.length ? vals : undefined;
}
const str = (v) => (v == null ? '' : Array.isArray(v) ? v.map(str).filter(Boolean).join(', ') : typeof v === 'object' ? str(v.name ?? v.label ?? v.title ?? v.value ?? v.text ?? v.city ?? '') : String(v));

/** The JSON a server-rendered page embeds for its own script: "next_data" = the Next.js <script id="__NEXT_DATA__"> block, else a regular expression with one capture group. */
export function jsonFromHtml(html, how) {
  const m = how === 'next_data'
    ? String(html).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)
    : String(html).match(new RegExp(how, 's'));
  if (!m?.[1]) throw new Error(`paginated_list: no embedded JSON found on the page (json_from_html "${how}")`);
  return m[1];
}

/** The items of one page: JSON (array at list.items, or the first array found) or HTML (every match of the list.items regex). */
export function itemsOf(body, list) {
  if (list.kind === 'json') {
    if (list.json_from_html) body = jsonFromHtml(body, list.json_from_html);
    let data;
    try { data = JSON.parse(body); } catch { throw new Error('paginated_list: the page is not JSON'); }
    const arr = list.items ? jsonPath(data, list.items) : (Array.isArray(data) ? data : Object.values(data).find(Array.isArray));
    return { items: Array.isArray(arr) ? arr : [], total: list.total ? Number(jsonPath(data, list.total)) || 0 : 0 };
  }
  const re = new RegExp(list.items, 'gs');
  return { items: [...body.matchAll(re)].map((m) => m[0]), total: 0 };
}

/** A URL-fragment slug: an id is kept (letters, digits, - _ .), a title is lowercased, de-accented and hyphenated. */
const anchorSlug = (v = '') => String(v).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

/** One item -> job fields. JSON: dot paths. HTML: regexes with one capture group (first match), applied to the item text. */
export function fieldsOf(item, list) {
  const f = list.fields ?? {};
  const pick = (name) => {
    const spec = f[name];
    if (!spec) return '';
    if (list.kind === 'json') return str(jsonPath(item, spec));
    const m = item.match(new RegExp(spec, 's'));
    return m ? text(m[1] ?? m[0]) : '';
  };
  const title = pick('title') || (list.kind === 'json' ? '' : text(item.match(/<a[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? ''));
  let url;
  if (list.url_from === 'anchor') {
    // On-page jobs without their own URL (tabs, accordions): <page url>#<fragment>, stable and distinct per job. The fragment is
    // fields.anchor (an element id, e.g. the tab panel's) when it yields one, else a slug of the title.
    const frag = anchorSlug(pick('anchor')) || anchorSlug(title);
    const page = list.url_base ?? '';
    url = frag && /^https?:/.test(page) ? `${page.split('#')[0]}#${frag}` : '';
  } else {
    url = pick('url');
    if (!url && list.kind === 'html') url = text(item.match(/href="([^"]+)"/)?.[1] ?? '');
    if (url && list.url_base) {
      const dec = decode(url);
      try {
        url = (list.url_join === 'prefix' && !/^https?:\/\//i.test(dec))
          ? new URL(`${list.url_base.replace(/\/+$/, '')}/${dec.replace(/^\/+/, '')}`).href
          : new URL(dec, list.url_base).href;
      } catch { url = ''; }
    }
  }
  const out = { title: text(title), url, location: pick('location'), department: pick('department'), postedAt: isoDate(pick('postedAt')) };
  const desc = pick('description'); if (desc) out.description = list.kind === 'json' ? plainText(desc) : desc;
  const company = pick('company'); if (company) out.company = list.company_suffix ? `${company} ${list.company_suffix}` : company;
  return out;
}

/** The posting links of a list page: absolute, on the page's host (or list of hosts), matching pattern, not the page itself. */
export function jobLinks(html, pageUrl, pattern, hosts, { jsonLinks = false } = {}) {
  const base = new URL(pageUrl);
  const allow = new Set([base.host, ...(hosts ?? [])]);
  const out = new Set();
  // <a href="...">, and with jsonLinks (entry.json_links) also the links a page ships in its inline JSON state ("href":"...",
  // "url":"...": a list rendered by script, e.g. the Jobylon widget whose data the server writes into the page)
  const raws = [...html.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => decode(m[1]))
    .concat(!jsonLinks ? [] : [...html.matchAll(/"(?:href|url|link)"\s*:\s*"(https?:(?:\\?\/|\\u002[fF]){2}[^"\s]+)"/gi)].map((m) => m[1].replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/')));
  for (const raw of raws) {
    let u;
    try { u = new URL(raw, base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !allow.has(u.host)) continue;
    u.hash = '';
    const s = u.href;
    if (s === base.href || s === pageUrl) continue;
    if (pattern.test(u.pathname + u.search)) out.add(s);
  }
  return [...out];
}

/** JSON-LD as employers write it: raw control characters (newlines, tabs) inside strings and trailing commas are common and make JSON.parse fail. */
export function parseJsonLd(raw) {
  try { return JSON.parse(raw); } catch { /* try the tolerant forms below */ }
  const loose = String(raw).replace(/[\u0000-\u001f]+/g, ' ').replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(loose); } catch { return undefined; }
}

/**
 * What a JobPosting declares beyond title and place: pay, contract type and workplace, as the board metadata of the role (job.meta, written to job-meta.json).
 * baseSalary (schema.org MonetaryAmount: currency + value {value | minValue/maxValue, unitText}) becomes "EUR 70000 85000 year", the same shape the ATS
 * providers give (see tools/declared_salary.py), so the board shows the employer's own figure with the right period. A figure the markup does not
 * state clearly (no currency, no unit, a unit of DAY, a non-numeric value) is left out: no salary is better than a guessed one.
 */
export function jsonLdMeta(jp) {
  const out = {};
  const bs = [].concat(jp?.baseSalary ?? []).find((x) => x && typeof x === 'object');
  if (bs) {
    const v = bs.value && typeof bs.value === 'object' ? bs.value : { value: bs.value };
    const unit = { YEAR: 'year', MONTH: 'month', WEEK: 'week', HOUR: 'hour' }[String(v.unitText ?? bs.unitText ?? '').toUpperCase()];
    const num = (x) => { const n = Number(String(x ?? '').replace(/[ ,]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
    const lo = num(v.minValue ?? v.value), hi = num(v.maxValue ?? v.value ?? v.minValue);
    const cur = String(bs.currency ?? '').toUpperCase();
    if (unit && /^[A-Z]{3}$/.test(cur) && lo && hi && lo <= hi) out.salary = `${cur} ${lo} ${hi} ${unit}`;
  }
  const et = [].concat(jp?.employmentType ?? []).filter((x) => typeof x === 'string' && x.trim()).join(', ');
  if (et) out.employment = et;
  if (String(jp?.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE') out.workplace = 'remote';
  return Object.keys(out).length ? out : undefined;
}

/**
 * Every JobPosting in a page's JSON-LD (a single node, @graph, or an ItemList of postings) -> jobs with a URL.
 * `ownPage`: the page is itself one posting's page (a detail page). Most employers' JobPosting nodes carry no url/sameAs/@id
 * (Google does not require one), so a detail page's node falls back to the page's own URL; a list page's nodes need their own.
 */
export function jobsFromJsonLd(html, pageUrl, { ownPage = false } = {}) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data = parseJsonLd(m[1]);
    if (data === undefined) continue;
    const nodes = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      if ([].concat(n['@type'] ?? []).includes('JobPosting')) nodes.push(n);
      for (const k of ['@graph', 'itemListElement', 'item', 'mainEntity']) if (n[k]) walk(n[k]);
    };
    walk(data);
    for (const jp of nodes) {
      const url = jp.url ?? jp.sameAs ?? jp['@id'] ?? (ownPage ? pageUrl : '');
      if (!url || !/^https?:/.test(url)) continue;
      const loc = [].concat(jp.jobLocation ?? []).map((l) => [l?.address?.addressLocality, l?.address?.addressCountry?.name ?? l?.address?.addressCountry].filter(Boolean).join(', ')).filter(Boolean).join(' | ');
      const org = [].concat(jp.hiringOrganization ?? []).map((o) => (typeof o === 'string' ? o : o?.name ?? '')).find(Boolean) ?? '';
      const meta = jsonLdMeta(jp);
      out.push({ title: text(jp.title ?? ''), url, location: loc, department: '', postedAt: isoDate(jp.datePosted ?? ''), description: plainText(jp.description ?? ''), ...(org ? { organization: text(org) } : {}), ...(meta ? { meta } : {}) });
    }
  }
  return out.filter((j) => j.title);
}

const RETRY_AFTER_FAILURE_MS = 6 * 36e5;
const DEFAULT_JOB_PATTERN = /(?:^|\/)(?:jobs?|stellen(?:angebot|anzeige)?e?n?|karriere|careers?|vacanc(?:y|ies)|positions?|offene-stellen|stellenangebote|job-?detail|jobposting)(?:[/?._-]|$)/i;

export const paginatedListConfig = `entry.list for provider "paginated_list":
  url          list URL template with {page} (first_page, default 1) and/or {offset} ((page - first_page) * page_size); required
  kind         "json" | "html"; required
  json_from_html  json only: the page is HTML that embeds its data: "next_data" (Next.js __NEXT_DATA__) or a regex with one capture group holding the JSON
  items        json: dot path to the item array (default: the first array in the document); html: a regular expression (flags gs), each match one item
  fields       { title, url, anchor (url_from "anchor" only), location, department, postedAt, description, company }: json dot paths ("*" joins arrays), html regexes with one capture group
  url_base     base for relative item URLs (default: the list URL)
  url_join     "prefix" joins relative item paths onto url_base even when they start with "/" (Workday externalPath); default uses RFC 3986 new URL()
  url_from     "anchor": jobs that sit on the page itself without a URL of their own (tabs, accordions): each job's URL is
               <url_base or the list URL>#<fragment>, distinct and stable; the fragment is the id captured by fields.anchor
               (html regex with one capture group, e.g. the tab panel's id="(...)") or, without it, a slug of the title.
               Default (unset): the URL comes from fields.url / the item's first href, as before.
  page_size    items per page (default 20): a shorter page ends the walk;  max_pages (default 200);  delay_ms between pages (default 500)
  total        json: dot path to the total count (optional, ends the walk early)
  method, headers, body   request options; {page}/{offset} are substituted in url and body
  company_suffix          appended to the company field, e.g. "(via Board)" for a multi-employer board`;

/** A page as text through the installed fetch (the crawl policy and egress guard), read up to maxBytes (a longer page is cut, not refused). */
export async function readCapped(url, { timeoutMs = 20000, maxBytes = 3e6 } = {}) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) { try { await res.body?.cancel(); } catch { /* nothing to drop */ } throw new Error(`HTTP ${res.status} ${url}`); }
  if (!res.body?.getReader) return { html: (await res.text()).slice(0, maxBytes), url: res.url || url };
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length;
    if (n >= maxBytes) { try { await reader.cancel(); } catch { /* already closed */ } break; }
  }
  return { html: Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, maxBytes).toString('utf8'), url: res.url || url };
}

export const careersPageConfig = `entry for provider "careers_page" (a company's own careers page, read structurally every cycle; crawler/careers-page.mjs):
  slug         the careers list URL; required
  method       the extractor the profiler verified: jsonld | microdata | embedded | links | headings (default: the first that yields)
  pages        more list URLs (other languages, locations) read the same way
  paginate     follow rel="next" / "Next" links (default true), up to max_pages (default 5)
  link_hosts   hosts besides the page's registrable domain whose posting links count (a careers subdomain on another domain)
  max_jobs     default 500`;

export const genericProviders = {
  careers_page: {
    detect: () => null,
    async fetch(slug, entry = {}) {
      if (!/^https?:/.test(slug ?? '')) throw new Error(`careers_page: slug must be the careers list URL.\n${careersPageConfig}`);
      const { extractJobs, nextPageUrl } = await import('./careers-page.mjs');
      const { regDomain, hostOf } = await import('./profiler/detect.mjs');
      const hosts = new Set([...(entry.link_hosts ?? [])].map((h) => String(h).toLowerCase()));
      const doms = new Set([regDomain(hostOf(slug)), ...[...hosts].map(regDomain)]);
      const own = (h) => hosts.has(h) || doms.has(regDomain(h));
      const maxPages = entry.paginate === false ? 1 : num(entry.max_pages, 5);
      const out = new Map();
      const answers = [];
      const queue = [slug, ...(entry.pages ?? []).filter((u) => /^https?:/.test(u ?? ''))];
      const seenPages = new Set();
      for (const start of queue) {
        let url = start;
        for (let n = 0; url && n < maxPages && !seenPages.has(url); n++) {
          seenPages.add(url);
          if (seenPages.size > 1) await sleep(500);
          const page = await readCapped(url);
          answers.push(page.html);
          const { jobs } = extractJobs(page.html, page.url, { method: entry.method ?? null, own });
          const before = out.size;
          for (const j of jobs) if (!out.has(j.url)) out.set(j.url, j);
          if (out.size === before) break;   // a page that adds nothing ends the walk
          url = nextPageUrl(page.html, page.url);
        }
      }
      // No postings at all: the answer must still be a web page; a bare error or maintenance text is not an empty board.
      if (!out.size) requireMarkup(answers.join(' '), /<(?:script|link|a|meta)\b/i, 'careers_page', 'web page markup (script, link, a or meta tags)');
      return [...out.values()].slice(0, num(entry.max_jobs, 500));
    },
    /** The text under an on-page posting's heading (#fragment URLs), else the posting page (JSON-LD, microdata or main text). */
    async fetchDescription(job) {
      if (/#/.test(job.url ?? '')) {
        try {
          const { extractJobs } = await import('./careers-page.mjs');
          const page = await readCapped(job.url.split('#')[0]);
          return extractJobs(page.html, page.url, { method: 'headings' }).jobs.find((j) => j.url === job.url)?.description ?? '';
        } catch { return ''; }
      }
      const { pageDescription } = await core();
      return pageDescription(job);
    },
  },

  paginated_list: {
    detect: () => null,
    async fetch(_slug, entry = {}) {
      const list = entry.list;
      if (!list?.url || !/^(json|html)$/.test(list.kind ?? '')) throw new Error(`paginated_list: entry.list needs url and kind.\n${paginatedListConfig}`);
      const first = list.first_page !== undefined && list.first_page !== null && list.first_page !== '' && Number.isFinite(Number(list.first_page)) && Number(list.first_page) >= 0 ? Number(list.first_page) : 1;
      const size = num(list.page_size, 20), maxPages = num(list.max_pages, 200), delay = num(list.delay_ms, 500);
      const sub = (s, page) => String(s).replace(/\{page\}/g, page).replace(/\{offset\}/g, (page - first) * size);
      const out = new Map();
      let lastKeys = '';
      for (let page = first, n = 0; n < maxPages; page++, n++) {
        if (n) await sleep(delay);
        const url = sub(list.url, page);
        let body;
        try {
          body = await fetchText(url, { method: list.method ?? 'GET', headers: list.headers ?? {}, body: list.body ? sub(list.body, page) : undefined });
        } catch (e) {
          if (n && /^HTTP 4(?:04|10) /.test(e.message)) break;   // a 404/410 past the last page ends the walk; on the first page it is the board's error
          throw e;
        }
        const { items, total } = itemsOf(body, { ...list, url_base: list.url_base ?? url });
        const jobs = items.map((it) => fieldsOf(it, { ...list, url_base: list.url_base ?? url })).filter((j) => j.title && j.url);
        const keys = jobs.map((j) => j.url).join('\n');
        if (!jobs.length || keys === lastKeys) break;   // an empty page, or a page that repeats the previous one (past the end)
        lastKeys = keys;
        for (const j of jobs) if (!out.has(j.url)) out.set(j.url, j);
        if (items.length < size || (total && out.size >= total)) break;
      }
      return [...out.values()];
    },
  },

  jsonld_direct: {
    detect: () => null,
    async fetch(slug, entry = {}) {
      const started = Date.now();
      const pages = [slug, ...(entry.pages ?? [])].filter((u) => /^https?:/.test(u ?? ''));
      if (!pages.length) throw new Error('jsonld_direct: slug must be the careers list URL');
      const pattern = entry.job_url_pattern ? new RegExp(entry.job_url_pattern, 'i') : DEFAULT_JOB_PATTERN;
      // robots.txt, Crawl-delay, logins and opt-outs are the crawl policy's (policy.mjs, installed over fetch by the crawl)
      const { parseJobPage, loadSitemapCache, saveSitemapCache, pageBudget, markIncomplete } = await core();
      const found = new Map();   // url -> job (from the list page's JSON-LD) or null (to fetch)
      const answers = [];
      for (const p of pages) {
        const html = await fetchText(p);
        answers.push(html);
        for (const j of jobsFromJsonLd(html, p)) found.set(j.url, j);
        for (const u of jobLinks(html, p, pattern, entry.link_hosts, { jsonLinks: entry.json_links === true })) if (!found.has(u)) found.set(u, null);
        await sleep(300);
      }
      if (![...found.keys()].length && entry.sitemap) {
        const xml = await fetchText(entry.sitemap, { timeoutMs: 30000 });
        for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) { const u = decode(m[1]).trim(); try { const p = new URL(u); if (pattern.test(p.pathname + p.search)) found.set(u, null); } catch {} }
      }
      // Nothing found anywhere: the list pages must still be web pages (scripts, stylesheets, links or meta tags). A bare maintenance notice
      // is not an empty board.
      if (!found.size) requireMarkup(answers.join(' '), /<(?:script|link|a|meta)\b/i, 'jsonld_direct', 'web page markup (script, link, a or meta tags)');
      const urls = [...found.keys()].slice(0, num(entry.max_jobs, 1000));
      // Posting pages are read once and kept for detail_ttl_hours (default 72), keyed by URL; the list decides what is live.
      const cacheKey = `jsonld_direct:${slug}`;
      const cache = loadSitemapCache(cacheKey), ttl = num(entry.detail_ttl_hours, 72) * 36e5, now = Date.now();
      const todo = urls.filter((u) => !found.get(u) && !(cache[u] && now - cache[u].t < ttl));
      // Page budget (providers.mjs pageBudget): posting fetches stop starting before the board's fetch budget runs out and the cache keeps
      // what was read; the crawl makes an incomplete board due again in the next cycle.
      const budget = pageBudget(entry, started);
      const workers = Math.min(3, Math.max(1, num(entry.page_concurrency, 2)));
      let i = 0;
      await Promise.all(Array.from({ length: workers }, async () => {
        while (i < todo.length) {
          if (budget.spent()) break;
          const u = todo[i++];
          try {
            const html = await fetchText(u, { timeoutMs: budget.pageTimeout(25000) });
            const job = jobsFromJsonLd(html, u, { ownPage: true })[0] ?? (entry.jsonld_only ? null : parseJobPage(html, u));   // jsonld_only: pages without JobPosting markup are not postings
            cache[u] = { t: now, job: job?.title ? { ...job, url: u } : null };
          } catch { if (!cache[u]?.job) cache[u] = { t: now - ttl + RETRY_AFTER_FAILURE_MS, job: null }; }   // a failed fetch is retried in ~6 h, not after the whole TTL
          await sleep(300);
        }
      }));
      for (const k of Object.keys(cache)) if (!found.has(k)) delete cache[k];
      saveSitemapCache(cacheKey, cache);
      const orgPat = entry.org_filter ? new RegExp(entry.org_filter, 'i') : null;
      const out = urls.map((u) => found.get(u) ?? cache[u]?.job).filter((j) => j?.title && (!orgPat || orgPat.test(j.organization ?? '')));
      return markIncomplete(out, Math.max(0, todo.length - i));
    },
  },
};
