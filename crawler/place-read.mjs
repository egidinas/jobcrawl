// Place reading, rungs 1 and 2 of the place ladder (docs/PLACES.md): every place string a reader or a posting page offers, kept raw.
//
// Pure functions (no network), so the tests run on saved pages and feeds. The geocoder (jobcrawl/geo) decides later what a string
// means; here nothing is dropped because a name is unknown. The convention for a job's `location` is every raw place string joined
// with " | ", the FIRST one being the place the role counts for (owner 2026-12-10: "If several places, count for the first place named").

const clean = (v) => String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const key = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Raw place strings (any mix of strings, arrays, nulls) to one list: cleaned, empties dropped, duplicates (by letters only) dropped, order kept. */
export function placeList(...parts) {
  const out = [], seen = new Set();
  for (const p of parts.flat(Infinity)) {
    const s = clean(p);
    if (!s || seen.has(key(s))) continue;
    seen.add(key(s));
    out.push(s);
  }
  return out;
}

/** placeList joined as a job's location text: the first place first, " | " between places. */
export const placeJoin = (...parts) => placeList(...parts).join(' | ');

/** One schema.org address (PostalAddress object or plain string) as "Locality, Region, Country". */
export function addressText(a) {
  if (!a) return '';
  if (Array.isArray(a)) return placeList(a.map(addressText)).join(' | ');   // Wolt: address is a list of PostalAddress
  if (typeof a === 'string') return clean(a);
  const country = typeof a.addressCountry === 'object' ? (a.addressCountry?.name ?? a.addressCountry?.['@id'] ?? '') : a.addressCountry;
  return placeList(a.addressLocality, a.addressRegion, country).join(', ') || clean(a.streetAddress ? '' : a.name);
}

const jsonLdNodes = (html) => {
  const nodes = [];
  for (const m of String(html).matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { nodes.push(...[JSON.parse(m[1].trim())].flat().flatMap((d) => [d, ...(Array.isArray(d?.['@graph']) ? d['@graph'] : [])])); } catch { /* not valid JSON: skip this block */ }
  }
  return nodes;
};
const isJobPosting = (n) => n && [].concat(n['@type'] ?? []).includes('JobPosting');
const metaContent = (html, re) => {
  for (const m of String(html).matchAll(/<meta\b[^>]*>/gi)) {
    if (!re.test(m[0])) continue;
    const c = m[0].match(/\bcontent=["']([^"']*)["']/i)?.[1];
    if (c) return clean(c);
  }
  return '';
};

/**
 * The places a job page states about itself, in the order of trust: schema.org JobPosting jobLocation (JSON-LD, every location),
 * JobPosting microdata (itemprop addressLocality/addressRegion/addressCountry), meta tags (geo.placename, geo.region, place:location).
 * Returns { places: [raw strings], remote, source: 'jsonld' | 'microdata' | 'meta' | '' }.
 */
export function pagePlacesOf(html) {
  html = String(html ?? '');
  for (const n of jsonLdNodes(html).filter(isJobPosting)) {
    const locs = [].concat(n.jobLocation ?? []).map((l) => (typeof l === 'string' ? l : addressText(l?.address ?? l))).flatMap((t) => t.split(' | ')).filter(Boolean);
    const remote = /TELECOMMUTE/i.test([].concat(n.jobLocationType ?? []).join(' '));
    if (locs.length) return { places: placeList(locs), remote, source: 'jsonld' };
    if (remote) return { places: [], remote, source: 'jsonld' };
  }
  const prop = (name) => [...html.matchAll(new RegExp(`itemprop=["']${name}["'][^>]*?(?:content=["']([^"']*)["']|>([^<]*)<)`, 'gi'))].map((m) => clean(m[1] ?? m[2] ?? '')).filter(Boolean);
  if (/itemtype=["']https?:\/\/schema\.org\/JobPosting["']/i.test(html) || /itemtype=["']https?:\/\/schema\.org\/PostalAddress["']/i.test(html)) {
    const [city, region, country] = [prop('addressLocality'), prop('addressRegion'), prop('addressCountry')];
    const n = Math.max(city.length, region.length, country.length);
    const rows = [];
    for (let i = 0; i < n; i++) rows.push(placeList(city[i] ?? (n === 1 ? city[0] : ''), region[i] ?? '', country[i] ?? (country.length === 1 ? country[0] : '')).join(', '));
    const places = placeList(rows);
    if (places.length) return { places, remote: false, source: 'microdata' };
  }
  const text = labelledPlaces(html);
  if (text.length) return { places: text, remote: false, source: 'text' };
  const meta = placeList(
    metaContent(html, /\b(?:name|property)=["'](?:geo\.placename|place:location|og:locality)["']/i),
    metaContent(html, /\b(?:name|property)=["'](?:job:location|jobLocation|location)["']/i),
  );
  if (meta.length) {
    const region = metaContent(html, /\b(?:name|property)=["']geo\.region["']/i);
    return { places: meta.length === 1 && region && !/-/.test(region) ? [`${meta[0]}, ${region}`] : meta, remote: false, source: 'meta' };
  }
  return { places: [], remote: false, source: '' };
}

/** Workday's detail record (/wday/cxs/<tenant>/<site>/job/<path>, .jobPostingInfo): the location, every additional location, the country. */
export function workdayPlacesOf(info) {
  if (!info) return [];
  const country = info.country?.descriptor ?? '';
  const withCountry = (s) => { const t = clean(s); return t && country && !key(t).includes(key(country)) ? `${t}, ${country}` : t; };
  return placeList([info.location, ...(Array.isArray(info.additionalLocations) ? info.additionalLocations : [])].map(withCountry));
}

/** Is a stored location text one that names no place yet (empty, "?", "Location not stated", "3 Locations", "Remote" alone)? A cheap pre-filter: the geocoder decides. */
export function lacksPlace(text) {
  const t = String(text ?? '').trim().toLowerCase();
  return !t || t === '?' || /^(unspecified|not stated|location not stated|n\/a|tbd|multiple locations?|various|remote|remote job|hybrid|home ?office|\d+ (?:locations?|standorte?))$/.test(t);
}

const LABELS = /^(?:job\s+)?(?:locations?|standorte?|arbeitsorte?|einsatzorte?|dienstorte?|tätigkeitsorte?|work\s*(?:place|location)|place of work|lieu de travail|arbetsort|sijainti|sted|city|ort)\s*[:：]\s*(.{2,90})$/i;
const TITLE_IN = /(?:[Jj]obs?|[Ss]telle|[Ss]tellenangebot|[Vv]acancy|[Pp]osition)\s+(?:in|bei|at)\s+([A-ZÄÖÜ][\p{L}.' -]{2,40}?)(?:\s*[|\-–(]|$)/u;

/**
 * Labelled place text of a page that has no structured JobPosting: "Location: Chennai, TN, 600 117 | IN" (a label and its value on one
 * line, or a label line followed by the value line) and a page title "<Role> Job in Bielefeld | Company". Raw strings, for the geocoder.
 */
export function labelledPlaces(html) {
  html = String(html ?? '');
  const body = html.replace(/<(script|style|noscript|svg|nav|footer|header)\b[\s\S]*?<\/\1>/gi, ' ');
  const lines = body.replace(/<(?:br|\/p|\/li|\/h\d|\/div|\/tr|\/dt|\/dd|\/span|\/td|\/th)\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .split('\n').map((l) => clean(l.replace(/&nbsp;|[ �]/g, ' '))).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length && out.length < 6; i++) {
    const m = lines[i].match(LABELS);
    if (m) { out.push(m[1].replace(/\s*[|]\s*/g, ', ')); continue; }
    if (/^(?:job\s+)?(?:locations?|standorte?|arbeitsort|einsatzort|work location)\s*[:：]?$/i.test(lines[i]) && lines[i + 1] && lines[i + 1].length <= 90) out.push(lines[i + 1]);
  }
  const title = clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const t = title.match(TITLE_IN);
  if (t) out.push(t[1].trim());
  return placeList(out);
}
