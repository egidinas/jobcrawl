// Providers: Recman, Yobber, Verismo, Ripplehire (+ the pure helper rmkDomainFromUrl for branded SAP SuccessFactors RMK sites).
//
// Re-implemented against the live public endpoints (2026-12-08). Request shapes were found by reading each vendor's own public
// page and its public JavaScript bundle; no third-party scraper code was used or copied.
// Shape: { detect(url) -> slug|null, async fetch(slug, entry = {}) -> [{ title, url, location, department, postedAt, ... }] }
//
// Registry id: slug convention, what is read
//   recman      slug = board host ("mkmanning.recman.io"; also *.recman.no, *.recman.page).
//               Reads <host>/sitemap.xml (the open /job/<id> URLs, newest first), then each job page's schema.org JobPosting
//               JSON-LD (title, datePosted, locality). The SPA list itself needs a CSRF-bound API, so it is not used.
//               ~1 request/second; entry.max_jobs caps the detail reads (default 150, a capped walk is marked in `partial`).
//   yobber      slug = company slug in the board path ("calix-ab-10124" from https://nya.yobber.se/calix-ab-10124/jobs).
//               Reads the Supabase PostgREST API the SPA itself calls (companies_public by slug, then job_listings by company_id,
//               only the public columns the SPA selects). The project URL and its public anon (browser) key are read at run time
//               from the page's own JavaScript bundle; entry.supabase_url / entry.supabase_anon_key override.
//   verismo     slug = tenant ("rmsswe" from https://rmsswe.verismo.hr/jobs). Server-rendered HTML table on /jobs
//               (title link /jobs/ad/<id>, country, place, last application date -> no postedAt).
//   ripplehire  slug = "<tenant>:<token>" ("ltimindtree:xviyQvbnyYZdGtozXoNm"); the token is the public career-site token in the
//               candidate page URL (?token=...&source=CAREERSITE). Reads POST <tenant>.ripplehire.com/candidate/candidatejobsearch
//               (form field careerSiteUrlParams = JSON {page, search, token, source, pagesize}), Accept: application/json.
//   rmkDomainFromUrl(url): pure; branded RMK board origin from a *.jobs2web.com map/iframe URL (params jobdomain, parentURL).
//
// Read-only GETs (one POST for Ripplehire's search, which is how its page reads the list) to public endpoints, ~1 request/second per host.

import { UA } from './useragent.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_TIMEOUT = 20000;

async function http(url, { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const res = await fetch(url, {
    method, body,
    headers: { 'User-Agent': UA, ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res;
}
const httpText = async (url, o) => (await http(url, o)).text();

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ouml: 'ö', auml: 'ä', aring: 'å', uuml: 'ü', Ouml: 'Ö', Auml: 'Ä',
  Aring: 'Å', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', oslash: 'ø', aelig: 'æ', ndash: '–', mdash: '—',
};
export function decodeEntities(s = '') {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? m;
  });
}
export function stripHtml(html = '') {
  return decodeEntities(String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\r\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const clip = (s, n = 1500) => (s.length > n ? s.slice(0, n) : s);

// ---------------------------------------------------------------- Recman

const RECMAN_HOST = /^https?:\/\/([a-z0-9][a-z0-9-]*\.recman\.(?:io|no|page|se))(?:[/:?#]|$)/i;
const RECMAN_RESERVED = new Set(['www', 'app', 'api', 'cdn', 'cp-analytics', 'admin', 'support', 'static']);

export function recmanSlug(url) {
  const m = String(url || '').match(RECMAN_HOST);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (RECMAN_RESERVED.has(host.split('.')[0])) return null;
  const path = String(url || '').match(/^https?:\/\/[^/]+([^?#]*)/i)?.[1] ?? '';
  if (/\/(?:register\.php|sign-up)(?:\/|$)/i.test(path)) return null;   // candidate sign-up pages are no board
  return host;
}

export function recmanSitemapJobIds(xml = '') {
  const ids = [];
  for (const m of xml.matchAll(/<loc>\s*[^<]*?\/job\/(\d+)\s*<\/loc>/gi)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/** The schema.org JobPosting object of a Recman job page, or null. */
export function recmanJobPosting(html = '') {
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]);
      for (const o of Array.isArray(j) ? j : [j]) if (o && o['@type'] === 'JobPosting') return o;
    } catch { /* next block */ }
  }
  return null;
}

export function recmanItemToJob(posting, origin, id) {
  if (!posting || !posting.title) return null;
  const addr = posting.jobLocation?.address || {};
  const location = [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter((x) => x && typeof x === 'string').join(', ')
    || (addr.postalCode ? String(addr.postalCode) : '');
  const job = {
    title: decodeEntities(String(posting.title)).trim(),
    url: `${origin}/job/${id}`,
    location,
    department: '',
    postedAt: typeof posting.datePosted === 'string' ? posting.datePosted.slice(0, 10) : '',
    company: posting.hiringOrganization?.name || '',
    description: clip(stripHtml(posting.description || '')),
  };
  if (posting.employmentType) job.employmentType = [].concat(posting.employmentType).join(',');
  if (posting.validThrough) job.validThrough = String(posting.validThrough).slice(0, 10);
  return job;
}

// ---------------------------------------------------------------- Yobber

const YOBBER_RESERVED = new Set(['assets', 'api', 'auth', 'login', 'admin', 'static', 'favicon.ico', 'jobs', 'employer', 'privacy', 'terms', 'about', 'blog', 'help']);

export function yobberSlug(url) {
  const m = String(url || '').match(/^https?:\/\/(?:nya\.|www\.)?yobber\.se\/([a-z0-9][a-z0-9-]*)(?:[/?#]|$)/i);
  if (!m) return null;
  const s = m[1].toLowerCase();
  return YOBBER_RESERVED.has(s) ? null : s;
}

const YOBBER_COLS = 'id,title,description,location,municipality,city,profession,employment_type,work_location_type,application_deadline,created_at';

export function yobberItemToJob(row, slug) {
  if (!row || !row.title) return null;
  const location = [row.city || row.municipality, row.location].filter((x, i, a) => x && a.indexOf(x) === i).join(', ');
  const job = {
    title: String(row.title).trim(),
    url: `https://nya.yobber.se/${slug}/jobs/${row.id}`,
    location,
    department: row.profession || '',
    postedAt: typeof row.created_at === 'string' ? row.created_at.slice(0, 10) : '',
    description: clip(stripHtml(row.description || '')),
  };
  if (row.employment_type) job.employmentType = row.employment_type;
  if (row.work_location_type) job.workLocationType = row.work_location_type;
  if (row.application_deadline) job.validThrough = row.application_deadline;
  return job;
}

/** Supabase project URL and public anon key from the SPA's main bundle (text of the bundle). */
export function yobberSupabaseFromBundle(js = '') {
  const url = js.match(/https:\/\/[a-z0-9]+\.supabase\.co(?![A-Za-z0-9-]|\.[A-Za-z0-9])/i)?.[0];   // the complete project host, not a prefix of a longer one
  const key = js.match(/["'`](eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})["'`]/)?.[1];
  return url && key ? { url, key } : null;
}

let yobberCfg = null;
async function yobberConfig(entry) {
  if (entry.supabase_url && entry.supabase_anon_key) return { url: entry.supabase_url, key: entry.supabase_anon_key };
  if (yobberCfg) return yobberCfg;
  const html = await httpText('https://nya.yobber.se/');
  const bundles = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  // The entry module ("main-*") is the one that carries the client config; the others are vendor chunks.
  bundles.sort((a, b) => (/\/main-/.test(b) ? 1 : 0) - (/\/main-/.test(a) ? 1 : 0));
  for (const b of bundles.slice(0, 3)) {
    await sleep(1000);
    const cfg = yobberSupabaseFromBundle(await httpText(`https://nya.yobber.se${b}`, { timeoutMs: 40000 }));
    if (cfg) return (yobberCfg = cfg);
  }
  throw new Error('yobber: public Supabase config not found in the page bundles');
}

// ---------------------------------------------------------------- Verismo

export function verismoSlug(url) {
  const m = String(url || '').match(/^https?:\/\/([a-z0-9][a-z0-9-]*)\.verismo\.hr(?:[/:?#]|$)/i);
  if (!m) return null;
  const s = m[1].toLowerCase();
  return ['www', 'static', 'app', 'api'].includes(s) ? null : s;
}

export function verismoParseList(html = '', origin) {
  const jobs = [];
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const a = row.match(/<a[^>]+href=(["'])(\/jobs\/ad\/[^"'#?]+)\1[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => stripHtml(c[1]));
    // columns: Title | Country | [Region] | Place | Last application date  (the optional column varies per tenant)
    const deadline = cells.find((c) => /^\d{4}-\d{2}-\d{2}$/.test(c)) || '';
    const rest = cells.slice(1).filter((c) => c && c !== deadline);
    jobs.push({
      title: stripHtml(a[3]),
      url: origin + a[2],
      location: rest.reverse().join(', '),
      department: '',
      postedAt: '',
      validThrough: deadline,
    });
  }
  return jobs;
}

// ---------------------------------------------------------------- Ripplehire

export function ripplehireSlug(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const m = u.hostname.match(/^([a-z0-9][a-z0-9-]*)\.ripplehire\.com$/i);
  if (!m || ['www', 'app', 'api'].includes(m[1].toLowerCase())) return null;
  const token = u.searchParams.get('token');
  if (!token || !/^[A-Za-z0-9]{8,64}$/.test(token)) return null;
  return `${m[1].toLowerCase()}:${token}`;
}

export function ripplehireItemToJob(item, tenant, token, source = 'CAREERSITE') {
  if (!item || !item.jobTitle) return null;
  const id = item.jobSeq || item.jobId;
  return {
    title: String(item.jobTitle).trim(),
    url: `https://${tenant}.ripplehire.com/candidate/?token=${token}&lang=en&source=${source}#detail/job/${id}`,
    location: item.locations || item.jobLocation || '',
    department: item.bussinessUnit || '',
    postedAt: item.jobPostingDate ? String(item.jobPostingDate).slice(0, 10) : '',
    jobCode: item.jobCode || '',
    experience: item.jobReqExp || '',
  };
}

// ---------------------------------------------------------------- SuccessFactors RMK on a branded domain

/**
 * Branded RMK board origin from a jobs2web URL, e.g.
 * https://rmk-map-12.jobs2web.com/map/?esid=..&jobdomain=www.careerprofile.epiroc.com&.. -> https://www.careerprofile.epiroc.com
 * Uses the `jobdomain` param, else the origin of `parentURL`. Returns null for anything else (the jobs2web host itself is no brand).
 */
export function rmkDomainFromUrl(url) {
  let u;
  try { u = new URL(String(url).trim()); } catch { return null; }
  if (!/(^|\.)jobs2web\.com$/i.test(u.hostname)) return null;
  const host = (s) => {
    const t = String(s || '').trim();
    if (!t) return null;
    try {
      const h = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`).hostname.toLowerCase();
      return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) && !/(^|\.)jobs2web\.com$/.test(h) ? h : null;
    } catch { return null; }
  };
  const h = host(u.searchParams.get('jobdomain')) || host(u.searchParams.get('parentURL'));
  return h ? `https://${h}` : null;
}

// ---------------------------------------------------------------- registry

export const fwNordicCProviders = {
  recman: {
    detect: recmanSlug,
    async fetch(slug, entry = {}) {
      const origin = `https://${slug}`;
      const sitemap = await httpText(`${origin}/sitemap.xml`);
      const ids = recmanSitemapJobIds(sitemap).sort((a, b) => Number(b) - Number(a));
      if (!/<urlset/i.test(sitemap)) throw new Error(`recman: no sitemap at ${origin}`);
      const max = Number(entry.max_jobs) > 0 ? Number(entry.max_jobs) : 150;
      const jobs = [];
      let failed = 0;
      for (const id of ids.slice(0, max)) {
        await sleep(1000);
        try {
          const job = recmanItemToJob(recmanJobPosting(await httpText(`${origin}/job/${id}`)), origin, id);
          if (job) jobs.push(job); else failed++;   // a 200 page without a JobPosting payload is unreadable, so the board is marked partial
        } catch { failed++; }
      }
      if (ids.length && !jobs.length) throw new Error(`recman: ${ids.length} sitemap jobs, none readable (${failed} failed)`);
      if (ids.length > max || failed) jobs.partial = { listed: ids.length, read: jobs.length, failed };
      return jobs;
    },
  },

  yobber: {
    detect: yobberSlug,
    async fetch(slug, entry = {}) {
      const cfg = await yobberConfig(entry);
      const headers = { apikey: cfg.key, Authorization: `Bearer ${cfg.key}`, Accept: 'application/json' };
      const rest = (q) => `${cfg.url}/rest/v1/${q}`;
      const comp = await (await http(rest(`companies_public?select=id,name,slug&slug=eq.${encodeURIComponent(slug)}`), { headers })).json();
      if (!Array.isArray(comp)) throw new Error('yobber: unexpected companies_public answer');
      if (!comp.length) throw new Error(`yobber: unknown company slug ${slug}`);
      const jobs = [];
      for (let page = 0; page < 10; page++) {
        await sleep(1000);
        const rows = await (await http(rest(`job_listings?select=${YOBBER_COLS}&company_id=eq.${comp[0].id}&is_active=eq.true&is_unlisted=eq.false&order=created_at.desc&limit=200&offset=${page * 200}`), { headers })).json();
        if (!Array.isArray(rows)) throw new Error('yobber: unexpected job_listings answer');
        for (const r of rows) { const j = yobberItemToJob(r, slug); if (j) { j.company = comp[0].name; jobs.push(j); } }
        if (rows.length < 200) break;
      }
      return jobs;
    },
  },

  verismo: {
    detect: verismoSlug,
    async fetch(slug) {
      const origin = `https://${slug}.verismo.hr`;
      const html = await httpText(`${origin}/jobs`);
      if (!/verismo/i.test(html)) throw new Error(`verismo: ${origin}/jobs is not a Verismo page`);
      return verismoParseList(html, origin);
    },
  },

  ripplehire: {
    detect: ripplehireSlug,
    async fetch(slug, entry = {}) {
      const [tenant, token] = slug.split(':');
      if (!tenant || !token) throw new Error('ripplehire: slug must be "<tenant>:<token>"');
      const source = entry.source || 'CAREERSITE';
      const size = 50;
      const cap = Number(entry.max_pages) > 0 ? Number(entry.max_pages) : 100;
      const jobs = [];
      const seen = new Set();
      let total = Infinity;
      for (let page = 0; page < cap && jobs.length < total; page++) {
        if (page) await sleep(1000);
        const params = JSON.stringify({ page, search: '*:*', token, source, pagesize: size });
        const res = await http(`https://${tenant}.ripplehire.com/candidate/candidatejobsearch`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: new URLSearchParams({ careerSiteUrlParams: params, lang: 'en' }).toString(),
          timeoutMs: 40000,
        });
        const data = await res.json();
        if (data.errorStatus && data.errorStatus !== 'success') throw new Error(`ripplehire: ${data.errorStatus}`);
        if (!Array.isArray(data.jobVoList)) throw new Error('ripplehire: no jobVoList in answer');
        total = Number(data.totalJobCount) || 0;
        let fresh = 0;
        for (const it of data.jobVoList) {
          const j = ripplehireItemToJob(it, tenant, token, source);
          if (j && !seen.has(j.url)) { seen.add(j.url); jobs.push(j); fresh++; }
        }
        if (!fresh) break;
      }
      if (jobs.length < total && Number.isFinite(total)) jobs.partial = { total, read: jobs.length };
      return jobs;
    },
  },
};

// A SuccessFactors Recruiting Marketing (RMK) career site on a branded host: its pages run the j2w scripts served from rmkcdn
// (jobs2web, SAP's RMK product). Both signs are required; a page that only mentions SuccessFactors in a link is not the board itself.
export function isRmkPage(html = '') {
  return /\bj2w\.[A-Za-z]/.test(html) && /rmkcdn\.successfactors\.com|\/platform\/js\/j2w/i.test(html);
}
