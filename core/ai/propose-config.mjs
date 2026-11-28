// The propose-config hook (row 2B.3; docs/LLM_HOOKS.md; design §3.8 hook (a), review a.md item 3 "config checks"): a provider config for
// a careers page that no tracked board covers. The output is a PROPOSAL (an object, or a file with --out): nothing is ever written to
// companies.json or any profile.
//
//   1. the page is fetched through the egress guard (core/fetch/guard.mjs makeGuardedFetch, allowPrivate hard-coded false: the URL comes
//      from a user or an agent), redirects followed hop by hop, every hop vetted; the final URL counts as the page's origin too.
//   2. deterministic first: detector v2 (core/detect detectOffline) candidates (ATS provider+slug, or its generic configs) are checked and
//      dry-run in rank order; the first that passes is the proposal and no model is asked.
//   3. only then the model: it sees a skeleton (headings + links) of the page with hidden elements, comments and invisible characters
//      removed, as one delimited untrusted document. It may answer
//        job_links      up to 8 hrefs of individual postings, copied from the page
//        ats            { provider, slug }: an ATS board the page uses
//        full_list_link the link to the complete list when this page only teases it (followed once)
//      The model never writes a regex, a request option or a URL that is used as is:
//        * a job link counts only when it is one of the page's VISIBLE links (exact match after resolution) on the page's site or a known
//          ATS host; the config is then built by the profiler's own code (groupFromExamples + htmlListConfig, or a jsonld_direct prefix);
//        * an ATS answer counts only when the provider is a registered ATS source, the slug is plain, and the page itself references that
//          board (a URL in the page resolves to the same provider and slug): an invented or injected tenant is never fetched;
//        * full_list_link: a visible link on the page's site, followed once.
//   4. every candidate config (deterministic or model-built) must pass the same checks before it is proposed:
//        shape      allowlisted keys only; no method/headers/body; every URL in it on the page's site (or, for an ATS source, built by the
//                   source from the slug)
//        dry-run    the production source runs the config (2 list pages, 3 posting pages at most) with globalThis.fetch swapped for the
//                   guarded fetch inside an abortable board context (core/fetch/context.mjs), 60 s cap. Every request (the page too) passes
//                   the crawl policy (crawler/policy.mjs) as in a crawl: opt-out hosts and never-fetch rules, robots.txt per the profile's
//                   mode (strict refuses), Crawl-delay, cooldowns. A list URL robots.txt disallows fails the proposal in either mode.
//        jobs       >= minItems (3) items with title and URL; distinct URLs; titles not all equal; every job URL on the page's site or a
//                   known ATS host; >= 80 % of the URLs share one path pattern (first directory and depth); no navigation/footer items (a
//                   title or path like About, Contact, Privacy, Impressum, Login: at most 10 %); >= minItems job-like titles (profiler rule).
//   5. the model's answer and the verdict of the checks are recorded (ledger llm_verdicts); a replay re-uses the answer and RE-RUNS the checks
//      (a recorded "accepted" never bypasses them); the fresh verdict wins and the recorded one is reported beside it.
// Degrade: no endpoint, budget, endpoint down, replay miss -> the deterministic result stands (proposed or not), with the reason.
import { makeGuardedFetch } from '../fetch/guard.mjs';
import { runWithSignal } from '../fetch/context.mjs';
import { callHook } from './hook.mjs';
import { scopesFor } from './ledger.mjs';
import { stripHidden, cleanText, untrustedBlock, DATA_RULE, decodeEntities } from './untrusted.mjs';

export const PROPOSE_VERSION = '1';
export const GENERIC = new Set(['paginated_list', 'jsonld_direct', 'sitemap']);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._|-]{0,120}$/;
const UA = 'jobcrawl-propose-config (+https://github.com/egidinas/jobcrawl)';
const ENTRY_KEYS = new Set(['name', 'careers_url', 'provider', 'slug', 'list', 'job_url_pattern', 'url_pattern', 'max_jobs', 'jsonld_only']);
const LIST_KEYS = new Set(['url', 'kind', 'items', 'fields', 'url_base', 'page_size', 'max_pages', 'delay_ms', 'first_page', 'total', 'company_suffix']);
const NAV_TITLE = /^(?:home|start(?:seite)?|about(?: us)?|über uns|ueber uns|team|contact(?: us)?|kontakt|impressum|imprint|legal(?: notice)?|privacy(?: policy)?|datenschutz(?:erklärung)?|cookies?(?: policy| settings)?|terms(?: of use| and conditions)?|agb|login|log in|sign in|sign up|register|anmelden|registrieren|blog|news|press|presse|sitemap|faq|help|hilfe|jobs?|careers?|karriere|all jobs|alle jobs|apply(?: now)?|jetzt bewerben|english|deutsch|en|de|menu|menü|search|suche|back|zurück|next|weiter|more|mehr)$/i;
const NAV_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:about(?:-us)?|ueber-uns|uber-uns|contact|kontakt|impressum|imprint|legal|privacy(?:-policy)?|datenschutz\w*|cookies?\w*|terms\w*|agb|login|signin|sign-in|register|blog|news|press|presse|sitemap|faq|help|search)(?:[/?#.]|$)/i;

export const PROPOSE_SYSTEM = `You read a compact view of a company careers web page: its title, headings and links (lines "LINK <href> :: <text>"). ${DATA_RULE}
job_links: up to 8 hrefs, copied exactly from LINK lines, that each open ONE individual job posting (a specific role), never navigation, categories, application forms or the general careers page.
ats: if the page links to an applicant tracking system board (Greenhouse, Lever, Personio, Ashby, Workday, ...), its source id and board slug, else omit it.
full_list_link: the href of the link to the complete job list if this page only teases it, else an empty string.`;
export const PROPOSE_SCHEMA = { type: 'object', properties: { is_job_list: { type: 'boolean' }, job_links: { type: 'array', items: { type: 'string' } }, ats: { type: 'object', properties: { provider: { type: 'string' }, slug: { type: 'string' } } }, full_list_link: { type: 'string' } } };

const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const lazy = { };
async function deps() {
  if (lazy.ok) return lazy;
  const [{ providers, resolve }, det, casc, v2] = await Promise.all([import('../../crawler/providers.mjs'), import('../../crawler/profiler/detect.mjs'), import('../../crawler/profiler/cascade.mjs'), import('../detect/index.mjs')]);
  Object.assign(lazy, { ok: true, providers, resolve, regDomain: det.regDomain, isJobLike: det.isJobLike, urlsOf: det.urlsOf, linkGroups: det.linkGroups, htmlListConfig: det.htmlListConfig, pagination: det.pagination, reEscape: det.reEscape, skeleton: casc.skeleton, groupFromExamples: casc.groupFromExamples, detectOffline: v2.detectOffline, isVendorHost: v2.isVendorHost, ATS_FLOOR: v2.ATS_FLOOR });
  return lazy;
}

/** The page's site: its hosts and their registrable domains (input URL and final URL after redirects). */
export async function siteOf(...urls) {
  const { regDomain } = await deps();
  const hosts = new Set(urls.map(hostOf).filter(Boolean));
  const doms = new Set([...hosts].map((h) => regDomain(h.replace(/:\d+$/, ''))));
  return { hosts, doms, has: (u) => { const h = hostOf(u); return !!h && (hosts.has(h) || doms.has(regDomain(h.replace(/:\d+$/, '')))); } };
}

/** GET a page through a guarded fetch, following redirects hop by hop: { url, finalUrl, status, html } or throws. */
export async function fetchPage(url, { guarded, maxHops = 5, maxBytes = 1_500_000, timeoutMs = 20000, signal = null } = {}) {
  let cur = new URL(url);
  for (let hop = 0; ; hop++) {
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const res = await guarded(cur.href, { redirect: 'manual', headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' }, signal: sig });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (loc) {
      try { await res.body?.cancel(); } catch { /* dropped */ }
      if (hop >= maxHops) throw new Error(`more than ${maxHops} redirects`);
      cur = new URL(loc, cur); continue;
    }
    if (!res.ok) { try { await res.body?.cancel(); } catch { /* dropped */ } throw new Error(`HTTP ${res.status} ${cur.href}`); }
    // read at most maxBytes, then stop the body (a huge or endless page is not buffered)
    const parts = [];
    let n = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); n += value.byteLength;
          if (n >= maxBytes) { try { await reader.cancel(); } catch { /* dropped */ } break; }
        }
      } finally { try { reader.releaseLock(); } catch { /* released */ } }
    }
    return { url, finalUrl: cur.href, status: res.status, html: Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))).subarray(0, maxBytes).toString('utf8') };
  }
}

/** The page's visible links (hidden elements removed), absolute, without fragment. */
export function visibleLinks(cleanHtml, pageUrl) {
  const out = new Set();
  for (const m of cleanHtml.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"'<>]+)["']/gi)) {
    try { const u = new URL(decodeEntities(m[1].trim()), pageUrl); if (!/^https?:$/.test(u.protocol)) continue; u.hash = ''; out.add(u.href); } catch { /* not a URL */ }
  }
  return out;
}

/** Shape check of a candidate entry: [] when fine, else the reasons. ATS sources build their URLs from the slug themselves. */
export async function checkShape(entry, { site }) {
  const { providers } = await deps();
  const why = [];
  if (!entry || typeof entry !== 'object') return ['not an object'];
  for (const k of Object.keys(entry)) if (!ENTRY_KEYS.has(k)) why.push(`key "${k}" is not allowed in a proposal`);
  const p = entry.provider;
  if (!p || !providers[p]) { why.push(`unknown source "${p}"`); return why; }
  const urlOk = (u, what) => { if (u == null) return; let x; try { x = new URL(String(u)); } catch { why.push(`${what} is not a URL`); return; } if (!/^https?:$/.test(x.protocol) || x.username || x.password) why.push(`${what} must be a plain http(s) URL`); else if (!site.has(x.href)) why.push(`${what} ${x.host} is not on the page's site`); };
  if (GENERIC.has(p)) {
    urlOk(entry.careers_url, 'careers_url');
    if (p !== 'paginated_list') urlOk(entry.slug, 'slug');
    if (p === 'paginated_list') {
      const l = entry.list;
      if (!l || typeof l !== 'object') why.push('paginated_list needs list');
      else {
        for (const k of Object.keys(l)) if (!LIST_KEYS.has(k)) why.push(`list.${k} is not allowed in a proposal (no request options)`);
        urlOk(String(l.url ?? '').replace(/\{(?:page|offset)\}/g, '1'), 'list.url');
        if (l.url_base != null) urlOk(l.url_base, 'list.url_base');
      }
    }
  } else {
    if (!SLUG_RE.test(String(entry.slug ?? ''))) why.push('the slug of an ATS source must be a plain board id');
    if (entry.careers_url != null) urlOk(entry.careers_url, 'careers_url');
    if (entry.list != null) why.push('an ATS source takes no list');
  }
  return why;
}

/**
 * The fetch every propose-config request uses: the crawl policy guard (crawler/policy.mjs makeGuard) over the egress guard
 * (makeGuardedFetch, allowPrivate false). robotsBase: the fetch robots.txt is read with (the egress-guarded one).
 */
export async function policedFetch(fetchImpl = globalThis.fetch, { lookupImpl, policy } = {}) {
  const P = await import('../../crawler/policy.mjs');
  if (policy) P.configurePolicy(policy);
  const egress = makeGuardedFetch(fetchImpl, { allowPrivate: false, ...(lookupImpl ? { lookupImpl } : {}) });
  return { guarded: P.makeGuard(egress, { stripCrossOrigin: true }), robotsBase: egress };
}

let swapChain = Promise.resolve();
/** Runs the production source on a trimmed copy of the entry, every request through `guarded`. -> { jobs } | { error } */
export async function dryRun(entry, { guarded, timeoutMs = 60000 } = {}) {
  const { providers } = await deps();
  const probe = structuredClone(entry);
  if (probe.list) { probe.list.max_pages = Math.min(Number(probe.list.max_pages) || 1, 2); probe.list.delay_ms = Math.max(500, Math.min(Number(probe.list.delay_ms) || 500, 1500)); }
  if (probe.provider === 'jsonld_direct' || probe.provider === 'sitemap') probe.max_jobs = 3;
  const p = providers[probe.provider];
  const run = async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`dry-run over ${timeoutMs} ms`)), timeoutMs);
    const prev = globalThis.fetch;
    const requested = [];
    // the source calls fetch() itself; inside the board context the guard also merges the abort signal
    globalThis.fetch = (input, init) => { requested.push(String(input?.url ?? input)); return guarded(input, init); };
    try {
      const jobs = await runWithSignal(ac.signal, () => Promise.resolve(p.fetch(probe.slug, probe)));
      return { jobs: Array.isArray(jobs) ? jobs : [], requested };
    } catch (e) { return { error: ac.signal.aborted ? `dry-run over ${timeoutMs} ms` : String(e?.message ?? e).slice(0, 300), requested }; }
    finally { clearTimeout(timer); globalThis.fetch = prev; }
  };
  const next = swapChain.then(run, run);
  swapChain = next.catch(() => {});
  return next;
}

/** The structural checks on dry-run jobs. -> { ok, reasons, n, jobLike, samples } */
export async function checkJobs(jobs, { site, pageUrl, minItems = 3 }) {
  const { isJobLike, isVendorHost } = await deps();
  const reasons = [];
  const valid = (jobs ?? []).filter((j) => j && typeof j.title === 'string' && j.title.trim() && typeof j.url === 'string' && /^https?:\/\//i.test(j.url));
  const n = valid.length;
  if (n < minItems) reasons.push(`${n} item(s) with title and URL, need ${minItems}`);
  const urls = new Set(valid.map((j) => j.url.replace(/#.*$/, '')));
  if (urls.size < Math.min(minItems, n) || urls.size < n * 0.8) reasons.push(`only ${urls.size} distinct URL(s) for ${n} items`);
  const titles = new Set(valid.map((j) => j.title.trim().toLowerCase()));
  if (n >= 2 && titles.size === 1) reasons.push('every item has the same title (a site title, not postings)');
  const off = valid.filter((j) => { const h = hostOf(j.url); return !(site.has(j.url) || isVendorHost(h.replace(/:\d+$/, ''))); });
  if (off.length) reasons.push(`${off.length} job URL(s) neither on the page's site nor on a known ATS host (e.g. ${hostOf(off[0].url)})`);
  const page = (() => { try { const u = new URL(pageUrl); u.hash = ''; return u.href; } catch { return ''; } })();
  if (valid.some((j) => j.url.replace(/#.*$/, '') === page)) reasons.push('the page itself is listed as a posting');
  const shape = (u) => { try { const x = new URL(u); const segs = x.pathname.split('/').filter(Boolean); return `${x.host}|${segs.length > 1 ? segs[0] : ''}|${Math.min(segs.length, 8)}${x.search ? '|q' : ''}`; } catch { return '?'; } };
  const counts = new Map();
  for (const j of valid) { const k = shape(j.url); counts.set(k, (counts.get(k) ?? 0) + 1); }
  const top = Math.max(0, ...counts.values());
  // depth may vary by one (a slug with or without a trailing id segment): merge neighbouring depths of the same first directory
  const loose = new Map();
  for (const [k, c] of counts) { const [h, d] = k.split('|'); loose.set(`${h}|${d}`, (loose.get(`${h}|${d}`) ?? 0) + c); }
  const topLoose = Math.max(0, ...loose.values());
  if (n && Math.max(top, topLoose) < Math.ceil(n * 0.8)) reasons.push(`job URLs follow no common pattern (largest group ${Math.max(top, topLoose)} of ${n})`);
  const nav = valid.filter((j) => NAV_TITLE.test(j.title.trim()) || (() => { try { return NAV_PATH.test(new URL(j.url).pathname); } catch { return false; } })());
  if (nav.length > Math.floor(n * 0.1)) reasons.push(`${nav.length} navigation/footer item(s) (e.g. "${nav[0].title.trim().slice(0, 40)}")`);
  const jobLike = valid.filter((j) => isJobLike(j.title)).length;
  if (jobLike < Math.min(minItems, n) || jobLike < minItems) reasons.push(`${jobLike} job-like title(s), need ${minItems}`);
  return { ok: !reasons.length, reasons, n, jobLike, samples: valid.slice(0, 5).map((j) => ({ title: j.title.trim().slice(0, 200), url: j.url, ...(j.location ? { location: String(j.location).slice(0, 120) } : {}) })) };
}

/** Shape + dry-run + jobs checks of one candidate entry. */
async function tryEntry(entry, ctx) {
  const shape = await checkShape(entry, ctx);
  if (shape.length) return { ok: false, stage: 'shape', reasons: shape };   // nothing is fetched for a config that fails the shape check
  const dr = await dryRun(entry, ctx);
  if (dr.error) return { ok: false, stage: /robots\.txt disallows/.test(dr.error) ? 'robots' : /not fetched: .*opt-out/.test(dr.error) ? 'opt-out' : 'dry-run', reasons: [dr.error] };
  // robots.txt on the list URL (the dry-run's first request): strict mode already refused it above; in advisory mode a crawl would fetch it
  // and log it, but no board is PROPOSED on a list robots.txt disallows
  const first = dr.requested?.find((u) => !/\/robots\.txt$/.test(u));
  if (first && ctx.robotsBase) {
    const { robotsFor, robotsAllows, robotsModeFor } = await import('../../crawler/policy.mjs');
    const u = new URL(first);
    const rb = await robotsFor(u.origin, ctx.robotsBase);
    if (!robotsAllows(rb, u.pathname + u.search)) return { ok: false, stage: 'robots', reasons: [`robots.txt disallows the list URL ${u.href} (crawl.robots ${robotsModeFor(u.hostname)}): no board is proposed on it`] };
  }
  const jc = await checkJobs(dr.jobs, ctx);
  return { ok: jc.ok, stage: 'jobs', reasons: jc.reasons, n: jc.n, jobLike: jc.jobLike, samples: jc.samples };
}

const slugify = (h) => String(h).toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

/** Candidate entries from detector v2 (deterministic), best first. */
async function deterministicEntries(page, max) {
  const { detectOffline, ATS_FLOOR } = await deps();
  const { candidates } = detectOffline({ url: page.url, finalUrl: page.finalUrl, html: page.html });
  const out = [];
  for (const c of candidates) {
    if (out.length >= max) break;
    if (c.config && GENERIC.has(c.config.provider)) out.push({ from: `detector:${c.provider ?? c.config.provider}`, entry: { name: hostOf(page.finalUrl), ...c.config } });
    else if (c.kind !== 'generic' && c.provider && c.slug && c.confidence >= ATS_FLOOR) out.push({ from: `detector:${c.provider}`, entry: { name: hostOf(page.finalUrl), provider: c.provider, slug: c.slug } });
  }
  return out;
}

/** The entries a model answer leads to, after the link and ATS rules; rejected parts come back with reasons. */
async function entriesFromAnswer(ans, page, cleanHtml, site) {
  const { providers, resolve, urlsOf, isVendorHost, groupFromExamples, htmlListConfig, reEscape } = await deps();
  const out = [], rejected = [];
  const visible = visibleLinks(cleanHtml, page.finalUrl);
  const links = [];
  const strip = (x) => String(x ?? '').replace(/^\s*LINK\s+/i, '').split(' :: ')[0].trim();
  for (const raw of (Array.isArray(ans?.job_links) ? ans.job_links : []).slice(0, 8)) {
    let u;
    try { u = new URL(decodeEntities(strip(raw)), page.finalUrl); u.hash = ''; } catch { rejected.push({ part: 'job_links', reason: 'not a URL' }); continue; }
    if (!/^https?:$/.test(u.protocol)) { rejected.push({ part: 'job_links', reason: 'not an http(s) URL' }); continue; }
    if (!visible.has(u.href)) { rejected.push({ part: 'job_links', reason: `not a visible link on the page: ${u.host}${u.pathname.slice(0, 60)}` }); continue; }
    if (!site.has(u.href) && !isVendorHost(u.hostname)) { rejected.push({ part: 'job_links', reason: `off-site link: ${u.host}` }); continue; }
    links.push(u.href);
  }
  if (links.length >= 2) {
    const g = groupFromExamples(cleanHtml, page.finalUrl, links);
    if (g) {
      out.push({ from: 'llm:job_links', entry: { name: hostOf(page.finalUrl), careers_url: page.finalUrl, provider: 'paginated_list', slug: `proposed-${slugify(hostOf(page.finalUrl))}`, list: htmlListConfig(g, page.finalUrl, cleanHtml) } });
      if (g.hp?.prefix && g.hp.sameHost !== false) out.push({ from: 'llm:job_links', entry: { name: hostOf(page.finalUrl), careers_url: page.finalUrl, provider: 'jsonld_direct', slug: page.finalUrl, job_url_pattern: g.hp.query ? `[?&]${reEscape(g.hp.query)}=` : `^${reEscape(g.hp.prefix)}`, max_jobs: 1000 } });
    } else rejected.push({ part: 'job_links', reason: 'the named links form no repeated link group on the page' });
  } else if (Array.isArray(ans?.job_links) && ans.job_links.length) rejected.push({ part: 'job_links', reason: `${links.length} usable link(s), need 2` });
  if (ans?.ats && typeof ans.ats === 'object' && (ans.ats.provider || ans.ats.slug)) {
    const p = String(ans.ats.provider ?? '').toLowerCase(), slug = String(ans.ats.slug ?? '');
    if (!providers[p] || GENERIC.has(p)) rejected.push({ part: 'ats', reason: `"${p.slice(0, 40)}" is not a registered ATS source` });
    else if (!SLUG_RE.test(slug)) rejected.push({ part: 'ats', reason: 'the slug is not a plain board id' });
    else {
      // corroboration: a URL the page itself references must name the same board
      const refs = urlsOf(page.html, page.finalUrl);
      const seen = refs.some((r) => { try { const x = resolve({ careers_url: r }); return x && x.provider === p && String(x.slug).toLowerCase() === slug.toLowerCase(); } catch { return false; } })
        || refs.some((r) => { try { const x = new URL(r); return isVendorHost(x.hostname) && (`${x.hostname}${x.pathname}`.toLowerCase().split(/[./?=&-]+/).includes(slug.toLowerCase())); } catch { return false; } });
      if (!seen) rejected.push({ part: 'ats', reason: `the page references no ${p} board "${slug.slice(0, 60)}"` });
      else out.push({ from: 'llm:ats', entry: { name: hostOf(page.finalUrl), provider: p, slug } });
    }
  }
  let follow = null;
  if (typeof ans?.full_list_link === 'string' && ans.full_list_link.trim()) {
    try {
      const u = new URL(decodeEntities(strip(ans.full_list_link)), page.finalUrl); u.hash = '';
      if (!visible.has(u.href)) rejected.push({ part: 'full_list_link', reason: 'not a visible link on the page' });
      else if (!site.has(u.href)) rejected.push({ part: 'full_list_link', reason: `off-site link: ${u.host}` });
      else if (u.href !== page.finalUrl) follow = u.href;
    } catch { rejected.push({ part: 'full_list_link', reason: 'not a URL' }); }
  }
  return { entries: out, rejected, follow };
}

/**
 * proposeConfig(url, opts) -> the proposal object (never applied anywhere).
 * opts: { client (createLlmClient result or null; in replay mode it names the model and is never called), model (ref; default client.ref), ledger, mode ('auto'), budget, fetchImpl (the base under the guard), lookupImpl,
 *         minItems (3), maxDeterministic (3), deterministic (true), follow (1), log, now,
 *         policy (configurePolicy options, e.g. policyFromProfile(profile, null): resets the process's crawl policy first; omitted: the
 *         policy as configured, by default robots advisory, no opt-outs) }
 */
export async function proposeConfig(url, opts = {}) {
  const { client = null, ledger = null, mode = 'auto', budget = null, fetchImpl = globalThis.fetch, lookupImpl, minItems = 3, maxDeterministic = 3, deterministic = true, follow = 1, log = () => {} } = opts;
  // the egress guard (addresses) under the crawl policy (crawler/policy.mjs: never-fetch rules, opt-out hosts, robots.txt per the profile's
  // mode, Crawl-delay, 429/503 cooldowns), exactly as a crawl's requests: the page, its redirect hops, the dry-run and robots.txt itself
  const net = opts.guarded ? { guarded: opts.guarded, robotsBase: opts.robotsBase } : await policedFetch(fetchImpl, { lookupImpl, policy: opts.policy });
  const guarded = net.guarded;
  const t = (opts.now ?? (() => new Date()))().toISOString();
  const base = { proposal: 'jobcrawl-config-proposal/v1', created: t, url, applied: false, note: 'A proposal only: nothing was written to companies.json. Review it, then add the entry by hand.' };
  let page;
  try { page = await fetchPage(url, { guarded }); }
  catch (e) {
    const msg = String(e?.message ?? e).slice(0, 300);
    return { ...base, status: /SsrfError|RobotsError|NoFetchError|non-public|loopback|only http|credentials|not a URL|does not resolve|robots\.txt disallows|not fetched:/.test(`${e?.name} ${e?.constructor?.name} ${msg}`) ? 'refused' : 'unreachable', error: msg };
  }
  const site = await siteOf(page.url, page.finalUrl);
  const ctx = { guarded, robotsBase: net.robotsBase, site, pageUrl: page.finalUrl, minItems };
  const tried = [];
  const accept = (from, entry, r, extra = {}) => ({ ...base, final_url: page.finalUrl, status: 'proposed', method: from.startsWith('llm') ? 'llm' : 'deterministic', from, entry, checks: { n: r.n, job_like: r.jobLike, min_items: minItems }, samples: r.samples, tried, ...extra });
  if (deterministic) {
    for (const c of await deterministicEntries(page, maxDeterministic)) {
      const r = await tryEntry(c.entry, ctx);
      tried.push({ from: c.from, provider: c.entry.provider, ok: r.ok, stage: r.stage, reasons: r.reasons });
      if (r.ok) return accept(c.from, c.entry, r, { llm: { asked: false } });
    }
  }
  // the model, on the cleaned page
  const cleanHtml = stripHidden(page.html);
  const { skeleton } = await deps();
  const skel = cleanText(skeleton(cleanHtml, page.finalUrl));
  const block = untrustedBlock(skel, { kind: 'page' });
  const hook = await callHook({ hook: 'propose-config', version: PROPOSE_VERSION, client, model: opts.model ?? client?.ref, ledger, mode,
    system: PROPOSE_SYSTEM, user: block.text, docs: [skel], schema: PROPOSE_SCHEMA, check: { type: 'object' }, maxTokens: Math.min(client?.config?.maxTokens ?? 600, 600),
    scopes: scopesFor(budget, hostOf(page.finalUrl)), board: hostOf(page.finalUrl), log });
  const llm = { asked: true, outcome: hook.ok ? hook.source : hook.outcome, req_hash: hook.reqHash, ...(hook.ok ? {} : { degraded: hook.degraded }), ...(hook.recordedVerdict ? { recorded_verdict: hook.recordedVerdict } : {}) };
  const none = (extra = {}) => ({ ...base, final_url: page.finalUrl, status: 'no-proposal', tried, llm, ...extra });
  if (!hook.ok) return none();
  const { entries, rejected, follow: next } = await entriesFromAnswer(hook.json, page, cleanHtml, site);
  llm.rejected = rejected;
  let result = null;
  for (const c of entries) {
    const r = await tryEntry(c.entry, ctx);
    tried.push({ from: c.from, provider: c.entry.provider, ok: r.ok, stage: r.stage, reasons: r.reasons });
    if (r.ok) { result = accept(c.from, c.entry, r, { llm, llm_derived: ['entry', 'samples'] }); break; }
  }
  const verdict = result ? { status: 'proposed', from: result.from, provider: result.entry.provider } : { status: 'rejected', rejected: rejected.length, tried: tried.filter((x) => x.from.startsWith('llm')).map((x) => `${x.provider}:${x.stage}`) };
  ledger?.setVerdict?.(hook.reqHash, verdict);
  if (result) return result;
  if (next && follow > 0) {
    log(`[propose-config] following the full-list link ${next}`);
    const sub = await proposeConfig(next, { ...opts, guarded, robotsBase: net.robotsBase, policy: undefined, follow: follow - 1 });
    return { ...sub, via: { url, final_url: page.finalUrl, llm } };
  }
  return none();
}
