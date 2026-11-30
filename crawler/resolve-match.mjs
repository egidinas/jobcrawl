// Name, domain and board matching for ats-resolve.mjs, kept free of I/O so it can be tested (crawler/tests/resolve-match.test.mjs).
// Three rules from the board-discovery benchmark v1 (madenetwork ESA ecosystem sweep, 2026-11-30):
//  - a guessed (fuzzed) slug is never `verified` without a board name: the slug itself appears in every posting URL, so "the company's
//    domain stem occurs in the board's text" proved nothing (ashby/gamma, ashby/stellar, lever/zeiss were other companies);
//  - companies already tracked are recognised by board identity (provider + slug, careers host) and by names with dotted legal forms
//    ("Zaitra s.r.o." = "Zaitra"), not by the raw name only;
//  - a company without a website gets one guessed and confirmed by the page title before the careers-page scan (websiteCandidates,
//    titleMatches).

export const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss').toLowerCase();
export const LEGAL = new Set(('gmbh ag se inc ltd llc bv kg mbh sa sas srl spa oy ab as plc limited corp corporation co company ug eg ev kgaa nv pte pty ' +
  'sro sl slu aps asa oyj lda kft zrt sarl bvba vzw sp zoo eurl sasu haftungsbeschrankt').split(' '));
export const GENERIC = new Set('deutschland germany europe europa international global group holding holdings the and for von der die und of'.split(' '));

// Runs of single letters are one token: "s.r.o." -> "sro", "S.p.A." -> "spa", "e. K." -> "ek" (so they meet LEGAL), "A.B.C." -> "abc".
export function words(name) {
  const raw = fold(name).replace(/\([^)]*\)/g, ' ').replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter(Boolean);
  const out = [];
  let run = '';
  for (const w of raw) {
    if (w.length === 1) { run += w; continue; }
    if (run) { out.push(run); run = ''; }
    out.push(w);
  }
  if (run) out.push(run);
  return out;
}
export const stripLegal = (name) => words(name).filter((w) => !LEGAL.has(w));
export const stripMore = (name) => stripLegal(name).filter((w) => !GENERIC.has(w) && !['systems', 'solutions', 'technologies', 'technology'].includes(w));
export const sigTokens = (name) => { const t = stripMore(name).filter((w) => w.length >= 3); return t.length ? t : stripLegal(name).filter((w) => w.length >= 3); };
export const recKey = (name) => stripLegal(name).join('');
export const acronym = (name) => stripMore(name).map((w) => w[0]).join('');

export function domainOf(u) {
  if (!u) return '';
  try { return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}
const SLD = new Set(['co', 'com', 'org', 'ac', 'gov', 'net']);
export function domainStem(host) {
  const l = host.split('.');
  if (l.length < 2) return '';
  return SLD.has(l[l.length - 2]) && l.length >= 3 ? l[l.length - 3] : l[l.length - 2];
}
// registrable part of a host: careers.zaitra.io -> zaitra.io, jobs.foo.co.uk -> foo.co.uk
export function siteOf(host) {
  const l = String(host ?? '').split('.').filter(Boolean);
  if (l.length < 2) return host ?? '';
  return (SLD.has(l[l.length - 2]) && l.length >= 3 ? l.slice(-3) : l.slice(-2)).join('.');
}

const stripUrls = (t) => String(t ?? '').replace(/(?:https?:)?\/\/\S+/g, ' ');
const GENERIC_SHORT_WORDS = new Set(['air', 'orbit', 'marble', 'quantum', 'space', 'aero', 'cloud', 'data', 'tech', 'star', 'blue', 'micro', 'cyber', 'smart']);

// Is this probed board the company's? -> 'verified' | 'plausible' | 'name-mismatch'.
// rec: { name, domains:Set<host> }, probe: { board_name, text }, slug: the probed slug, tier: 0 for a link found on the company's own pages.
export function verify(rec, probe, slug, tier) {
  const toks = sigTokens(rec.name);
  // A domain is evidence only when it relates to the company's own name: a seed whose website is a parent, host or unrelated site
  // (the slug would then come from that domain and the board would "confirm" itself) must not verify anything.
  const flatName = toks.join('');
  const related = (s) => {
    const x = s.replace(/[^a-z0-9]/g, '');
    let n = 0;
    while (n < x.length && n < flatName.length && x[n] === flatName[n]) n++;
    return x.length >= 4 && flatName.length >= 3 && (n >= Math.min(4, flatName.length) || flatName.includes(x) || x.includes(flatName));
  };
  const hosts = [...(rec.domains ?? [])].map(domainOf).filter(Boolean);
  const stems = hosts.map(domainStem).filter((s) => s.length >= 4 && related(s));
  // the board's own words, without the posting URLs (they carry the probed slug, which is the guess itself)
  const text = fold(`${probe.board_name ?? ''} ${stripUrls(probe.text)}`);
  const domHit = stems.some((s) => text.includes(s));
  const fullDomHit = hosts.filter((h) => related(domainStem(h))).some((h) => text.includes(siteOf(h)));
  let status;
  if (probe.board_name) {
    const bn = fold(probe.board_name);
    const bt = toks.filter((t) => bn.includes(t)).length;
    const bnFlat = bn.replace(/[^a-z0-9]/g, '');
    // a board named just "HTM" for "HTM Helicopter Travel Munich": its whole name is the company's first word or initials
    const nameOk = toks.length && (bt / toks.length >= 0.6 || bnFlat.includes(toks.join('')) || (bnFlat.length >= 3 && (bnFlat === toks[0] || bnFlat === toks.map((x) => x[0]).join(''))));
    const domInName = stems.some((x) => bnFlat.includes(x.replace(/[^a-z0-9]/g, '')));
    status = nameOk || domInName ? 'verified' : bt === 0 ? 'name-mismatch' : 'plausible';
  } else {
    // No board name (Ashby, Lever, ...): a guessed slug is verified only by the company's full domain (gamma.earth, not "gamma") in the
    // postings' own text; anything weaker is at most plausible.
    const tt = toks.filter((t) => text.includes(t)).length;
    const exact = [stripLegal(rec.name).join(''), toks.join('')].includes(slug) && slug.length >= 6;
    if (fullDomHit) status = 'verified';
    else if (tier === 0 && domHit) status = 'verified';
    else status = (toks.length && tt === toks.length && toks.join('').length >= 6) || exact ? 'plausible' : 'name-mismatch';
  }
  const isGenericShort = (slug.length >= 3 && slug.length <= 5 && GENERIC_SHORT_WORDS.has(slug.toLowerCase())) ||
                         (toks.length === 1 && toks[0].length <= 5 && GENERIC_SHORT_WORDS.has(toks[0].toLowerCase()));
  if (status === 'verified' && isGenericShort && !fullDomHit) {
    status = (toks.length && probe.board_name && fold(probe.board_name).includes(toks[0])) ? 'plausible' : 'name-mismatch';
  }
  // Short or generic slugs and tier-3 guesses are only accepted when verified outright.
  if (status === 'plausible' && (tier >= 3 || slug.length < 5)) status = 'name-mismatch';
  return status;
}

// ---------- tracked boards by identity ----------
export const boardKey = (provider, slug) => `${provider === 'lever-eu' ? 'lever' : provider}:${String(slug ?? '').toLowerCase().replace(/\.softgarden\.io$/, '')}`;

// companies: tracked_companies of the companies file; resolveEntry: providers.mjs resolve (entry -> {provider, slug}).
// Returns { names: Map(recKey -> tracked name), boards: Map(boardKey -> name), sites: Map(registrable careers site -> name) }.
// A careers site counts only when it is the employer's own (not an ATS or aggregator host).
const SHARED_HOST = /(greenhouse\.io|lever\.co|ashbyhq\.com|personio\.(de|com)|smartrecruiters\.com|teamtailor\.com|recruitee\.com|workable\.com|join\.com|softgarden\.io|bamboohr\.com|breezy\.hr|pinpointhq\.com|myworkdayjobs\.com|workday\.com|successfactors\.(eu|com)|csod\.com|icims\.com|jobvite\.com|oraclecloud\.com|taleo\.net|factorialhr\.\w+|factorial\.\w+|odoo\.com|eures|space-careers|spaceindividuals|spacecapital|getro\.com|linkedin\.com|indeed\.|stepstone|github\.io|google\.|wixsite\.com|wordpress\.com|hr-on\.com|peopleforce\.io|hibob\.com|deel\.com|paycomonline\.net|paycor\.com|manatal\.com|careers-page\.com|emply\.com|talent-soft\.com|werecruit\.io|dvinci-hr\.com|rexx-systems\.com|umantis\.com|jobs\.personio\.de|zohorecruit\.\w+|bamboohr\.com|welcometothejungle\.com|jobteaser\.com|flatchr\.io|digitalrecruiters\.com|njoyn\.com|jobbnorge\.no|finn\.no)$/i;
export function nameRelates(name, stem) {
  const x = String(stem ?? '').replace(/[^a-z0-9]/g, '');
  if (x.length < 3) return false;
  const toks = sigTokens(name), flat = toks.join('');
  return toks.some((t) => t.length >= 3 && (x === t || (t.length >= 4 && x.startsWith(t)) || (x.length >= 4 && t.startsWith(x)))) || (flat.length >= 4 && (x.includes(flat) || flat.includes(x))) || x === acronym(name);
}
export function trackedIndex(companies, resolveEntry) {
  const names = new Map(), boards = new Map(), sites = new Map();
  for (const c of companies) {
    if (!c?.name) continue;
    for (const n of [c.name, ...(c.aliases ?? [])]) { const k = recKey(n); if (k.length >= 2 && !names.has(k)) names.set(k, c.name); }
    let r = null;
    try { r = resolveEntry ? resolveEntry(c) : null; } catch { r = null; }
    if (r?.provider) boards.set(boardKey(r.provider, r.slug), c.name);
    else if (c.provider && c.slug) boards.set(boardKey(c.provider, c.slug), c.name);
    for (const u of [c.careers_url, /^https?:/i.test(String(c.slug ?? '')) ? c.slug : '']) {
      const h = domainOf(u);
      // the careers site counts only when it is plausibly the employer's own: its stem relates to the entry's name (a careers_url on
      // youtube.com or microsoft.com, or a group portal of another name, is no identity)
      if (h && !SHARED_HOST.test(h) && !SHARED_HOST.test(siteOf(h)) && nameRelates(c.name, domainStem(siteOf(h)))) { const s = siteOf(h); if (!sites.has(s)) sites.set(s, c.name); }
    }
  }
  return { names, boards, sites };
}
// Which tracked entry is this company already? name (normalised), then its website's site matching a tracked careers site.
export function trackedAs(idx, name, domains = []) {
  const byName = idx.names.get(recKey(name));
  if (byName) return { name: byName, by: 'name' };
  for (const d of domains) { const s = siteOf(domainOf(d)); if (s && idx.sites.has(s)) return { name: idx.sites.get(s), by: `careers site ${s}` }; }
  return null;
}

// ---------- website finder (no search engine) ----------
const CC = { germany: 'de', deutschland: 'de', de: 'de', austria: 'at', at: 'at', switzerland: 'ch', ch: 'ch', france: 'fr', fr: 'fr', italy: 'it', it: 'it',
  spain: 'es', es: 'es', portugal: 'pt', pt: 'pt', netherlands: 'nl', nl: 'nl', belgium: 'be', be: 'be', luxembourg: 'lu', lu: 'lu', poland: 'pl', pl: 'pl',
  'czech republic': 'cz', czechia: 'cz', cz: 'cz', denmark: 'dk', dk: 'dk', sweden: 'se', se: 'se', norway: 'no', no: 'no', finland: 'fi', fi: 'fi',
  ireland: 'ie', ie: 'ie', greece: 'gr', gr: 'gr', hungary: 'hu', hu: 'hu', romania: 'ro', ro: 'ro', estonia: 'ee', ee: 'ee', latvia: 'lv', lv: 'lv',
  lithuania: 'lt', lt: 'lt', 'united kingdom': 'co.uk', uk: 'co.uk', gb: 'co.uk' };
// Candidate hosts for a company name, cheapest guesses first, at most `max`. Names whose only token is short or generic return none
// (too many unrelated sites share them).
export function websiteCandidates(name, country = '', max = 6) {
  const toks = stripLegal(name).filter((w) => !GENERIC.has(w));
  const sig = sigTokens(name);
  if (!toks.length || (sig.length === 1 && (sig[0].length < 5 || GENERIC_SHORT_WORDS.has(sig[0])))) return [];
  const flat = toks.join(''), dash = toks.join('-');
  if (flat.length < 4 || flat.length > 30) return [];
  const cc = CC[fold(country).trim()] ?? '';
  const tlds = [...new Set([cc, 'com', 'eu', 'de', 'io', 'space'].filter(Boolean))];
  const stems = [...new Set([flat, toks.length > 1 ? dash : ''].filter(Boolean))];
  const out = [];
  for (const t of tlds) for (const s of stems) out.push(`${s}.${t}`);
  return out.slice(0, max);
}
// Does this home page belong to the company? Its <title>, og:site_name or application-name must carry every significant token of the name.
export function titleMatches(name, html) {
  const h = String(html ?? '').slice(0, 200000);
  const bits = [h.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1], h.match(/property=["']og:site_name["'][^>]*content=["']([^"']{1,200})/i)?.[1],
    h.match(/content=["']([^"']{1,200})["'][^>]*property=["']og:site_name["']/i)?.[1], h.match(/name=["']application-name["'][^>]*content=["']([^"']{1,200})/i)?.[1]];
  const text = fold(bits.filter(Boolean).join(' ')).replace(/&amp;/g, '&');
  if (!text.trim()) return false;
  const toks = sigTokens(name);
  if (!toks.length) return false;
  const flatText = text.replace(/[^a-z0-9]/g, '');
  return toks.every((t) => new RegExp(`(^|[^a-z0-9])${t}([^a-z0-9]|$)`).test(text)) || (toks.join('').length >= 6 && flatText.includes(toks.join('')));
}
