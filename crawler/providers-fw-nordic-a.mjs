// Nordic ATS providers, batch "fw-nordic-a": HR Manager and Talentech career sites.
// Re-implemented against the live public endpoints (2026-12-08). No third-party scraper code was used or copied.
//
//   hrmanager  HR Manager (Talentech group, Nordic). Reads the customer's public JobPortal JSON position list that the embedded
//              "vacancies" widget uses: GET https://api.hr-manager.net/JobPortal.svc/<alias>/PositionList/json/ (no auth; an unknown
//              alias answers HTTP 200 with TransactionStatus.StatusCode 1, which is thrown as an error; a valid empty board is []).
//              slug = the customer alias, as in candidate.hr-manager.net/vacancies/list.aspx?customer=<alias> (e.g. "olofsfors_tr",
//              "stromsholmen_tr", "alandsbanken", "ecolog"). The alias is NOT the company's domain; read it from the careers page source.
//   talentech  Talentech career sites (jobs.talentech.com/<slug>). The page embeds the feed URL
//              https://careersites-api.talentech.io/feed/<tenant-uuid>?domain_id=<uuid>, a public JSON array of jobs; it is found
//              by reading the board page. slug = "<slug>" (board path) or "feed:<tenant-uuid>[:<domain-uuid>]" when already known.
//              Note: the feed's apply_url often points at a ReachMee form (web103.reachmee.com ...), but the listing itself is
//              Talentech's, so the existing `reachmee` provider does not cover it; job.url is the Talentech job page (job_ad).

import { UA } from './useragent.mjs';

const TIMEOUT = 25000;
const HR_API = 'https://api.hr-manager.net/JobPortal.svc';
const HR_HOST = /^(?:candidate|recruiter|cdn-recruiter|recruiter-api|api)\.hr-manager\.net$/i;
const ALIAS = /^[\w.-]{2,60}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

async function getText(url, accept) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

// "/Date(1722941325000+0200)/" (WCF) -> ISO string, or null (also for the .NET min date 0001-01-01).
export function wcfDate(v) {
  const ms = /^\/Date\((-?\d+)/.exec(String(v ?? ''))?.[1];
  if (ms === undefined || Number(ms) < -62000000000000) return null;
  return new Date(Number(ms)).toISOString();
}

export function hrManagerAlias(u) {
  let url;
  try { url = new URL(u); } catch { return null; }
  if (!HR_HOST.test(url.hostname)) return null;
  const q = url.searchParams.get('customer');
  if (q && /\/vacancies\//i.test(url.pathname) && ALIAS.test(q)) return q;
  const m = url.pathname.match(/\/JobPortal\.svc\/([\w.-]{2,60})\/(?:PositionList|Position)\b/i);
  return m ? m[1] : null;
}

export function mapHrManagerItem(it) {
  const name = String(it?.Name ?? '').trim();
  const url = it?.AdvertisementUrl || it?.AdvertisementUrlSecure || '';
  if (!name || !url) return null;
  return {
    title: name,
    url,
    location: String(it.WorkPlace ?? '').trim() || String(it.DepartmentTree?.City ?? '').trim() || '',
    department: String(it.Department?.Name ?? '').trim(),
    postedAt: wcfDate(it.Published) ?? wcfDate(it.Created),
    id: String(it.Id ?? ''),
    kind: it.ProjectType ?? '',            // "RecruitmentProject" or "OpenApplication"
    deadline: wcfDate(it.ApplicationDue),
  };
}

export function parseHrManager(json) {
  const st = json?.TransactionStatus;
  if (st && st.StatusCode !== 0) throw new Error(`hrmanager: API error ${st.StatusCode}: ${String(st.Description ?? '').split(/\r?\n/)[0]}`);
  return (json?.Items ?? []).map(mapHrManagerItem).filter(Boolean);
}

export function talentechFeed(u) {
  const m = String(u).match(new RegExp(`careersites-api[.]talentech[.]io/feed/(${UUID})(?:[?](?:[^#]*&)?domain_id=(${UUID}))?`, 'i'));
  return m ? { tenant: m[1], domain: m[2] ?? '' } : null;
}

export function mapTalentechItem(it) {
  const title = String(it?.title ?? '').trim();
  const url = it?.job_ad || it?.apply_url || '';
  if (!title || !url) return null;
  return {
    title,
    url,
    location: String(it.location ?? '').trim(),
    department: String(it.department || it.category || '').trim(),
    postedAt: null,                          // the feed carries no publish date
    id: String(it.job_id ?? ''),
    deadline: it.application_deadline ? String(it.application_deadline) : null,
    employmentType: it.job_type || '',
    workplaceType: it.workplace_type || '',
    applyUrl: it.apply_url || '',
  };
}

export const fwNordicAProviders = {
  hrmanager: {
    detect: hrManagerAlias,
    async fetch(slug) {
      if (!ALIAS.test(slug)) throw new Error(`hrmanager: bad customer alias "${slug}"`);
      const url = `${HR_API}/${encodeURIComponent(slug)}/PositionList/json/`;
      let json;
      try { json = JSON.parse(await getText(url, 'application/json')); }
      catch (e) { throw new Error(`hrmanager: ${slug}: ${e.message}`); }
      return parseHrManager(json);
    },
  },

  talentech: {
    detect: (u) => {
      const f = talentechFeed(u);
      if (f) return `feed:${f.tenant}${f.domain ? `:${f.domain}` : ''}`;
      const m = String(u).match(/^https?:\/\/jobs\.talentech\.com\/([\w-]{2,80})(?:[/?#]|$)/i)?.[1];
      return m && !/^(api|assets|static|login|job|jobs)$/i.test(m) ? m : null;
    },
    async fetch(slug) {
      let tenant; let domain = '';
      const fm = slug.match(new RegExp(`^feed:(${UUID})(?::(${UUID}))?$`, 'i'));
      if (fm) { tenant = fm[1]; domain = fm[2] ?? ''; }
      else {
        if (!/^[\w-]{2,80}$/.test(slug)) throw new Error(`talentech: bad board slug "${slug}"`);
        let html;
        try { html = await getText(`https://jobs.talentech.com/${encodeURIComponent(slug)}`, 'text/html'); }
        catch (e) { throw new Error(`talentech: board ${slug}: ${e.message}`); }
        const f = talentechFeed(html.replace(/&amp;/g, '&'));
        if (!f) throw new Error(`talentech: no careersites-api feed URL on the ${slug} board page`);
        ({ tenant, domain } = f);
      }
      const url = `https://careersites-api.talentech.io/feed/${tenant}${domain ? `?domain_id=${domain}` : ''}`;
      let arr;
      try { arr = JSON.parse(await getText(url, 'application/json')); }
      catch (e) { throw new Error(`talentech: feed ${tenant}: ${e.message}`); }
      if (!Array.isArray(arr)) throw new Error(`talentech: feed ${tenant}: unexpected payload`);
      return arr.map(mapTalentechItem).filter(Boolean);
    },
  },
};
