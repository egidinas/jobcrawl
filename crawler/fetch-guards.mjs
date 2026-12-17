// Shared fetch guards (oss intake 2026-12-11, T-A3; clean-room implementation
// from the interface rules recorded in the intake plan — no external code copied).
//
// Rules:
//  - A wrong company slug often answers 302/307 to the vendor's marketing site.
//    Detect the redirect; never follow it and mis-parse the landing page as a board.
//  - The final host must be on the provider's allowlist (exact host, or a leading
//    '.' entry for any subdomain).
//  - Location shape drifts by source (scalar | array | nested object): normalize
//    once at the reader boundary into {locations[], location}.
//  - A whole-board answer that found postings but parsed none is a markup change,
//    not an empty board.

export class WrongSlugRedirectError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WrongSlugRedirectError';
    this.code = 'redirect_wrong_slug';
  }
}

export class VendorLandingHostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VendorLandingHostError';
    this.code = 'vendor_landing_host';
  }
}

export class MarkupChangeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MarkupChangeError';
    this.code = 'zero_parsed_markup_change';
  }
}

/**
 * Reject a redirected response (fetch Response-like: {redirected, status}).
 * @param {{redirected?:boolean, status?:number}|null|undefined} res
 * @param {string} [url]
 */
export function assertNoRedirect(res, url = '') {
  const status = Number(res?.status);
  if (res?.redirected || (status >= 300 && status < 400)) {
    throw new WrongSlugRedirectError(`redirected answer${url ? ` for ${url}` : ''} (status ${status || 'n/a'}): wrong slug or vendor landing page, not a board`);
  }
  return res;
}

/**
 * The final URL's host must match the allowlist. Entries are exact hosts
 * ('boards.example.com') or suffixes ('.example.com' = any subdomain).
 * @param {string} url
 * @param {string[]} allowedHosts
 */
export function assertFinalHost(url, allowedHosts = []) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { throw new VendorLandingHostError(`unparseable final URL: ${url}`); }
  const ok = allowedHosts.some((h) => {
    const a = String(h).toLowerCase();
    return a.startsWith('.') ? host.endsWith(a) && host.length > a.length : host === a;
  });
  if (!ok) throw new VendorLandingHostError(`final host ${host} is not on the provider allowlist (${allowedHosts.join(', ')})`);
  return host;
}

const locationFields = (obj) => ['city', 'town', 'locality', 'region', 'state', 'province', 'country', 'name', 'label']
  .map((k) => (typeof obj?.[k] === 'string' ? obj[k].trim() : ''))
  .filter(Boolean)
  .join(', ');

/**
 * Normalize drifted location shapes once. Returns {location, locations} where
 * locations is the deduped source list and location is the joined display string
 * filters read. Non-string scalars yield empty.
 * @param {unknown} value
 * @returns {{location:string, locations:string[]}}
 */
export function normalizeLocationDrift(value) {
  const flat = (v) => {
    if (typeof v === 'string') return [v.trim()].filter(Boolean);
    if (Array.isArray(v)) return v.flatMap(flat);
    if (v && typeof v === 'object') {
      const joined = locationFields(v);
      return joined ? [joined] : [];
    }
    return [];
  };
  const seen = new Set();
  const locations = [];
  for (const s of flat(value)) {
    const key = s.toLowerCase();
    if (!seen.has(key)) { seen.add(key); locations.push(s); }
  }
  return { location: locations.join(' · '), locations };
}

/**
 * Whole-board shape guard: rows found but none parsed = markup changed.
 * @param {{found:number, parsed:number}} o
 */
export function assertWholeBoardShape({ found = 0, parsed = 0 } = {}) {
  if (found > 0 && parsed === 0) {
    throw new MarkupChangeError(`source returned ${found} posting row(s) but none parsed (markup changed?)`);
  }
}
