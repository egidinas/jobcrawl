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

// Track microdata ownership separately from HTML nesting: an unrelated itemscope
// stops properties from belonging to its ancestor (e.g. hiringOrganization).
function microdataPlaces(html) {
  const stack = [], addresses = [];
  const voidTag = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
  const locality = /^(?:addressLocality|addressRegion|addressCountry)$/;
  const tokens = /<!--[^]*?(?:-->|$)|<(script|style)\b[^>]*>[^]*?<\/\1\s*>|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+/gi;
  for (const [token, skipped] of html.matchAll(tokens)) {
    if (skipped || token.startsWith('<!--')) continue;
    const tag = /^<(\/?)([\w:-]+)/.exec(token);
    const parent = stack.at(-1);
    if (!tag) {
      if (parent?.field) parent.field.parts.push(token);
      continue;
    }
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      const i = stack.findLastIndex((e) => e.name === name);
      if (i >= 0) stack.length = i;
      continue;
    }
    const attrs = new Map([...token.slice(tag[0].length).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)]
      .map(([, k, a, b, c]) => [k.toLowerCase(), a ?? b ?? c ?? '']));
    const props = (attrs.get('itemprop') ?? '').split(/\s+/);
    const types = (attrs.get('itemtype') ?? '').split(/\s+/);
    const scoped = attrs.has('itemscope');
    const posting = scoped && types.some((t) => /^https?:\/\/schema\.org\/JobPosting$/i.test(t));
    const postal = scoped && types.some((t) => /^https?:\/\/schema\.org\/PostalAddress$/i.test(t));
    const inLocation = parent?.inLocation || (parent?.posting && props.includes('jobLocation'));
    let address = scoped ? null : parent?.address;
    let field = scoped ? null : parent?.field;
    if (postal && inLocation) {
      address = new Map();
      addresses.push(address);
    } else if (address) {
      const prop = props.find((x) => locality.test(x));
      if (prop && !address.has(prop)) {
        field = { parts: [attrs.get('content') ?? ''] };
        address.set(prop, field);
      }
    }
    if (!voidTag.test(name) && !token.endsWith('/>')) {
      // A nested item under jobLocation owns its own properties. Only the location
      // itself and ordinary wrappers can pass location ownership to an address.
      stack.push({ name, posting: posting || (!scoped && parent?.posting && !inLocation),
        inLocation: inLocation && (!scoped || props.includes('jobLocation')), address, field });
    }
  }
  return placeList(addresses.map((a) => placeList(...['addressLocality', 'addressRegion', 'addressCountry']
    .map((k) => a.get(k)?.parts.join(''))).join(', ')));
}

/**
 * The places a job page states about itself, in the order of trust: schema.org JobPosting jobLocation (JSON-LD, every location),
 * JobPosting microdata (itemprop addressLocality/addressRegion/addressCountry), meta tags (geo.placename, geo.region, place:location).
 * Returns { places: [raw strings], remote, source: 'jsonld' | 'microdata' | 'meta' | '' }.
 */
export function pagePlacesOf(html) {
  html = String(html ?? '');
  let remoteOnly = false;   // a remote signal is kept while the later sources are read; it is returned alone only when they name no place
  for (const n of jsonLdNodes(html).filter(isJobPosting)) {
    const locs = [].concat(n.jobLocation ?? []).map((l) => (typeof l === 'string' ? l : addressText(l?.address ?? l))).flatMap((t) => t.split(' | ')).filter(Boolean);
    const remote = /TELECOMMUTE/i.test([].concat(n.jobLocationType ?? []).join(' '));
    if (locs.length) return { places: placeList(locs), remote, source: 'jsonld' };
    if (remote) remoteOnly = true;
  }
  const places = microdataPlaces(html);
  if (places.length) return { places, remote: remoteOnly, source: 'microdata' };
  const labelled = labelledPlaces(html).filter((p) => !isPlacePlaceholder(p));
  const isRemoteWord = (p) => /^(remote|remote job|hybrid|home ?office)$/i.test(p.trim());
  const text = labelled.filter((p) => !isRemoteWord(p));
  if (labelled.length > text.length) remoteOnly = true;
  if (text.length) return { places: text, remote: remoteOnly, source: 'text' };
  const meta = placeList(
    metaContent(html, /\b(?:name|property)=["'](?:geo\.placename|place:location|og:locality)["']/i),
    metaContent(html, /\b(?:name|property)=["'](?:job:location|jobLocation|location)["']/i),
  );
  if (meta.length) {
    const region = metaContent(html, /\b(?:name|property)=["']geo\.region["']/i);
    return { places: meta.length === 1 && region && !/-/.test(region) ? [`${meta[0]}, ${region}`] : meta, remote: remoteOnly, source: 'meta' };
  }
  return remoteOnly ? { places: [], remote: true, source: 'jsonld' } : { places: [], remote: false, source: '' };
}

/** Workday's detail record (/wday/cxs/<tenant>/<site>/job/<path>, .jobPostingInfo): the location, every additional location, the country. */
export function workdayPlacesOf(info) {
  if (!info) return [];
  const country = info.country?.descriptor ?? '';
  const withCountry = (s) => { const t = clean(s); return t && country && !key(t).includes(key(country)) ? `${t}, ${country}` : t; };
  return placeList([info.location, ...(Array.isArray(info.additionalLocations) ? info.additionalLocations : [])].map(withCountry));
}

function isPlacePlaceholder(text) {
  const t = String(text ?? '').trim().toLowerCase();
  return !t || t === '?' || /^(unspecified|not stated|location not stated|n\/a|tbd|multiple locations?|various|\d+ (?:locations?|standorte?))$/.test(t);
}

/** Is a stored location text one that names no place yet? Work arrangements alone still need a geographic signal. */
export function lacksPlace(text) {
  return isPlacePlaceholder(text) || /^(remote|remote job|hybrid|home ?office)$/i.test(String(text ?? '').trim());
}

const LABELS = /^(?:job\s+)?(?:locations?|standorte?|arbeitsorte?|einsatzorte?|dienstorte?|tätigkeitsorte?|work\s*(?:place|location)|place of work|lieu de travail|arbetsort|sijainti|sted|city|ort)\s*[:：]\s*(.{2,90})$/i;
const TITLE_IN = /(?:[Jj]obs?|[Ss]telle|[Ss]tellenangebot|[Vv]acancy|[Pp]osition)\s+in\s+([A-ZÄÖÜ][\p{L}.' -]{2,40}?)(?:\s*[|\-–(]|$)/u;

/**
 * Labelled place text of a page that has no structured JobPosting: "Location: Chennai, TN, 600 117 | IN" (a label and its value on one
 * line, or a label line followed by the value line) and a page title "<Role> Job in Bielefeld | Company". Raw strings, for the geocoder.
 */
export function labelledPlaces(html) {
  html = String(html ?? '');
  const body = html.replace(/<(script|style|noscript|svg|nav|footer|header|head)\b[\s\S]*?<\/\1>/gi, ' ');
  const bareLabel = /^(?:job\s+)?(?:locations?|standorte?|arbeitsorte?|einsatzorte?|work location)\s*[:：]?$/i;
  const groups = body.replace(/<br\b[^>]*>[^\S\v]*/gi, '\v').replace(/<\/(?:p|li|h\d|div|tr|dt|dd|span|td|th)\s*>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .split('\n').map((group) => group.split('\v').map((part) => clean(part.replace(/&nbsp;|[ �]/g, ' '))).filter(Boolean)).filter((parts) => parts.length);
  const lines = [];
  for (const parts of groups) {
    let value = bareLabel.test(lines.at(-1) ?? '');
    for (const [i, part] of parts.entries()) {
      if (i && value && !bareLabel.test(lines.at(-1)) && !/[:：]/.test(part)) {
        lines[lines.length - 1] += `, ${part}`;
      } else {
        value = LABELS.test(part) || (value && !/[:：]/.test(part));
        lines.push(part);
      }
      if (bareLabel.test(part)) value = true;
    }
  }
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
