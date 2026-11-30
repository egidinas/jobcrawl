// Own-site careers pages: read the job list of a company's own careers page (no ATS) from its HTML, structurally, every cycle.
// Pure functions (no network), shared by the `careers_page` provider (providers-generic.mjs) and the profiler cascade (profiler/cascade.mjs),
// so the method the profiler verified is exactly what the crawl runs.
//
// Extractors, strongest first (extractJobs tries them in this order unless the entry pins one):
//   jsonld     schema.org JobPosting JSON-LD on the list page (an ItemList, @graph or several nodes), each with its own URL
//   microdata  itemtype=schema.org/JobPosting blocks (itemprop title / url / addressLocality / datePosted)
//   embedded   a job array in JSON the page ships for its script: <script type=application/json>, __NEXT_DATA__, HTML-escaped JSON in
//              data-* / :prop attributes (Inertia data-page, Vue props), window.__STATE__ = {...}
//   links      repeated posting links in the page's content (navigation, header, footer and asides left out); the title is the link
//              text or, when that is generic ("Read more", "Læs mere"), the heading the link sits under; detail URLs may be anywhere on
//              the site (root-level slugs like /buyer/ included), only the structure and the titles decide
//   headings   postings written on the page itself with no link of their own: the headings under an "open positions" heading
//              (Offene Stellen, Current openings, Posizioni aperte, Offres d'emploi, Ofertas de empleo, Volné pozice ...); each gets the
//              page URL with a stable #fragment and the text under its heading as the description
//
// Precision over recall: every extractor needs job-like titles (profiler/detect.mjs titleScore, multilingual) and evidence that the list
// is a job list (several items sharing one structure, or a careers context: an open-positions heading, a careers URL, a gender marker);
// a page without that yields no list ({ jobs: [] }), never navigation or product links.
import { parseTree, nodeText, titleScore, isRoleTitle, hasGenderMarker, jobArrays, JOB_URL_TOKENS, textOf, decode, regDomain, hostOf } from './profiler/detect.mjs';
import { jobsFromJsonLd } from './providers-generic.mjs';

export const METHODS = ['jsonld', 'microdata', 'embedded', 'links', 'headings'];

// Section headings that open a job list (DE, EN, FR, IT, ES, PT, NL, DA/NO/SV, FI, CS/SK, PL, RO, HU).
export const OPEN_POSITIONS = new RegExp([
  '^\\s*(?:jobs|stellen|job ?offers?|offene jobs|jobbörse|stellenbörse)\\s*$','job offers?', 'offene (?:stellen|positionen|jobs)', 'aktuelle (?:stellen(?:angebote)?|jobs|vakanzen|ausschreibungen)', 'stellenangebote', 'stellenausschreibungen', 'jobangebote', 'wir suchen',
  '(?:current|open|available) (?:openings|positions|vacancies|roles|jobs|opportunities)', 'job openings', 'vacancies', 'join our team', "we(?:'| a)re hiring", 'open roles', 'career opportunities',
  'offres d.emploi', 'postes? (?:ouverts?|à pourvoir|disponibles?)', 'nos offres', 'nous recrutons', 'rejoignez[- ]nous', 'recrutement',
  'posizioni (?:aperte|disponibili)', 'offerte di lavoro', 'lavora con noi', 'opportunità di lavoro', 'ricerchiamo', 'cerchiamo',
  'ofertas de (?:empleo|trabajo)', 'vacantes', 'trabaja con nosotros', 'empleos?', 'posiciones abiertas',
  'vagas', 'oportunidades',
  'vacatures', 'openstaande vacatures', 'werken bij',
  'ledige (?:stillinger|jobs?)', 'lediga (?:tjänster|jobb)', 'ledige stillinger', 'vi søger', 'vi söker', 'vi rekrutterer', 'job hos', 'jobs? i ',
  'avoimet työpaikat', 'avoimet paikat',
  'volné (?:pozice|pracovní pozice|místa)', 'volná (?:místa|pracovní místa)', 'aktuálně volné', 'aktuální (?:nabídky|pozice)', 'kariéra',
  'oferty pracy', 'wolne stanowiska', 'aktualne oferty', 'kariera',
  'locuri de muncă', 'posturi vacante', 'cariere', 'concursuri',
  'állásajánlat', 'nyitott pozíciók', 'karrier',
].join('|'), 'i');

// Not a posting: an open application, a talent pool, an alert sign-up.
export const SPONTANEOUS = /initiativ(?:bewerbung|e)|spontan(?:bewerbung|eous)|unsolicited|open application|speculative application|candidature libre|general application|candidatur[ae] spontan|spontaneous|candidature spontanée|candidatura espontánea|spontánní|spontaan|open sollicitatie|spontanansøgning|talent ?pool|job ?alert|stellenalarm/i;
const NO_OPENINGS = /(?:derzeit|aktuell|momentan|zur zeit|zurzeit)\s+(?:haben wir\s+)?(?:leider\s+)?keine\s+(?:offenen|vakanten|freien|ausgeschriebenen)?\s*(?:stellen|positionen|vakanzen|stellenangebote|jobs)|keine (?:offenen|vakanten) stellen|(?:no|not any) (?:open |current )?(?:positions|vacancies|openings|jobs)(?: available)?(?: at the moment| currently| right now)?|don[’']t have any open (?:positions|roles)|currently no (?:open )?(?:positions|vacancies|openings)|aucune offre|aucun poste|nessuna posizione aperta|no hay (?:ofertas|vacantes)/i;
const CAREER_URL = /karriere|career|jobs?(?:[/._-]|$)|stellen|vacanc|vacature|emploi|carriere|carrera|empleo|lavora|kariera|cariere|volna-mista|pozice|stilling|werken-bij|join-?us|recrut/i;
const CHROME = /(?:^|[\s_-])(?:nav|navbar|navigation|menu|megamenu|header|footer|breadcrumbs?|cookie|consent|sidebar|social|share|language|lang-switch|skip|offcanvas|mobile-menu)(?:$|[\s_-])/i;
const CHROME_TAGS = new Set(['nav', 'header', 'footer', 'aside', 'form', 'select', 'button']);
const HEADING = /^h[1-6]$/;
const MAX_HTML = 3e6;
export const SHARED_HOSTING = /(?:^|\.)(?:wordpress\.com|wixsite\.com|notion\.site|github\.io|blogspot\.\w+|webflow\.io|squarespace\.com|jimdosite\.com|jimdofree\.com|weebly\.com|framer\.website|carrd\.co|gitlab\.io|netlify\.app|vercel\.app|pages\.dev)$/i;
const POSTING_LINK_TEXT = /mehr|more|details?|read|lire|leggi|læs|les mer|läs|lees|weiter|apply|bewerb|postuler|candida|zur stelle|zum job|view|ansehen|anzeigen|scopri|ver |ver$|zobrazit|více/i;
const NOT_POSTING_URL = /kontakt|contact|impressum|imprint|privacy|datenschutz|legal|about|ueber-uns|über-uns|team\/?$|news|blog|cdn-cgi|email-protection|\/(?:profile|profil|people|person|personen|staff|team|mitarbeiter|ansprechpartner|employees?)\/|^https?:\/\/[^/]+\/?(?:[?#].*)?$/i;

// Named entities WordPress and older CMSs write into titles (decode() covers the XML five, &nbsp; and numeric ones).
const NAMED = { auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', ndash: '–', mdash: '—', hellip: '…', eacute: 'é', egrave: 'è',
  agrave: 'à', aacute: 'á', oacute: 'ó', iacute: 'í', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç', ecirc: 'ê', ocirc: 'ô', acirc: 'â', aring: 'å', oslash: 'ø', aelig: 'æ',
  Aring: 'Å', Oslash: 'Ø', AElig: 'Æ', Eacute: 'É', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bdquo: '„', middot: '·', bull: '•', shy: '' };
const named = (s) => String(s).replace(/&([A-Za-z]{2,7});/g, (m, k) => (k in NAMED ? NAMED[k] : m));
const clean = (s) => named(decode(String(s ?? ''))).replace(/\s+/g, ' ').trim();
// Not a posting but a category of them: training, internships, students, graduates as a section link ("Ausbildung", "Apprenticeships").
const CATEGORY_WORDS = /\b(?:internships|traineeships|apprenticeships|praktika|vacancies|job openings|opportunities|thesis collaborations?|top managers?)\b|\bapply$/i;
const CATEGORY = /^(?:(?:unsere |our |alle |all )?(?:ausbildung(?:sberufe|splätze)?|duales studium|apprenticeships?|internships?|praktik(?:um|a)|praktikanten|studenten|students?|studierende|absolventen|graduates?|berufseinsteiger(?:innen)?|young professionals|schüler(?:innen)?|werkstudent(?:en|innen)?|trainee(?:s| ?programm?e?)?|stages|stage|tirocini|prácticas|jobs|stellen(?:angebote)?|offene stellen|karriere|careers?))$/i;
const slugify = (s) => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const isChrome = (n) => CHROME_TAGS.has(n.tag) || CHROME.test(`${n.cls ?? ''} ${n.id ?? ''}`);

/**
 * The stable form of a posting URL (its id in the crawl): https, no fragment (except the #fragment of an on-page posting), no tracking or
 * session parameters, no trailing "index.html". Returns '' for anything that is not an http(s) URL.
 */
export function canonicalUrl(raw, base, { keepHash = false } = {}) {
  let u;
  try { u = new URL(decode(String(raw).trim()), base); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  if (!keepHash) u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(?:utm_\w+|gclid|fbclid|msclkid|mc_[ce]id|_ga|_gl|ref|refid|source|src|trk|jsessionid|phpsessid|sid|sessionid)$/i.test(k)) u.searchParams.delete(k);
  u.pathname = u.pathname.replace(/;jsessionid=[^/]*/i, '').replace(/\/index\.html?$/i, '/');
  u.host = u.host.toLowerCase();
  return u.href;
}

/** The careers context of a page: an open-positions heading, a careers URL, a careers title. */
export function careersContext(html, pageUrl) {
  const heads = [...html.matchAll(/<(h[1-6]|title)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => textOf(m[2]));
  const section = heads.some((h) => h.length < 80 && OPEN_POSITIONS.test(h));
  let path = '';
  try { path = new URL(pageUrl).pathname + new URL(pageUrl).search; } catch { /* no URL */ }
  const url = CAREER_URL.test(path);
  const title = heads.some((h) => h.length < 120 && /karriere|career|jobs?\b|stellen|vacanc|vacature|emploi|carri[eè]re|lavora|empleo|kariér|kariera|cariere|stilling|job\b/i.test(h));
  return { section, url, title, any: section || url || title };
}

// ---------- jsonld / microdata ----------
function fromJsonLd(html, pageUrl) {
  const jobs = jobsFromJsonLd(html, pageUrl).map((j) => ({ ...j, url: canonicalUrl(j.url, pageUrl) })).filter((j) => j.url);
  // one JobPosting without its own URL elsewhere is a detail page, not a list
  const own = canonicalUrl(pageUrl, pageUrl);
  return jobs.filter((j) => j.url !== own);
}

export function microdataJobs(html, pageUrl) {
  const out = [];
  const starts = [...html.matchAll(/<(\w+)\b[^>]*itemtype=["']https?:\/\/schema\.org\/JobPosting["'][^>]*>/gi)].map((m) => m.index);
  for (let i = 0; i < starts.length; i++) {
    const chunk = html.slice(starts[i], Math.min(starts[i + 1] ?? html.length, starts[i] + 40000));
    const prop = (p) => {
      const m = chunk.match(new RegExp(`<(\\w+)\\b[^>]*itemprop=["']${p}["'][^>]*>([\\s\\S]*?)</\\1>`, 'i'));
      if (m) return clean(textOf(m[2]));
      return clean(chunk.match(new RegExp(`<meta\\b[^>]*itemprop=["']${p}["'][^>]*content=["']([^"']*)["']`, 'i'))?.[1] ?? '');
    };
    const title = prop('title') || prop('name');
    const href = chunk.match(/<(?:a|link)\b[^>]*itemprop=["']url["'][^>]*href=["']([^"']+)["']/i)?.[1] ?? chunk.match(/<a\b[^>]*href=["']([^"'#][^"']*)["']/i)?.[1] ?? '';
    const url = href ? canonicalUrl(href, pageUrl) : '';
    if (!title || !url || url === canonicalUrl(pageUrl, pageUrl)) continue;
    out.push({ title, url, location: prop('addressLocality'), department: '', postedAt: (prop('datePosted').match(/\d{4}-\d{2}-\d{2}/) ?? [''])[0] });
  }
  return out;
}

// ---------- embedded JSON ----------
/** JSON documents a page ships for its own script, parsed (at most 40, each under 2 MB). */
export function embeddedJson(html) {
  const raws = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1], body = m[2].trim();
    if (/application\/ld\+json/i.test(attrs)) continue;   // JSON-LD is the jsonld extractor's
    if (/application\/json|__NEXT_DATA__|__NUXT_DATA__/i.test(attrs)) raws.push(body);
    else for (const a of body.matchAll(/(?:window\.)?__[A-Z_]+__\s*=\s*(\{[\s\S]*\}|\[[\s\S]*\])\s*;?\s*$/gm)) raws.push(a[1]);
  }
  for (const m of html.matchAll(/\s(?:data-[\w-]+|:[\w-]+|v-bind:[\w-]+)\s*=\s*(["'])(\s*(?:\{|\[)(?:(?!\1)[\s\S]){20,})\1/g)) raws.push(decode(m[2]));
  const out = [];
  for (const r of raws.slice(0, 40)) {
    if (r.length > 2e6) continue;
    try { out.push(JSON.parse(r)); } catch { /* not JSON */ }
  }
  return out;
}

function fromEmbedded(html, pageUrl) {
  let best = null;
  for (const doc of embeddedJson(html)) {
    for (const a of jobArrays(doc)) {
      if (a.titleFrac < 0.6 || (best && best.score >= a.score)) continue;
      const items = a.path ? a.path.split('.').reduce((x, k) => x?.[k], doc) : doc;
      if (!Array.isArray(items)) continue;
      const get = (o, p) => (p ? p.split('.').reduce((x, k) => x?.[k], o) : undefined);
      const str = (v) => (v == null ? '' : typeof v === 'object' ? String(v.name ?? v.label ?? v.title ?? v.text ?? v.city ?? v.value ?? '') : String(v));
      const jobs = [];
      for (const o of items) {
        if (!o || typeof o !== 'object') continue;
        const title = clean(str(get(o, a.fields.title)));
        let raw = a.fields.url ? str(get(o, a.fields.url)) : '';
        // a bare slug or id: the page's own link that ends with it names the path
        if (raw && !/[/:]/.test(raw)) {
          const m = html.match(new RegExp(`href=["']([^"']*/${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?)["']`));
          raw = m ? m[1] : '';
        }
        const url = raw ? canonicalUrl(raw, pageUrl) : '';
        if (!title || !url) continue;
        const loc = a.fields.location ? [].concat(get(o, a.fields.location.replace(/\.\*$/, '')) ?? []).map(str).filter(Boolean).join(' | ') : '';
        jobs.push({ title, url, location: clean(loc), department: '', postedAt: (str(get(o, a.fields.postedAt)).match(/\d{4}-\d{2}-\d{2}/) ?? [''])[0] });
      }
      if (jobs.length && jobs.filter((j) => isRoleTitle(j.title)).length >= Math.max(1, jobs.length * 0.6)) best = { score: a.score, jobs };
    }
  }
  return best?.jobs ?? [];
}

// ---------- links ----------
function walkContent(n, fn, inChrome = false) {
  for (const c of n.children ?? []) {
    if (c.text !== undefined) continue;
    const chrome = inChrome || isChrome(c);
    fn(c, chrome);
    walkContent(c, fn, chrome);
  }
}
const sig = (n) => `${n.tag}${(n.cls ?? '').split(' ').filter((c) => c && !/\d|^(?:active|selected|odd|even|first|last|is-|has-|js-|col-|d-|css-|sc-|jsx-)/i.test(c)).slice(0, 2).map((c) => '.' + c).join('')}`;

/** The heading a link belongs to: one inside it, else the last heading before it within its nearest three ancestors. */
function headingFor(a) {
  let inside = null;
  const visit = (n) => { for (const c of n.children ?? []) { if (c.text !== undefined) continue; if (!inside && HEADING.test(c.tag)) inside = c; visit(c); } };
  visit(a);
  if (inside) return clean(nodeText(inside));
  let child = a;
  for (let p = a.parent, depth = 0; p && p.tag !== '#root' && depth < 3; child = p, p = p.parent, depth++) {
    let last = null;
    const scan = (n) => {
      for (const c of n.children ?? []) {
        if (c === child) return true;
        if (c.text !== undefined) continue;
        if (HEADING.test(c.tag) || /(?:^|[\s_-])(?:title|titel|headline|job-?name)(?:$|[\s_-])/i.test(c.cls ?? '')) last = c;
        else if (scan(c)) return true;
      }
      return false;
    };
    scan(p);
    if (last) return clean(nodeText(last));
  }
  return '';
}

function fromLinks(html, pageUrl, ctx, own) {
  const root = parseTree(html);
  const page = canonicalUrl(pageUrl, pageUrl);
  const pageHost = hostOf(pageUrl);
  const groups = new Map();   // structural key -> { all: Set(url), jobs: Map(url -> job) }
  const titlesOf = new Map();   // url -> the distinct titles it was found under
  walkContent(root, (n, chrome) => {
    if (n.tag !== 'a' || chrome || !n.href || /^(?:mailto:|tel:|javascript:|#)/i.test(n.href.trim())) return;
    const url = canonicalUrl(n.href, pageUrl);
    if (!url || url === page || /\.(?:pdf|docx?|jpe?g|png|gif|svg|zip|mp4|ics)$/i.test(new URL(url).pathname)) return;
    const h = hostOf(url);
    if (h !== pageHost && !own(h)) return;
    if (new URL(url).pathname === '/' || page.startsWith(url)) return;   // the home page, a parent of the careers page
    const chain = [];
    for (let p = n.parent, i = 0; p && p.tag !== '#root' && i < 3; p = p.parent, i++) chain.push(sig(p));
    const key = `${sig(n)}<${chain.join('<')}`;
    const g = groups.get(key) ?? { all: new Set(), jobs: new Map() };
    g.all.add(url);
    groups.set(key, g);
    if (NOT_POSTING_URL.test(url)) return;
    const ownText = clean(nodeText(n));
    let title = ownText;
    // a generic link ("Read more", "Apply") takes the heading it sits under; any other link text is its own title
    if (titleScore(title) < 0.6 && (POSTING_LINK_TEXT.test(ownText) || JOB_URL_TOKENS.test(new URL(url).pathname))) { const ht = headingFor(n); if (titleScore(ht) > titleScore(title)) title = ht; }
    if (title.length > 160 || CATEGORY.test(title) || CATEGORY_WORDS.test(title)) return;
    if (SPONTANEOUS.test(title) || titleScore(title) < 0.6) return;
    const seen = titlesOf.get(url) ?? new Set(); seen.add(title.toLowerCase()); titlesOf.set(url, seen);
    if (!g.jobs.has(url)) g.jobs.set(url, { title, url, location: '', department: '', postedAt: '' });
  });
  // one URL under several different titles (a shared "apply" or form page) is no posting's own link
  for (const g of groups.values()) for (const u of [...g.jobs.keys()]) if (titlesOf.get(u).size > 1) g.jobs.delete(u);
  let best = [];
  for (const g of groups.values()) {
    const jobs = [...g.jobs.values()];
    if (!jobs.length) continue;
    const others = [...g.all].filter((u) => !g.jobs.has(u) && !SPONTANEOUS.test(u)).length;
    const roles = jobs.filter((j) => isRoleTitle(j.title)).length;
    // strong: a gender marker, or a role (a person noun) with a job token in its URL or on a careers page
    const strong = jobs.filter((j) => hasGenderMarker(j.title) || (isRoleTitle(j.title) && (JOB_URL_TOKENS.test(new URL(j.url).pathname) || ctx.any))).length;
    // a list: several items, most of the structure's links are postings, mostly roles; or a few items in a careers context, each strong
    const ok = jobs.length >= 3 ? jobs.length >= 2 * others && roles >= jobs.length / 2 && (ctx.any || strong >= jobs.length / 2)
      : ctx.any && strong === jobs.length && others <= 1 && jobs.every((j) => hasGenderMarker(j.title) || j.title.split(/\s+/).length >= 2);
    if (ok && jobs.length > best.length) best = jobs;
  }
  return best;
}

// ---------- headings (postings without links) ----------
/** Headings of the page body in document order with the text and links between them: [{ level, text, body, links }]. */
function headingRuns(html) {
  const body = html.replace(/<(script|style|svg|noscript|template|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');   // (not <header>: article and section headers carry the page's headings)
  const re = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>|<summary\b[^>]*>([\s\S]*?)<\/summary>|<(\w+)\b[^>]*class=["'][^"']*\b(?:accordion|toggle|elementor-tab|collapse|vc_toggle)[\w-]*(?:title|header|heading|button|trigger)\b[^"']*["'][^>]*>([\s\S]*?)<\/\4>/gi;
  const out = [];
  let last = 0, cur = null;
  for (const m of body.matchAll(re)) {
    if (cur) cur.body += body.slice(last, m.index);
    const level = m[1] ? Number(m[1][1]) : 6;
    const text = clean(textOf(m[2] ?? m[3] ?? m[5] ?? ''));
    cur = { level, text, body: '' };
    out.push(cur);
    last = m.index + m[0].length;
  }
  if (cur) cur.body += body.slice(last, last + 20000);
  for (const r of out) {
    r.links = [...r.body.matchAll(/<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ href: m[1], text: textOf(m[2]) }));
    r.desc = textOf(r.body.replace(/<(?:br|\/p|\/li|\/div)\s*\/?>/gi, '\n')).slice(0, 8000);
  }
  return out;
}

function fromHeadings(html, pageUrl, own) {
  const runs = headingRuns(html);
  const page = canonicalUrl(pageUrl, pageUrl);
  for (let i = 0; i < runs.length; i++) {
    const s = runs[i];
    if (s.text.length > 80 || !OPEN_POSITIONS.test(s.text)) continue;
    if (NO_OPENINGS.test(`${s.text} ${s.desc.slice(0, 400)}`)) return [];
    const jobs = [];
    let other = 0;
    for (let k = i + 1; k < runs.length; k++) {
      const r = runs[k];
      if (r.level <= s.level && r.level !== 6) break;   // the next section
      if (SPONTANEOUS.test(r.text) || CATEGORY.test(r.text) || CATEGORY_WORDS.test(r.text)) continue;
      if (!isRoleTitle(r.text)) { other++; continue; }
      // its own link, when the text under it has one that reads like a posting link ("more", "apply", a job URL); else an on-page posting
      const link = r.links.filter((l) => POSTING_LINK_TEXT.test(l.text) || JOB_URL_TOKENS.test(l.href)).map((l) => canonicalUrl(l.href, pageUrl))
        .find((u) => u && u !== page && (hostOf(u) === hostOf(pageUrl) || own(hostOf(u))) && !/\.(?:pdf|docx?)$/i.test(u) && !NOT_POSTING_URL.test(u)) ?? '';
      jobs.push({ title: r.text, link, desc: r.desc });
    }
    // a link shared by several postings (one "apply" or contact page for all) is nobody's own: those become on-page postings
    const uses = new Map();
    for (const j of jobs) if (j.link) uses.set(j.link, (uses.get(j.link) ?? 0) + 1);
    const out = [];
    for (const j of jobs) {
      const link = j.link && uses.get(j.link) === 1 ? j.link : '';
      const url = link || `${page}#${slugify(j.title)}`;
      if (out.some((o) => o.url === url)) continue;
      out.push({ title: j.title, url, location: '', department: '', postedAt: '', ...(link ? {} : { description: j.desc }) });
    }
    if (out.length && out.length >= other) return out;
  }
  return [];
}

/**
 * The job list of one page. opts.method pins one extractor (the one the profiler verified); without it the first that yields wins.
 * opts.own(host): whether a host is the employer's (default: the page's registrable domain). Returns { method, jobs, context }.
 */
export function extractJobs(html, pageUrl, { method = null, own = null } = {}) {
  const doc = String(html ?? '').slice(0, MAX_HTML);
  const pageHost = hostOf(pageUrl), dom = regDomain(pageHost);
  // on a shared host (x.wordpress.com, x.wixsite.com, x.notion.site ...) the registrable domain is the platform's: ownership is the host
  const isOwn = own ? (h) => own(h) && (!SHARED_HOSTING.test(h) || h === pageHost) : (h) => (SHARED_HOSTING.test(h) ? h === pageHost : regDomain(h) === dom);
  const ctx = careersContext(doc, pageUrl);
  const run = {
    jsonld: () => fromJsonLd(doc, pageUrl),
    microdata: () => microdataJobs(doc, pageUrl),
    embedded: () => fromEmbedded(doc, pageUrl),
    links: () => fromLinks(doc, pageUrl, ctx, isOwn),
    headings: () => fromHeadings(doc, pageUrl, isOwn),
  };
  for (const m of method ? [method] : METHODS) {
    if (!run[m]) continue;
    const jobs = run[m]().filter((j) => j.title && j.url && !SPONTANEOUS.test(j.title));
    const seen = new Set();
    const uniq = jobs.filter((j) => !seen.has(j.url) && seen.add(j.url));
    if (uniq.length) return { method: m, jobs: uniq, context: ctx };
  }
  return { method: null, jobs: [], context: ctx };
}

/** The next page of a paged list: rel="next", or a link whose text is "next"/"weiter"/"›" on the same path. '' when none. */
export function nextPageUrl(html, pageUrl) {
  const rel = html.match(/<(?:a|link)\b[^>]*rel=["']next["'][^>]*href=["']([^"']+)["']/i)?.[1] ?? html.match(/<(?:a|link)\b[^>]*href=["']([^"']+)["'][^>]*rel=["']next["']/i)?.[1];
  let u = rel ? canonicalUrl(rel, pageUrl) : '';
  if (!u) {
    for (const m of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
      if (!/^\s*(?:next|weiter|nächste|suivant|successiv[ao]|siguiente|volgende|næste|nästa|další|następna|›|»|&raquo;|&rsaquo;)\s*(?:›|»|&raquo;|&rsaquo;)?\s*$/i.test(textOf(m[2]) || decode(m[2]))) continue;
      u = canonicalUrl(m[1], pageUrl);
      break;
    }
  }
  if (!u || u === canonicalUrl(pageUrl, pageUrl) || hostOf(u) !== hostOf(pageUrl)) return '';
  return u;
}
