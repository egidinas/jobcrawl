// CanonicalJob v1: a normalized view attached to every provider job as `job.canonical`.
// Backward compatible by construction: normalizeJob() returns a shallow copy of the raw job
// with every existing field preserved verbatim, plus one computed `canonical` object
// (42-field Stapply-aligned contract + isolated P15 enrichment namespace, all null at crawl time).
// Pure and total: bad ids fall back to a UUID global_id and are logged, never thrown.
import { randomUUID } from 'node:crypto';

const SCOPED = new Set(['avature', 'bamboohr', 'beisen', 'cornerstone', 'eightfold', 'icims', 'jobvite', 'personio', 'phenom', 'successfactors', 'taleo']);
const PLACEHOLDERS = new Set(['n/a', 'un specified', 'unspecified', '(not specified)', '-']);
const REGION_BY_COUNTRY = (() => {
  const groups = {
    Europe: 'AL AD AM AT AZ BY BE BA BG HR CY CZ DK EE FI FR DE GR HU IS IE IT XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH TR UA GB US GB'.split(' '),
    'North America': 'US CA MX GT CU DO HT JM BS BZ CR SV HN NI PA'.split(' '),
    'South America': 'AR BO BR CL CO EC GY PE PY SR UY VE'.split(' '),
    Asia: 'AF CN JP KR KP TW HK MO IN PK BD LK NP ID MY SG TH VN PH KH LA MM BN TL GE IL LB SY IQ IR SA YE OM AE QA BH KW JO PS KG KZ TJ TM UZ MN'.split(' '),
    Africa: 'DZ EG MA TN LY SD ET KE NG ZA GH CI SN CM TZ UG AO MZ MG ZW ZM BW NA MW DJ ER SO ML BF NE TD CD CG CF GA GN GW LR MR MU SC ST CV KM GM SL BJ TG'.split(' '),
    Oceania: 'AU NZ PG FJ SB VU NC PF WS TO KI MH FM PW NR TV CK NU TK'.split(' '),
    Antarctica: 'AQ BV HM TF GS'.split(' '),
  };
  const m = new Map();
  for (const [region, codes] of Object.entries(groups)) for (const c of codes) if (!m.has(c)) m.set(c, region);
  m.set('UK', 'Europe');
  return m;
})();

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const firstStr = (...vals) => {
  for (const v of vals) { const s = str(v).trim(); if (s) return s; }
  return '';
};

// Keep the source hint separate from inferred clearance and provider evidence.
function clearanceList(value) {
  if (Array.isArray(value)) {
    const values = value.filter(v => typeof v === 'string' || Number.isFinite(v))
      .map(v => String(v).trim()).filter(Boolean);
    return values.length ? values : null;
  }
  if (isObj(value)) {
    if (value.stated === false) return null;
    for (const hint of [value.level, value.basis]) {
      if (typeof hint === 'string' && hint.trim()) return [hint.trim()];
    }
    return value.stated === true ? ['clearance_stated'] : null;
  }
  return typeof value === 'string' && value.trim() ? [value.trim()] : null;
}

export function stripHtmlText(html = '') {
  let s = str(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<(?:br|\/p|\/li|\/h\d|\/div|\/tr)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
  return s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function truncateUtf8(s, maxBytes) {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '', used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    out += ch; used += b;
  }
  return out;
}

/** Location as one string: arrays joined with "; ", placeholders dropped, never split on commas. */
export function normalizeLocation(raw) {
  const parts = (Array.isArray(raw) ? raw : [raw])
    .map((v) => str(Array.isArray(v) ? v.join(', ') : v).trim())
    .filter((v) => v && !PLACEHOLDERS.has(v.toLowerCase()));
  const joined = parts.join('; ').trim();
  return joined ? joined : null;
}

export function inferIsRemoteFromTitle(title = '') {
  return /\b(remote|home[\s-]?office|t[ée]l[ée]travail|trabajo\s+remoto)\b/i.test(str(title)) ? true : null;
}

function parseAmount(tok) {
  let t = String(tok).replace(/[\s']/g, '');
  let mult = 1;
  if (/[kK]$/.test(t)) { mult = 1000; t = t.slice(0, -1); }
  let n;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) n = parseFloat(t.replace(/\./g, '').replace(',', '.'));       // 45.000 / 1.234.567,89
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) n = parseFloat(t.replace(/,/g, ''));                    // 45,000.00
  else if (/^\d+,\d{1,2}$/.test(t)) n = parseFloat(t.replace(',', '.'));                                 // 45000,50
  else n = parseFloat(t.replace(/,/g, ''));
  return Number.isFinite(n) ? n * mult : null;
}

const CURRENCY_CODES = ['EUR', 'USD', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'JPY', 'CAD', 'AUD', 'SGD', 'INR'];
function periodOf(text) {
  const s = String(text || '').toLowerCase();
  if (/\b(hour|hours|hr|stunde|stunden|per hour|hourly)\b|\/h\b|\/ hr\b|pro stunde/.test(s)) return 'HOUR';
  if (/\b(day|days|tag|tage|per day|daily)\b|\/day\b|pro tag/.test(s)) return 'DAY';
  if (/\b(week|weeks|woche|wochen|per week|weekly)\b|\/week\b|pro woche/.test(s)) return 'WEEK';
  if (/\b(month|months|monat|monate|per month|monthly)\b|\/month\b|\/mo\b|pro monat/.test(s)) return 'MONTH';
  if (/\b(year|years|jahr|jahre|annually|annual|yearly|per annum)\b|\/year\b|p\.?a\.|pro jahr/.test(s)) return 'YEAR';
  return null;
}
export function normalizePeriod(text) { return periodOf(text); }

/**
 * Parse a salary summary string into {currency, period, min, max, summary}.
 * Handles European thousands dots, k-suffixes, "up to" (max-only) and single values.
 * Amounts without any period token default to YEAR (annual salaries are the overwhelming case
 * in these feeds); untyped text without amounts yields all-null bounds.
 */
export function parseSalaryRange(summary) {
  const s = summary == null ? '' : str(summary);
  const out = { currency: null, period: null, min: null, max: null, summary: s.trim() ? s.trim() : null };
  if (!s.trim()) return out;
  const sym = s.match(/CHF|S\$|EUR|USD|GBP|SEK|NOK|DKK|PLN|CZK|HUF|RON|BGN|JPY|CAD|AUD|SGD|INR|€|\$|£/i);
  if (sym) {
    const t = sym[0].toUpperCase();
    out.currency = t === '€' ? 'EUR' : t === '$' ? 'USD' : t === '£' ? 'GBP' : t === 'S$' ? 'SGD' : t;
  }
  out.period = periodOf(s);
  const amounts = [...s.matchAll(/\d[\d\s.,']*\d[mkMK]?|\d[mkMK]?/g)]
    .map((m) => parseAmount(m[0])).filter((n) => n != null && Number.isFinite(n));
  const amounts2 = amounts.length ? amounts : [...s.matchAll(/\d[\d\s.,']*[mkMK]?/g)].map((m) => parseAmount(m[0])).filter((n) => n != null);
  const vals = amounts2;
  if (!vals.length) return out;
  if (/up\s+to|bis\s+zu|max\.?/i.test(s.slice(0, s.search(/\d/)))) { out.min = null; out.max = vals[0]; }
  else if (vals.length >= 2) { out.min = Math.min(vals[0], vals[1]); out.max = Math.max(vals[0], vals[1]); }
  else { out.min = vals[0]; out.max = vals[0]; }
  if (!out.period) out.period = 'YEAR';
  return out;
}

const EMPLOYMENT_RULES = [
  ['INTERN', /\b(werkstudent|praktikum|internship|intern|stage|apprenticeship|ausbildung|azubi)\b/i],
  ['PART_TIME', /\b(teilzeit|part[\s-]?time|deltid|tiempo parcial|mi[\s-]?temps)\b/i],
  ['TEMPORARY', /\b(befristet|befristete|cd*d|temporary|temps de travail temporaire)\b/i],
  ['CONTRACT', /\b(freelance|freelancer|contractor|contract|freiberuflich|selbstst[äa]ndig|aut employed|independent)\b/i],
  ['FULL_TIME', /\b(vollzeit|full[\s-]?time|heltid|cdi|tiempo completo|temps plein|fulltime)\b/i],
];
export function normalizeEmploymentType(raw) {
  const s = str(raw).trim();
  if (!s) return null;
  for (const [v, rx] of EMPLOYMENT_RULES) if (rx.test(s)) return v;
  return null;
}

const ENGAGEMENT_RULES = [
  ['internship', /\b(internship|praktikum|werkstudent)\b/i],
  ['apprenticeship', /\b(apprenticeship|ausbildung|lehrling|azubi)\b/i],
  ['independent_contractor', /\b(freelance|freelancer|contractor|freiberuflich|selbstst[äa]ndig|independent contractor)\b/i],
  ['fixed_term', /\b(befristet|befristete|cd*d|fixed[\s-]?term)\b/i],
  ['temporary', /\b(temporary|tempor[äa]r|interim|zeitarbeit|temp agency)\b/i],
  ['permanent', /\b(permanent|permanente|unbefristet|cdi|festangestellt|empleo fijo)\b/i],
];
function engagementOf(s) {
  const t = str(s);
  if (!t) return null;
  for (const [v, rx] of ENGAGEMENT_RULES) if (rx.test(t)) return v;
  return null;
}

export function normalizeWorkload(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw >= 0 && raw <= 100 ? { values: [raw] } : null;
  if (Array.isArray(raw)) {
    const vals = raw.map((v) => (typeof v === 'number' ? v : Number(str(v).replace(/[^\d.]/g, ''))))
      .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
    return vals.length ? { values: vals } : null;
  }
  if (isObj(raw)) {
    const out = {};
    if (Array.isArray(raw.values)) { const v = normalizeWorkload(raw.values); if (v) out.values = v.values; }
    for (const k of ['minimum', 'maximum']) {
      const n = Number(raw[k]);
      if (Number.isFinite(n) && n >= 0 && n <= 100) out[k] = n;
    }
    return Object.keys(out).length ? out : null;
  }
  const s = str(raw);
  const range = s.match(/(\d{1,3})\s*(?:-|–|—|to|bis)\s*(\d{1,3})\s*%/i);
  if (range) {
    const a = Number(range[1]), b = Number(range[2]);
    if (a >= 0 && a <= 100 && b >= 0 && b <= 100) return { minimum: Math.min(a, b), maximum: Math.max(a, b) };
  }
  const single = s.match(/(\d{1,3})\s*%/);
  if (single) { const n = Number(single[1]); if (n >= 0 && n <= 100) return { values: [n] }; }
  return null;
}

const SOCIAL = ['linkedin.com', 'xing.com', 'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'youtube.com'];
const SHORTENERS = ['bit.ly', 't.co', 'tinyurl.com'];
const ATS_HOSTS = ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'smartrecruiters.com', 'icims.com', 'taleo.net', 'personio.de', 'personio.com', 'teamtailor.com', 'workable.com', 'successfactors.com', 'successfactors.eu', 'oraclecloud.com', 'ultipro.com', 'csod.com', 'jobvite.com', 'bamboohr.com', 'recruitee.com', 'join.com', 'joinus4u.com', 'softgarden.io', 'paylocity.com', 'breezy.hr', 'applytojob.com', 'workday.com', 'sap.com', 'jobs.hr.cloud.sap', 'workbuster.com', 'dvinci-hr.com', 'dvinci.de'];
const BOARD_HOSTS = ['indeed.com', 'glassdoor.com', 'stepstone.de', 'arbeitnow.com', 'job-room.ch', 'jobs.ch', 'bundesagentur.de', 'arbeitsagentur.de'];
export function sanitizeCompanyWebsite(input) {
  const s = str(input).trim();
  if (!s) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/\//, '')}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes('.') || /\.(local|internal|home|corp|lan)$/.test(host)) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return null;
  const bad = [...SOCIAL, ...SHORTENERS, ...ATS_HOSTS, ...BOARD_HOSTS];
  if (bad.some((d) => host === d || host.endsWith(`.${d}`))) return null;
  u.hash = '';
  return u.href;
}

export function capRawPayload(obj, maxBytes = 5120) {
  if (!isObj(obj)) return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (/description|html/i.test(k)) continue;
    if (Array.isArray(v)) { if (v.length > 20) continue; out[k] = v; }
    else out[k] = v;
  }
  const fits = (o) => Buffer.byteLength(JSON.stringify(o), 'utf8') <= maxBytes;
  if (fits(out)) return Object.keys(out).length ? out : null;
  const keys = Object.keys(out);
  while (keys.length && !fits(Object.fromEntries(keys.map((k) => [k, out[k]])))) keys.pop();
  return keys.length ? Object.fromEntries(keys.map((k) => [k, out[k]])) : null;
}

function boardFromUrl(rawUrl, atsType, boardUrl) {
  const pick = (u) => {
    if (!u) return null;
    try {
      const x = new URL(str(u));
      let host = x.hostname.toLowerCase().replace(/^www\./, '');
      if (atsType === 'taleo' && /(^|\.)tbe\.taleo\.net$/.test(host)) {
        const org = x.searchParams.get('org');
        if (org) host = `${host}/${org}`;
      } else if (atsType === 'jobvite' && /(^|\.)jobvite\.com$/.test(host)) {
        const company = x.pathname.split('/').filter(Boolean)[0];
        if (company) host = `${host}/${company}`;
      }
      return host || null;
    } catch { return null; }
  };
  return pick(rawUrl) || pick(boardUrl);
}

export function computeGlobalId(atsType, atsId, { url = '', boardUrl = '', logger = null } = {}) {
  const type = str(atsType).trim().toLowerCase();
  const idOk = atsId != null && str(atsId).trim() !== '' && !/[\n\r\t\0]/.test(str(atsId));
  if (!idOk) {
    try { logger?.error?.({ event: 'canonical.ats_id.invalid', atsType: type, atsId: atsId ?? null }); } catch { /* never throw */ }
    const fb = randomUUID();
    if (SCOPED.has(type)) { const b = boardFromUrl(url, type, boardUrl); if (b) return `${type}:${b}:${fb}`; }
    return `${type}:${fb}`;
  }
  const id = str(atsId).trim();
  if (SCOPED.has(type)) {
    const b = boardFromUrl(url, type, boardUrl);
    if (b) return `${type}:${b}:${id}`;
  }
  return `${type}:${id}`;
}

// A datetime string with no zone designator ("2027-01-17T12:00:00", "2027-01-17 12:00") is read as UTC, never in the host's
// local time: `new Date(s)` would shift it by the runner's offset and make the same posting hash differently on a Berlin
// laptop and a UTC CI runner. Same rule as the Python side (jobcrawl/hydration/adapters/jsonld_fallback.py `_normalize_posted_at`).
const ZONELESS_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
function parseDate(s) {
  return new Date(ZONELESS_DATETIME.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

function isoDateTime(v, { dateOnlyAsMidnight = true } = {}) {
  const s = str(v).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return dateOnlyAsMidnight ? `${s}T00:00:00.000Z` : s;
  const d = parseDate(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function isStaleOf(postedAtIso, refRaw) {
  if (!postedAtIso || refRaw == null || String(refRaw).trim() === '') return null;
  const ref = new Date(refRaw);
  const posted = new Date(postedAtIso);
  if (Number.isNaN(ref.getTime()) || Number.isNaN(posted.getTime())) return null;
  return ref.getTime() - posted.getTime() > 365 * 86400_000;
}
function deadlineOf(v) {
  const s = str(v).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;   // date-only preserved, no invented timezone
  const d = parseDate(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function workplaceOf(...signals) {
  for (const s of signals) {
    if (s === true) return 'remote';
    if (typeof s !== 'string' || !s.trim()) continue;
    const t = s.trim().toLowerCase();
    if (/onsite[_ -]?or[_ -]?remote|remote or onsite|either/.test(t)) return 'onsite_or_remote';
    if (/hybrid/.test(t)) return 'hybrid';
    if (/remote|home\s?office|work from home|telearbeit|t[ée]l[ée]travail/.test(t)) return 'remote';
    if (/onsite|on[\s-]?site|office|vor ort|pr[ée]sentiel/.test(t)) return 'onsite';
    if (/^(yes|true)$/.test(t)) return 'remote';
  }
  return null;
}

export function normalizeJob(rawJob, context = {}) {
  const raw = isObj(rawJob) ? rawJob : {};
  const meta = isObj(raw.meta) ? raw.meta : {};
  const orgMeta = isObj(raw.orgMeta) ? raw.orgMeta : {};
  const atsType = str(context.atsType ?? context.ats_type ?? raw.atsType ?? '').trim().toLowerCase();
  const logger = isObj(context.logger) || typeof context.logger === 'function' ? context.logger : null;
  const url = str(raw.url).trim();

  // --- identity ---
  let atsIdRaw = raw.id ?? raw.externalId ?? null;
  if (atsIdRaw == null && raw.externalPath) {
    const segs = str(raw.externalPath).split(/[/?#]/).filter(Boolean);
    atsIdRaw = segs[segs.length - 1] ?? null;
  }
  const atsIdValid = atsIdRaw != null && str(atsIdRaw).trim() !== '' && !/[\n\r\t\0]/.test(str(atsIdRaw));
  const atsId = atsIdValid ? str(atsIdRaw).trim() : null;
  const globalId = computeGlobalId(atsType, atsId, { url, boardUrl: context.boardUrl, logger });
  const company = firstStr(context.company, typeof raw.company === 'string' ? raw.company : '',
    isObj(raw.organization) ? raw.organization.name : raw.organization, orgMeta.name, raw.sg?.employer);

  // --- location ---
  const consumed = new Set();
  const take = (...keys) => { for (const k of keys) consumed.add(k); };
  const countryRaw = firstStr(meta.country, raw.country);
  if (countryRaw) consumed.add('country');
  // ISO 3166-1 alpha-2 verbatim (Stapply's 44-column contract): the United Kingdom is GB here;
  // UK appears only in Eurostat NUTS codes (nuts_code), never in country_iso.
  const iso2 = (v) => { const s = str(v).trim().toUpperCase(); return s === 'UK' ? 'GB' : s; };
  let countryIso = /^[A-Za-z]{2}$/.test(countryRaw.trim()) ? iso2(countryRaw) : null;
  let locations = null;
  const locArr = Array.isArray(raw.locations) ? raw.locations : Array.isArray(meta.locations) ? meta.locations : null;
  if (locArr && locArr.length && locArr.every((x) => isObj(x))) {
    take('locations');
    locations = locArr.map((l) => ({
      label: firstStr(l.label, l.name, [l.city, l.region, l.state].filter(Boolean).join(', ')),
      city: firstStr(l.city, l.addressLocality) || null,
      region: firstStr(l.region, l.state) || null,
      country_iso: /^[A-Za-z]{2}$/.test(firstStr(l.country_iso, l.country)) ? iso2(firstStr(l.country_iso, l.country)) : null,
      is_primary: typeof l.is_primary === 'boolean' ? l.is_primary : typeof l.isPrimary === 'boolean' ? l.isPrimary : null,
    }));
    if (!countryIso) { const p = locations.find((l) => l.country_iso) || locations[0]; if (p?.country_iso) countryIso = p.country_iso; }
  }
  const latRaw = raw.lat ?? meta.lat, lonRaw = raw.lon ?? meta.lon;
  const lat = Number.isFinite(Number(latRaw)) && latRaw != null && str(latRaw).trim() !== '' ? Number(latRaw) : null;
  const lon = Number.isFinite(Number(lonRaw)) && lonRaw != null && str(lonRaw).trim() !== '' ? Number(lonRaw) : null;
  if (lat != null) take('lat'); if (lon != null) take('lon');

  const hybridBool = meta.hybrid === true;
  let isRemote = null;
  if (typeof meta.remote === 'boolean') { take('remote'); isRemote = meta.remote; }
  else if (typeof meta.isRemote === 'boolean') { take('isRemote'); isRemote = meta.isRemote; }
  else if (meta.telework != null) { take('telework'); isRemote = meta.telework === true || /^(yes|true)$/i.test(str(meta.telework).trim()) ? true : null; }
  if (isRemote == null && !hybridBool) isRemote = inferIsRemoteFromTitle(raw.title);
  if (hybridBool) take('hybrid');
  const workplaceType = workplaceOf(raw.workplaceType, raw.workLocationType, meta.workplace, meta.workLocationType,
    hybridBool ? 'hybrid' : null, meta.remote, meta.telework, orgMeta.work_mode, meta.work_mode);
  take('workplace', 'workLocationType', 'work_mode');
  if (raw.workplaceType != null) take('workplaceType');
  if (raw.workLocationType != null) take('workLocationType');

  // --- compensation ---
  take('pay_min', 'pay_max', 'pay_interval', 'pay_currency', 'salary');
  let salary = { currency: null, period: null, min: null, max: null, summary: null };
  const summarySrc = firstStr(raw.compensation, meta.salary, meta.compensation);
  if (summarySrc) salary = parseSalaryRange(summarySrc);
  let components = null;
  const payMin = meta.pay_min != null && Number.isFinite(Number(meta.pay_min)) ? Number(meta.pay_min) : null;
  const payMax = meta.pay_max != null && Number.isFinite(Number(meta.pay_max)) ? Number(meta.pay_max) : null;
  if (payMin != null || payMax != null) {
    salary.min = payMin; salary.max = payMax;
    salary.period = salary.period || normalizePeriod(meta.pay_interval);
    if (!salary.currency && /^[A-Za-z]{3}$/.test(str(meta.pay_currency))) salary.currency = str(meta.pay_currency).toUpperCase();
    components = [{ kind: 'base_salary', source_label: null, unit: 'money', currency: salary.currency,
      period: salary.period, minimum: payMin, maximum: payMax, tier: null, summary: salary.summary }];
  }

  // --- classification ---
  const commitmentRaw = firstStr(raw.commitment, raw.employmentType, meta.employment, meta.contract, meta.commitment, raw.contractType);
  take('employment', 'contract', 'commitment');
  const employmentType = normalizeEmploymentType(commitmentRaw) || normalizeEmploymentType(raw.employmentType);
  const workload = normalizeWorkload(raw.workloadPercentages ?? meta.workloadPercentages ?? meta.workload ?? commitmentRaw);
  take('workloadPercentages', 'workload');
  const deptTop = typeof raw.department === 'string' ? raw.department.trim() : '';
  const deptMeta = Array.isArray(meta.departments) ? firstStr(meta.departments[0]) : firstStr(isObj(meta.department) ? meta.department.name : meta.department);
  take('departments', 'department');
  const teamsArr = (Array.isArray(meta.teams) ? meta.teams : []).map((t) => str(isObj(t) ? t.name : t).trim()).filter(Boolean);
  take('teams');
  const team = firstStr(meta.team, teamsArr[0]);
  take('team');
  const jobCategory = firstStr(meta.category, Array.isArray(meta.categories) ? meta.categories[0] : '', orgMeta.category);
  take('category', 'categories');
  const engagementType = engagementOf(commitmentRaw) || engagementOf(raw.engagementType);
  const customPairs = Array.isArray(meta.custom) ? meta.custom : [];
  // Providers hand custom fields through metaOf (providers.mjs), which turns [name, value] pairs into
  // "name: value" strings; accept both shapes so g:req_id / g:expiration_date promotion actually fires.
  const customVal = (name) => {
    for (const p of customPairs) {
      if (Array.isArray(p) && p[0] === name) return p[1];
      if (typeof p === 'string') { const i = p.indexOf(': '); if (i > 0 && p.slice(0, i) === name) return p.slice(i + 2); }
    }
    return undefined;
  };
  take('custom');
  const requisitionId = firstStr(raw.requisitionId, meta.requisitionId, meta.reqId, meta.reference, meta.req, meta.ref, customVal('g:req_id')) || null;
  take('requisitionId', 'reqId', 'reference', 'req', 'ref');
  const applyUrl = (() => {
    const c = firstStr(raw.applyUrl, meta.apply_url);
    if (c && url && c.replace(/\/+$/, '') !== url.replace(/\/+$/, '')) return c;
    return null;
  })();
  take('apply_url');
  if (raw.applyUrl != null) take('applyUrl');
  let experience = null;
  const expRaw = raw.experience ?? meta.experience;
  if (typeof expRaw === 'number' && Number.isFinite(expRaw)) experience = Math.trunc(expRaw);
  else if (typeof expRaw === 'string' && /^\d+$/.test(expRaw.trim())) experience = parseInt(expRaw.trim(), 10);
  take('experience');
  const reqList = (v) => {
    if (v == null || v === '') return null;
    if (Array.isArray(v)) {
      const out = v.map((x) => (isObj(x) ? { label: firstStr(x.label, x.name), requirement: ['required', 'preferred', 'optional', 'unspecified'].includes(x.requirement) ? x.requirement : 'unspecified' }
        : { label: str(x).trim(), requirement: 'unspecified' })).filter((x) => x.label);
      return out.length ? out : null;
    }
    const s = str(v).trim();
    return s ? [{ label: s, requirement: 'unspecified' }] : null;
  };
  const educationRequirements = reqList(meta.education ?? meta.education_requirements);
  take('education', 'education_requirements');
  const skillSource = Array.isArray(raw.skills) ? raw.skills : Array.isArray(orgMeta.skills) ? orgMeta.skills : Array.isArray(raw.sg?.skills) ? raw.sg.skills : null;
  const skillRequirements = reqList(skillSource);
  take('skills');

  // --- content / timing / overflow ---
  const description = raw.description ? truncateUtf8(stripHtmlText(raw.description), 10240) : null;
  const postedAt = isoDateTime(raw.postedAt, { dateOnlyAsMidnight: true });
  const gcV = customVal('g:expiration_date');
  let applicationDeadline = null;
  for (const cand of [raw.validThrough, raw.deadline, meta.valid_through, meta.close_date, meta.closingDate, gcV]) {
    if (cand != null && str(cand).trim()) { applicationDeadline = deadlineOf(cand); break; }
  }
  take('valid_through', 'close_date', 'closingDate');
  if (raw.validThrough != null) take('validThrough');
  if (raw.deadline != null) take('deadline');
  const langRaw = firstStr(meta.language, raw.language);
  take('language', 'clearance');
  const language = /^[A-Za-z]{2}(-[A-Za-z]{2})?$/.test(langRaw.trim()) ? langRaw.trim().slice(0, 2).toLowerCase() : null;
  const sourceCreated = isoDateTime(firstStr(meta.created_at, meta.createdAt, raw.createdAt), { dateOnlyAsMidnight: false });
  const sourceUpdatedRaw = firstStr(meta.updated, meta.last_modified, meta.updated_at, raw.updatedAt);
  const sourceUpdated = sourceUpdatedRaw ? isoDateTime(sourceUpdatedRaw, { dateOnlyAsMidnight: false }) : null;
  take('created_at', 'createdAt', 'updated', 'last_modified', 'updated_at');
  if (raw.createdAt != null) take('createdAt');
  if (raw.updatedAt != null) take('updatedAt');
  const nutsRaw = meta.nuts;
  take('nuts');
  const nutsCode = Array.isArray(nutsRaw) ? (nutsRaw.map((x) => str(x).trim()).filter(Boolean).join(', ') || null)
    : (str(nutsRaw).trim() || null);
  const companyWebsite = sanitizeCompanyWebsite(firstStr(raw.companyWebsite, orgMeta.url, raw.website));
  take('url'); // orgMeta.url consumed below via residual exclusion of orgMeta itself

  const residual = {};
  for (const [k, v] of Object.entries(meta)) if (!consumed.has(k)) residual[k] = v;
  const rawCapped = capRawPayload(residual);

  const canonical = {
    global_id: globalId,
    uuid: null,
    url: url || '',
    title: str(raw.title ?? ''),
    company: company || '',
    ats_type: atsType,
    ats_id: atsId,
    location: normalizeLocation(raw.location),
    nuts_code: nutsCode,
    country_iso: countryIso,
    region: countryIso ? (REGION_BY_COUNTRY.get(countryIso) ?? null) : null,
    lat, lon,
    is_remote: isRemote,
    workplace_type: workplaceType,
    locations,
    salary_currency: salary.currency,
    salary_period: salary.period,
    salary_summary: salary.summary,
    salary_min: salary.min,
    salary_max: salary.max,
    compensation_components: components,
    experience,
    employment_type: employmentType,
    commitment: commitmentRaw || null,
    workload_percentages: workload,
    department: deptTop || deptMeta || null,
    team: team || null,
    job_category: jobCategory || null,
    engagement_type: engagementType,
    requisition_id: requisitionId || null,
    apply_url: applyUrl,
    company_website: companyWebsite,
    education_requirements: educationRequirements,
    skill_requirements: skillRequirements,
    description,
    posted_at: postedAt,
    source_created_at: sourceCreated,
    source_updated_at: sourceUpdated,
    fetched_at: context.fetchedAt ? isoDateTime(context.fetchedAt, { dateOnlyAsMidnight: false }) : null,
    // Stapply contract: true when posted_at is more than 365 days before the snapshot, null without
    // posted_at. The snapshot reference here is the crawl's fetch time (or an explicit snapshotAt);
    // ingested Stapply rows keep their published is_stale instead of recomputing (see STAPPLY_INGEST.md).
    is_stale: isStaleOf(postedAt, context.snapshotAt ?? context.fetchedAt),
    application_deadline: applicationDeadline,
    language,
    raw: rawCapped,
    enrichment: {
      employer_scope: null, posting_scope: null, board: null,
      fn: null, f2: null, lv: null, isco_08: null, nace_rev21: null, sen_band: null,
      // A security-clearance hint the SOURCE states for this posting (providers pass it as
      // meta.clearance, e.g. "SÜ2", "Secret"); still null when the source says nothing.
      clearance: clearanceList(meta.clearance), skill_grounding: null, rejected_candidates: null,
    },
  };
  return { ...raw, canonical };
}

export default normalizeJob;
