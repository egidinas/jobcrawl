// Providers adopted from kalil0321/ats-scrapers, batch "adopt-a": Homerun, Hireology, isolved Hire, ClearCompany, Keka.
//
// Adapted from kalil0321/ats-scrapers (MIT, Copyright (c) 2026 Kalil Bouzigues), src/ats_scrapers/scrapers/{homerun,hireology,isolved_hire,
// clearcompany,keka}.py: the endpoints and the field mapping were taken from those scrapers; the code is a fresh JavaScript implementation in
// this crawler's shape ({ detect(url), fetch(slug) } -> [{ title, url, location, department, postedAt }]). Verified against live boards 2026-12-09.
//
//   homerun       Homerun career sites. Public Atom feed https://feed.homerun.co/<company> (every published job, with its text).
//                 slug = company name (label of <company>.homerun.co). A company that does not exist is sent to 404.homerun.co (thrown).
//                 Open applications ("Open sollicitatie") are no postings and are left out.
//   hireology     Hireology (US dealerships and franchises). https://api.hireology.com/v2/public/careers/<tenant>?page=N&page_size=1000 answers
//                 without a token. slug = tenant, as in careers.hireology.com/<tenant>.
//   isolvedhire   isolved Hire (the ApplicantPro platform on its own host <tenant>.isolvedhire.com): the jobs page names the domain id, then
//                 /core/jobs/<domainId> answers every vacancy as JSON. slug = tenant.
//   clearcompany  ClearCompany hosted career sites https://apply.clearcompany.com/<site>: the page names a site id, careers-api.clearcompany.com
//                 lists the openings (0-based pages of 100, with the text). slug = site.
//   keka          Keka employer portals https://<tenant>.keka.com/careers[/<portal>]: the page names the portal identifier, then
//                 /careers/api/embedjobs/<portal>/active/<identifier> lists the active jobs. slug = "<host>" or "<host>/<portal>".

import { get, getText, getJson, stripTags, clean, isoDay, monDayYear, isLabel, hostOf, walkPages } from './adopt-util.mjs';

const subLabel = (u, domain) => {
  const h = hostOf(u);
  if (!h.endsWith(`.${domain}`)) return null;
  const rest = h.slice(0, -domain.length - 1);
  return isLabel(rest) ? rest : null;
};

// ---------------------------------------------------------------------------------------------------------------------------------
// Homerun

const HOMERUN_PLATFORM = new Set(['www', 'app', 'api', 'feed', 'cdn', 'proxy', '404', 'help', 'status', 'assets', 'static']);
const HOMERUN_OPEN_APPLICATION = /\bopen\s+(?:job\s+)?(?:sollicitatie|applications?)\b|\b(?:unsolicited|spontaneous)\s+applications?\b|\bspontane?\s+(?:sollicitatie|bewerbung)\b|\bcandidature\s+spontan[ée]e\b|\binitiativ(?:e|-)?\s*-?\s*bewerb|\bexpressions?\s+of\s+interest\b|\bsollicitatieformulier\b|^\s*solliciteer\b/i;

/** Same-length copy of `s` with the bodies of CDATA sections blanked, so tag positions can be found outside CDATA (one indexOf scan). */
function blankCdata(s) {
  let out = '', i = 0;
  for (;;) {
    const a = s.indexOf('<![CDATA[', i);
    if (a < 0) return out + s.slice(i);
    const b = s.indexOf(']]>', a + 9);
    if (b < 0) return out + s.slice(i, a) + ' '.repeat(s.length - a);
    out += s.slice(i, a) + ' '.repeat(b + 3 - a);
    i = b + 3;
  }
}
/** Text of the first <tag ...>..</tag> (CDATA unwrapped, entities decoded); `skel` is blankCdata(block) with the same indices. */
function xmlText(block, skel, tag) {
  const a = skel.indexOf(`<${tag}`);
  if (a < 0) return '';
  const open = skel.indexOf('>', a);
  if (open < 0 || skel[open - 1] === '/') return '';
  const end = skel.indexOf(`</${tag}>`, open);
  if (end < 0) return '';
  let v = block.slice(open + 1, end);
  const c = v.indexOf('<![CDATA[');
  if (c >= 0) { const e = v.indexOf(']]>', c); v = v.slice(c + 9, e < 0 ? v.length : e); }
  return clean(stripTags(v));
}
/** href of the alternate <link> of an entry. */
function xmlLinkHref(skel) {
  for (let i = 0; ;) {
    const a = skel.indexOf('<link', i);
    if (a < 0) return '';
    const e = skel.indexOf('>', a);
    if (e < 0) return '';
    const tag = skel.slice(a, e + 1);
    if (!/\brel="(?!alternate")/.test(tag)) { const m = /\bhref="([^"]+)"/.exec(tag); if (m) return m[1].replace(/&amp;/g, '&'); }
    i = e + 1;
  }
}

/** A Homerun Atom feed -> postings. Throws when the answer is no Atom feed, or when entries are listed and none can be read. */
export function parseHomerunFeed(xml) {
  const text = String(xml);
  if (!/<feed\b[^>]*www\.w3\.org\/2005\/Atom/.test(text.slice(0, 2000))) throw new Error('homerun: the answer is not an Atom feed');
  const parts = text.split('<entry>').slice(1);
  const out = [];
  let listed = 0;
  for (const raw of parts) {
    const block = raw.slice(0, raw.indexOf('</entry>') < 0 ? raw.length : raw.indexOf('</entry>'));
    const skel = blankCdata(block);
    const title = xmlText(block, skel, 'title');
    if (HOMERUN_OPEN_APPLICATION.test(title)) continue;
    listed++;
    const id = xmlText(block, skel, 'id');
    const url = xmlLinkHref(skel);
    if (!/^job_[A-Za-z0-9]{1,64}$/.test(id) || !title || !/^https?:\/\//i.test(url)) continue;
    const named = (tag) => { const i = skel.indexOf(`<${tag}>`); if (i < 0) return ''; const v = xmlText(block.slice(i), skel.slice(i), 'name'); return v.toLowerCase() === 'other' ? '' : v; };
    out.push({
      title, url, id,
      location: named('location'),
      department: named('department'),
      postedAt: isoDay(xmlText(block, skel, 'updated').replace(' ', 'T')),
      employmentType: named('type'),
    });
  }
  if (listed && !out.length) throw new Error(`homerun: the feed lists ${listed} jobs and none could be read`);
  return out;
}

export function homerunCompany(u) {
  const s = String(u ?? '');
  let url; try { url = new URL(s); } catch { return null; }
  const h = url.hostname.toLowerCase();
  if (h === 'feed.homerun.co') { const seg = url.pathname.split('/').filter(Boolean)[0]; return seg && isLabel(seg) && !HOMERUN_PLATFORM.has(seg.toLowerCase()) ? seg.toLowerCase() : null; }
  const l = subLabel(s, 'homerun.co');
  return l && !HOMERUN_PLATFORM.has(l.toLowerCase()) && !l.includes('.') ? l.toLowerCase() : null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Hireology

const HIREOLOGY_PAGE = 1000;

export function mapHireologyJob(j, tenant) {
  const id = String(j?.id ?? '');
  const title = clean(j?.name);
  if (!id || !title) return null;
  if (typeof j.status === 'string' && !/^open$/i.test(j.status)) return null;
  const loc = (Array.isArray(j.locations) ? j.locations : []).map((l) => [clean(l?.city), clean(l?.state)].filter(Boolean).join(', ')).filter(Boolean);
  const url = /^https:\/\/careers\.hireology\.com\//i.test(j.career_site_url ?? '') ? j.career_site_url : `https://careers.hireology.com/${tenant}/${id}/description`;
  return {
    title, url, id,
    location: [...new Set(loc)].join('; ') + (j.remote === true && !loc.length ? 'Remote' : ''),
    department: clean(j.job_family?.name),
    postedAt: isoDay(j.created_at),
    company: clean(j.organization?.name),
    employmentType: clean(j.employment_status),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// isolved Hire (ApplicantPro platform)

export function isolvedDomainId(html) { return String(html).match(/\bdomainId\s*:\s*(\d{1,10})\b/)?.[1] ?? ''; }
export function mapIsolvedJobs(data, tenant) {
  if (!data || data.success !== true || !Array.isArray(data.data?.jobs)) throw new Error(`isolvedhire: ${tenant} answered ${JSON.stringify(data)?.slice(0, 120)}`);
  const out = [];
  for (const r of data.data.jobs) {
    const id = String(r?.id ?? ''), title = clean(r?.title);
    if (!id || !title) continue;
    const own = /^https:\/\/[a-z0-9-]+\.isolvedhire\.com\/jobs\/\d+$/i.test(r.jobUrl ?? '');
    out.push({
      title, id,
      url: own ? r.jobUrl : `https://${tenant}.isolvedhire.com/jobs/${id}`,
      location: clean(r.jobLocation || [r.city, r.abbreviation, r.iso3].filter(Boolean).join(', ')),
      department: clean(r.orgTitle),
      postedAt: monDayYear(r.startDateRef),
      employmentType: clean(r.employmentType),
    });
  }
  if (data.data.jobs.length && !out.length) throw new Error(`isolvedhire: ${tenant} lists ${data.data.jobs.length} jobs and none could be read`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// ClearCompany

const CC_SITE = /\bdata-site-id="([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
export function mapClearCompanyRows(rows) {
  const out = [];
  for (const r of rows) {
    const id = String(r?.id ?? ''), title = clean(r?.positionTitle);
    const url = String(r?.applyLink ?? '');
    if (!id || !title || !/^https:\/\//i.test(url)) continue;
    const places = (Array.isArray(r.locations) ? r.locations : []).map((l) => [clean(l?.city), clean(l?.subdivision), clean(l?.country)].filter(Boolean).join(', ')).filter(Boolean);
    out.push({
      title, url, id,
      location: clean(r.location) || [...new Set(places)].join('; '),
      department: clean(r.departmentName),
      postedAt: isoDay(r.postedDate),
      company: clean(r.brandName),
      requisition: clean(r.userDefinedId),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Keka

const KEKA_HOST = /^[a-z0-9][a-z0-9-]{0,61}\.keka\.com$/;
const KEKA_ID = /\/ats\/documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/careerportal\/|\/careers\/api\/embedjobs\/js\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const KEKA_NOT_TENANT = new Set(['www', 'app', 'login', 'api', 'help', 'support', 'static', 'cdn', 'status', 'blog', 'docs']);

/** "<host>" or "<host>/<portal>" from a Keka careers URL (https://<tenant>.keka.com/careers[/<portal>]), or null. */
export function kekaSlug(u) {
  let url; try { url = new URL(String(u)); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !KEKA_HOST.test(host) || KEKA_NOT_TENANT.has(host.split('.')[0])) return null;
  const seg = url.pathname.split('/').filter(Boolean);
  if (!seg.length || seg[0].toLowerCase() !== 'careers' || seg.length > 2) return null;
  if (seg.length === 2) return /^[a-z0-9][\w-]*$/i.test(seg[1]) ? `${host}/${seg[1].toLowerCase()}` : null;
  return host;
}
export function mapKekaJobs(arr, base) {
  if (!Array.isArray(arr)) throw new Error('keka: the embedjobs answer is not a list');
  const out = [];
  for (const j of arr) {
    const id = String(j?.id ?? '').trim(), title = clean(j?.title);
    if (!/^\d+$/.test(id) || !title) continue;
    const places = (Array.isArray(j.jobLocations) ? j.jobLocations : []).map((l) => [clean(l?.city || l?.name), clean(l?.state), clean(l?.countryName)].filter(Boolean).join(', ')).filter(Boolean);
    out.push({
      title, id, url: `${base}/jobdetails/${id}`,
      location: [...new Set(places)].join('; '),
      department: clean(j.departmentName),
      postedAt: isoDay(j.publishedOn),
    });
  }
  if (arr.length && !out.length) throw new Error(`keka: ${arr.length} jobs listed and none could be read`);
  return out;
}

export const adoptAProviders = {
  homerun: {
    detect: homerunCompany,
    async fetch(slug) {
      if (!isLabel(slug) || HOMERUN_PLATFORM.has(slug.toLowerCase())) throw new Error(`homerun: bad company "${slug}"`);
      let res;
      try { res = await get(`https://feed.homerun.co/${slug.toLowerCase()}`, { accept: 'application/atom+xml, application/xml;q=0.9, text/html;q=0.8' }); }
      catch (e) { throw new Error(`homerun: ${slug}: ${e.message}`); }
      if (hostOf(res.url) === '404.homerun.co') throw new Error(`homerun: no company "${slug}"`);
      return parseHomerunFeed(res.text);
    },
  },

  hireology: {
    detect: (u) => {
      const m = /^https?:\/\/(?:careers\.hireology\.com\/([\w-]{1,80})(?:[/?#]|$)|api\.hireology\.com\/v2\/public\/careers\/([\w-]{1,80})(?:[/?#]|$))/i.exec(String(u));
      const s = m?.[1] ?? m?.[2];
      return s && !/^(api|assets|static|login)$/i.test(s) ? s.toLowerCase() : null;
    },
    async fetch(slug) {
      if (!/^[\w-]{1,80}$/.test(slug)) throw new Error(`hireology: bad tenant "${slug}"`);
      const rows = await walkPages(`hireology ${slug}`, async (n) => {
        const d = await getJson(`https://api.hireology.com/v2/public/careers/${encodeURIComponent(slug)}?page=${n}&page_size=${HIREOLOGY_PAGE}`, `hireology ${slug}`);
        if (!Array.isArray(d?.data) || !Number.isInteger(d.count)) throw new Error(`hireology: ${slug}: unexpected answer (no data list / count)`);
        if (d.page !== n) throw new Error(`hireology: ${slug}: asked page ${n}, got ${d.page}`);
        return { rows: d.data, total: d.count };
      }, { key: (r) => String(r?.id) });
      const jobs = rows.map((r) => mapHireologyJob(r, slug)).filter(Boolean);
      if (rows.length && !jobs.length) throw new Error(`hireology: ${slug}: ${rows.length} jobs listed and none could be read`);
      return jobs;
    },
  },

  isolvedhire: {
    detect: (u) => { const l = subLabel(String(u), 'isolvedhire.com'); return l && !['www', 'app', 'api', 'login', 'static', 'cdn'].includes(l.toLowerCase()) ? l.toLowerCase() : null; },
    async fetch(slug) {
      if (!isLabel(slug)) throw new Error(`isolvedhire: bad tenant "${slug}"`);
      const origin = `https://${slug.toLowerCase()}.isolvedhire.com`;
      let page;
      try { page = await getText(`${origin}/jobs/`, 'text/html'); } catch (e) { throw new Error(`isolvedhire: ${slug}: ${e.message}`); }
      const domainId = isolvedDomainId(page);
      if (!domainId) throw new Error(`isolvedhire: no domain id on ${origin}/jobs/`);
      return mapIsolvedJobs(await getJson(`${origin}/core/jobs/${domainId}?getParams=%7B%7D`, `isolvedhire ${slug}`), slug.toLowerCase());
    },
  },

  clearcompany: {
    detect: (u) => {
      const m = /^https?:\/\/apply\.clearcompany\.com\/([\w-]{1,80})(?:[/?#]|$)/i.exec(String(u));
      return m && !/^(api|assets|static|login|careers)$/i.test(m[1]) ? m[1].toLowerCase() : null;
    },
    async fetch(slug) {
      if (!/^[\w-]{1,80}$/.test(slug)) throw new Error(`clearcompany: bad site "${slug}"`);
      let page;
      try { page = await getText(`https://apply.clearcompany.com/${encodeURIComponent(slug)}`, 'text/html'); } catch (e) { throw new Error(`clearcompany: ${slug}: ${e.message}`); }
      const site = CC_SITE.exec(page)?.[1];
      if (!site) throw new Error(`clearcompany: no data-site-id on the ${slug} page`);
      const rows = await walkPages(`clearcompany ${slug}`, async (n) => {
        const d = await getJson(`https://careers-api.clearcompany.com/v1/${site}?pageIndex=${n}&pageSize=100`, `clearcompany ${slug}`);
        if (!Array.isArray(d?.results) || !Number.isInteger(d.totalCount)) throw new Error(`clearcompany: ${slug}: unexpected answer (no results / totalCount)`);
        return { rows: d.results, total: d.totalCount };
      }, { first: 0, key: (r) => String(r?.id) });
      const jobs = mapClearCompanyRows(rows);
      if (rows.length && !jobs.length) throw new Error(`clearcompany: ${slug}: ${rows.length} rows listed and none could be read`);
      return jobs;
    },
  },

  keka: {
    detect: kekaSlug,
    async fetch(slug) {
      const [host, portal = 'default'] = String(slug).split('/');
      if (!KEKA_HOST.test(host) || !/^[a-z0-9][\w-]*$/i.test(portal)) throw new Error(`keka: bad slug "${slug}"`);
      const base = portal === 'default' ? `https://${host}/careers` : `https://${host}/careers/${portal}`;
      let res;
      try { res = await get(base, { accept: 'text/html,application/json' }); } catch (e) { throw new Error(`keka: ${slug}: ${e.message}`); }
      if (hostOf(res.url) !== host) throw new Error(`keka: ${base} redirected to ${res.url}`);
      if (/\/careers\/content\/(?:tenantnotfound|403)\.html$/i.test(res.url)) throw new Error(`keka: ${host} has no open careers portal (${res.url})`);
      const m = KEKA_ID.exec(res.text);
      const ident = (m?.[1] ?? m?.[2])?.toLowerCase();
      if (!ident) throw new Error(`keka: ${host} careers page omitted its portal identifier`);
      return mapKekaJobs(await getJson(`https://${host}/careers/api/embedjobs/${portal.toLowerCase()}/active/${ident}`, `keka ${host}`), base);
    },
  },
};
