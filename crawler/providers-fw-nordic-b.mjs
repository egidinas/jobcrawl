// Three providers read from public job-board endpoints: TalentLink (Lumesse/Cornerstone), Dover (slug form) and the Jobylon embed widget.
// Registry ids: talentlink, dover_slug, jobylon_embed. (`dover` already exists in providers.mjs and only reads app.dover.com/<Company>/careers/<uuid>;
// this file adds the slug forms jobs.dover.com/<slug> and app.dover.com/jobs/<slug>, hence the different id.)
//
// talentlink and dover_slug are re-implementations, in this crawler's shape, of the approaches in career-ops
// (MIT License, (c) 2026 Santiago Fernandez de Valderrama, https://github.com/career-ops-hq/career-ops, providers/talentlink.mjs and
// providers/dover.mjs); no code is copied. jobylon_embed is original (the endpoint was read from the widget page itself).
//
// talentlink: slug = "<foHost>|<siteId>" (e.g. "emea3.recruitmentplatform.com|Q4GFK026203F3VBQB7VV4F6SL"), or a tenant career page URL
//   (https://x.recruitmentplatform.com/<path>/index.html) whose markup names data-lumesse-fo-host / data-lumesse-site-tech-id.
//   The site id of employer pages that only link to the syndicated apply form shows up in `syd_apply.cfm?id=<SITEID>` or
//   `application-form?jobId=<SITEID>-<n>` links; detect() reads both. API: guest login header (username "<siteId>:guest:FO", password "guest"),
//   POST https://<foHost>/fo/rest/jobs?firstResult=N&maxResults=100 body {"searchCriteria":{}}.
// dover_slug: slug = Dover board slug ("avigna"). GET app.dover.com/api/v1/careers-page-slug/<slug> -> {id,name}, then
//   GET app.dover.com/api/v1/careers-page/<uuid>/jobs?limit=300&offset=N (DRF pagination).
// jobylon_embed: slug = "companies/<id>" or "company-groups/<id>". GET https://cdn.jobylon.com/jobs/<slug>/embed/v2/ is an HTML page whose
//   inline script holds `JBL.embed_v2['jobs'] = [ {id, url, title, company, locations_text, departments, published_date, ...}, ... ]`
//   (all jobs; the widget pages client-side, so one request is enough).

import { UA } from './useragent.mjs';
import { currentSignal } from '../core/fetch/context.mjs';

// A pause that ends at once with the abort reason when the board's ambient signal fires.
const sleep = (ms) => new Promise((resolve, reject) => {
  const sig = currentSignal();
  if (sig?.aborted) return reject(sig.reason);
  const t = setTimeout(() => { sig?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(sig.reason); };
  sig?.addEventListener('abort', onAbort, { once: true });
});

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, attempts = 3 } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { method, body, headers: { 'user-agent': UA, ...headers }, signal: currentSignal() ? AbortSignal.any([currentSignal(), AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
      if (res.status === 429 || res.status >= 500) { last = new Error(`HTTP ${res.status}`); last.status = res.status; await sleep(1000 * (i + 1)); continue; }
      if (!res.ok) { const e = new Error(`HTTP ${res.status} for ${url}`); e.status = res.status; throw e; }
      return res;
    } catch (e) {
      if (currentSignal()?.aborted || (e.status && e.status < 500 && e.status !== 429)) throw e;
      last = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw last ?? new Error(`request failed: ${url}`);
}

function markIncomplete(jobs, left, note) {
  Object.defineProperty(jobs, 'incomplete', { value: { left, note }, enumerable: false });
  return jobs;
}

const clean = (s) => (typeof s === 'string' ? s.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim() : '');

// ---------------------------------------------------------------------------------------------------------------------
// TalentLink
const FO_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:recruitmentplatform|lumessetalentlink|sabatalentlink)\.com$/;
const TL_VENDOR_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.recruitmentplatform\.com$/;
const SITE_ID_RE = /^[A-Z0-9]{10,40}$/;
const TL_RESERVED = /^(?:syndicated|apply-app|cdn|static)$/i;

export function talentlinkDetect(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!TL_VENDOR_RE.test(host)) return null;
  const id = url.searchParams.get('id');
  if (/^\/syndicated\//i.test(url.pathname) && id && SITE_ID_RE.test(id)) return `${host}|${id}`;
  const jobId = url.searchParams.get('jobId');
  if (/^\/apply-app\//i.test(url.pathname) && jobId) {
    const m = jobId.match(/^([A-Z0-9]{10,40})-\d+$/);
    if (m) return `${host}|${m[1]}`;
  }
  // A tenant career page: https://x.recruitmentplatform.com/<site path>/index.html (the site id is read from the page at fetch time).
  const segs = url.pathname.split('/').filter(Boolean);
  if (!segs.length || TL_RESERVED.test(segs[0]) || url.pathname.startsWith('/fo/rest/')) return null;
  if (!/^[A-Za-z0-9_/-]+(?:\.html?)?$/.test(url.pathname)) return null;
  return `https://${host}${url.pathname}`;
}

/** Read the FO host and site id from a career page's markup. */
export function parseTalentlinkPage(html) {
  const host = html.match(/data-(?:lumesse|talentlink)-fo-host="([^"]*)"/);
  const site = html.match(/data-(?:lumesse-site|talentlink-fo-site)-tech-id="([^"]*)"/);
  if (!host || !site) throw new Error('talentlink: no FO widget on the page (the older syndicated list is not read)');
  const foHost = host[1].trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
  const siteId = site[1].trim();
  if (!FO_HOST_RE.test(foHost) || !SITE_ID_RE.test(siteId)) throw new Error('talentlink: unexpected FO host / site id on the page');
  return { foHost, siteId };
}

/** Which SLOVLIST fields hold what, from the /jobs/criteria response (LOV<n>.lovName). */
export function parseTalentlinkCriteria(criteria) {
  const location = new Set(); const department = new Set(); const company = new Set();
  for (const [k, v] of Object.entries(criteria && typeof criteria === 'object' ? criteria : {})) {
    const m = k.match(/^LOV(\d+)$/);
    if (!m || !v || typeof v.lovName !== 'string') continue;
    const f = `SLOVLIST${m[1]}`;
    if (/locat|countr|city|region|based at|office|standort|\bland\b|\bort\b|pays|ville|sede|pa[ií]s/i.test(v.lovName)) location.add(f);
    else if (/famil|categor|department|function|funktion|abteilung|area/i.test(v.lovName)) department.add(f);
    else if (/^company$|employer|subsidiar|brand/i.test(v.lovName)) company.add(f);
  }
  return { location, department, company };
}

const toMs = (v) => { if (typeof v === 'number') return v; if (typeof v !== 'string' || !v) return ''; const t = /^\d+$/.test(v) ? Number(v) : Date.parse(v); return Number.isNaN(t) ? '' : t; };

/** One FO jobs response row -> job. `fields` comes from parseTalentlinkCriteria, `detailBase` is the page's details.html (optional). */
export function mapTalentlinkJob(row, { foHost, siteId, fields = parseTalentlinkCriteria(null), detailBase = '' }) {
  const f = row?.jobFields ?? {};
  const id = row?.id ?? f.id;
  const title = clean(f.jobTitle);
  if (!title || id == null || !/^\d+$/.test(String(id))) return null;
  const pick = (set) => [...set].map((k) => clean(f[k])).filter(Boolean);
  const place = [clean(f.SLOCATION), ...pick(fields.location), clean(f.COUNTRYLABEL)].filter(Boolean);
  const location = [...new Set(place)].join(', ');
  const modes = Array.isArray(f.WorkMode) ? f.WorkMode.map((m) => String(m).toLowerCase()) : [];
  const url = detailBase ? `${detailBase}?jobId=${id}`
    : (typeof f.applicationUrl === 'string' && f.applicationUrl.startsWith('https://') ? f.applicationUrl
      : `https://${foHost}/apply-app/pages/application-form?jobId=${siteId}-${id}`);
  const job = { title, url, location: modes.includes('remote') ? `${location} (Remote)`.trim() : location, department: pick(fields.department).join(' | '), postedAt: toMs(f.DPOSTINGSTART), externalId: String(id) };
  const company = pick(fields.company)[0];
  if (company) job.company = company;
  if (f.jobNumber) job.requisitionId = String(f.jobNumber);
  return job;
}

const TALENTLINK_PAGE_SIZE = 100;
const talentlink = {
  detect: talentlinkDetect,
  async fetch(slug, entry = {}) {
    let foHost; let siteId; let detailBase = '';
    if (/^https?:\/\//i.test(slug)) {
      const html = await (await request(slug, { headers: { accept: 'text/html' } })).text();
      ({ foHost, siteId } = parseTalentlinkPage(html));
      detailBase = new URL('details.html', slug.replace(/[^/]*$/, '')).href;
    } else {
      [foHost, siteId] = slug.split('|');
      if (!FO_HOST_RE.test(foHost ?? '') || !SITE_ID_RE.test(siteId ?? '')) throw new Error(`talentlink: bad slug "${slug}"`);
    }
    const headers = { accept: 'application/json', 'content-type': 'application/json', username: `${siteId}:guest:FO`, password: 'guest' };
    const api = `https://${foHost}/fo/rest`;
    let fields = parseTalentlinkCriteria(null);
    try { fields = parseTalentlinkCriteria(await (await request(`${api}/jobs/criteria`, { headers })).json()); } catch { /* locations then come from SLOCATION only */ }
    const maxPages = Math.min(Number.isInteger(entry.max_pages) && entry.max_pages > 0 ? entry.max_pages : 20, 100);
    const out = []; const seen = new Set();
    let total; let more = false;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0) await sleep(1000);
      let json;
      try {
        json = await (await request(`${api}/jobs?firstResult=${page * TALENTLINK_PAGE_SIZE}&maxResults=${TALENTLINK_PAGE_SIZE}&sortBy=DPOSTINGSTART&sortOrder=desc`,
          { method: 'POST', headers, body: JSON.stringify({ searchCriteria: {} }) })).json();
      } catch (e) {
        if (page === 0) throw new Error(`talentlink: ${foHost} site ${siteId} not readable (${e.message})`);
        markIncomplete(out, 1, `page ${page + 1} failed: ${e.message}`);
        break;
      }
      const rows = Array.isArray(json?.jobs) ? json.jobs : (json?.globals?.jobsCount === 0 ? [] : null);
      if (!rows) throw new Error('talentlink: unexpected response (no jobs[])');
      if (page === 0 && json.globals?.jobsCount > 0) total = json.globals.jobsCount;
      for (const r of rows) {
        const j = mapTalentlinkJob(r, { foHost, siteId, fields, detailBase });
        if (j && !seen.has(j.url)) { seen.add(j.url); out.push(j); }
      }
      more = rows.length >= TALENTLINK_PAGE_SIZE && (total === undefined || (page + 1) * TALENTLINK_PAGE_SIZE < total);
      if (!more) break;
    }
    if (more && !out.incomplete) markIncomplete(out, 1, `page cap: ${out.length} of ${total ?? '?'} read`);
    return out;
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Dover (slug forms)
const DOVER_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
const DOVER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOVER_RESERVED = new Set(['api', 'apply', 'jobs', 'static', 'login', 'signup', 'settings', 'admin', 'feed', 'oauth', 'hooks', 'mcp']);

export function doverSlugDetect(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const segs = url.pathname.split('/').filter(Boolean);
  let slug = null;
  if (host === 'jobs.dover.com' && segs.length >= 1 && segs.length <= 2) slug = segs[0];
  else if (host === 'app.dover.com' && segs[0] === 'jobs' && segs.length === 2) slug = segs[1];
  if (!slug || !DOVER_SLUG_RE.test(slug) || DOVER_RESERVED.has(slug.toLowerCase())) return null;
  if (host === 'jobs.dover.com' && /\.[a-z0-9]{2,4}$/i.test(slug)) return null; // sitemap.xml, robots.txt, ...
  return slug.toLowerCase();
}

export function mapDoverLocation(loc) {
  const name = (loc?.location_option?.display_name || loc?.name || '').trim();
  const type = String(loc?.location_type ?? '').toUpperCase();
  if (type === 'REMOTE') return name ? `Remote (${name})` : 'Remote';
  if (type === 'HYBRID') return name ? `${name} (Hybrid)` : 'Hybrid';
  return name;
}

export function mapDoverJob(j, { company }) {
  if (!j || j.is_published === false || j.is_sample === true) return null;
  const title = typeof j.title === 'string' ? j.title.trim() : '';
  if (!title || typeof j.id !== 'string' || !j.id) return null;
  const locs = [...(j.locations ?? [])].sort((a, b) => Number(Boolean(b?.is_primary)) - Number(Boolean(a?.is_primary)));
  const location = [...new Set(locs.map(mapDoverLocation).filter(Boolean))].join(' | ') || (/remote/i.test(j.workplace_type ?? '') ? 'Remote' : '');
  return { title, url: `https://app.dover.com/apply/${encodeURIComponent(company)}/${encodeURIComponent(j.id)}`, location, department: '', postedAt: '', externalId: j.id };
}

const dover_slug = {
  detect: doverSlugDetect,
  async fetch(slug, entry = {}) {
    if (!DOVER_SLUG_RE.test(slug)) throw new Error(`dover_slug: bad slug "${slug}"`);
    const info = await (await request(`https://app.dover.com/api/v1/careers-page-slug/${encodeURIComponent(slug)}`, { headers: { accept: 'application/json' } })).json();
    const id = String(info?.id ?? '');
    if (!DOVER_UUID_RE.test(id)) throw new Error(`dover_slug: no board id for slug "${slug}"`);
    const company = String(info.name || slug).trim() || slug;
    const out = []; let more = false;
    const maxPages = Math.min(Number.isInteger(entry.max_pages) && entry.max_pages > 0 ? entry.max_pages : 5, 20);
    for (let page = 0; page < maxPages; page++) {
      if (page > 0) await sleep(1000);
      const d = await (await request(`https://app.dover.com/api/v1/careers-page/${id}/jobs?limit=300&offset=${page * 300}`, { headers: { accept: 'application/json' } })).json();
      if (!Array.isArray(d?.results)) throw new Error('dover_slug: unexpected response (no results[])');
      for (const r of d.results) { const j = mapDoverJob(r, { company }); if (j) out.push(j); }
      more = Boolean(d.next);
      if (!more) break;
    }
    if (more) markIncomplete(out, 1, 'page cap: the API offered more pages');
    return out;
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Jobylon embed widget
export function jobylonEmbedDetect(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const m = url.pathname.match(host === 'cdn.jobylon.com' ? /^\/jobs\/(companies|company-groups)\/(\d+)\/embed\//
    : host === 'emp.jobylon.com' ? /^\/(companies|company-groups)\/(\d+)(?:\/|$)/ : /^$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

const JS_UNESC = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(['"\\\/])/g, '$1').replace(/\\n/g, ' ');
const MONTHS = { january: 1, januari: 1, february: 2, februari: 2, march: 3, mars: 3, april: 4, may: 5, maj: 5, june: 6, juni: 6, july: 7, juli: 7,
  august: 8, augusti: 8, september: 9, october: 10, oktober: 10, november: 11, december: 12 };
export function parseJobylonDate(s) {
  const m = String(s ?? '').trim().toLowerCase().match(/^(\d{1,2})\.? (\p{L}+) (\d{4})$/u);
  const mon = m && MONTHS[m[2]];
  return mon ? `${m[3]}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}` : '';
}

/** Parse the embed page: every job object inside `JBL.embed_v2['jobs'] = [ ... ];`. Throws when the marker is missing. */
export function parseJobylonEmbed(html) {
  const start = html.indexOf("JBL.embed_v2['jobs']");
  if (start < 0) throw new Error('jobylon_embed: no job list in the widget page');
  // The container must be an array assignment: `= null` is a changed payload, not an empty board.
  if (!/^\s*=\s*\[/.test(html.slice(start + "JBL.embed_v2['jobs']".length, start + 64))) throw new Error('jobylon_embed: the job list is not an array assignment (payload changed?)');
  const end = html.indexOf('];', start);
  // ...and it must be closed: an unterminated array is a truncated or changed page, not an empty board.
  if (end < 0) throw new Error('jobylon_embed: the job list is never closed (page truncated or payload changed?)');
  const block = html.slice(start, end < 0 ? undefined : end);
  const jobs = [];
  for (const part of block.split(/\n\s*\{\s*\n\s*id:/).slice(1)) {
    const str = (k) => { const m = part.match(new RegExp(`(?:^|\\n)\\s*${k}:\\s*'((?:[^'\\\\\\n]|\\\\.)*)'`)); return m ? JS_UNESC(m[1]).trim() : ''; };
    const id = (part.match(/^\s*'(\d+)'/) ?? [])[1];
    const url = str('url');
    const title = str('title');
    if (!id || !url.startsWith('/jobs/') || !title) continue;
    if (/is_internal:\s*true/.test(part)) continue;
    const deps = (part.match(/departments:\s*\[([^\]]*)\]/) ?? [])[1] ?? '';
    const department = [...deps.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => JS_UNESC(m[1]).trim()).filter(Boolean).join(' | ');
    jobs.push({ title, url: `https://emp.jobylon.com${url}`, company: str('company'), location: str('locations_text'), department,
      postedAt: parseJobylonDate(str('published_date')), externalId: id, employmentType: str('employment_type') });
  }
  return jobs;
}

const jobylon_embed = {
  detect: jobylonEmbedDetect,
  async fetch(slug) {
    if (!/^(?:companies|company-groups)\/\d+$/.test(slug)) throw new Error(`jobylon_embed: bad slug "${slug}"`);
    const html = await (await request(`https://cdn.jobylon.com/jobs/${slug}/embed/v2/?target=jobylon-jobs-widget&page_size=1000`, { headers: { accept: 'text/html' } })).text();
    return parseJobylonEmbed(html);
  },
};

export const fwNordicBProviders = { talentlink, dover_slug, jobylon_embed };
