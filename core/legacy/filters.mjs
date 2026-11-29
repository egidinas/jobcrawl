// The legacy crawl's filters and file formats (crawler/crawl.mjs), as pure functions with an injected clock: the own-path writer
// (core/legacy/writer.mjs) applies the same verdicts and writes the same bytes. Kept in step with crawl.mjs by core/tests/legacy-writer.test.mjs
// (the writer and crawl.mjs run on the same answers and must write identical files).
import { existsSync, readFileSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';

export const norm = (s) => (s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
export const HEADER = ['url', 'company', 'title', 'location', 'first_seen', 'last_seen', 'status', 'posted'];
export const RELEASED_HEADER = 'url\treleased';
// The verdicts that drop a role for its place (the per-entry site whitelist, block_hard, location_only and the allow list).
export const LOCATION_VERDICTS = new Set(['location (site whitelist)', 'blocked-location', 'location-not-allowed', 'unknown-location']);

/** Original publish date as YYYY-MM-DD, or '' (crawl.mjs postedDate; `today` = the cycle's day). */
export const postedDate = (raw, today) => {
  const d = String(raw ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today ? d : '';
};

export function compileMatcher(list = []) {
  if (!list || !list.length) return () => false;
  const exactWords = [];
  const substrings = [];
  for (const k of list) {
    if (k.startsWith('word:')) exactWords.push(norm(k.slice(5)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    else substrings.push(norm(k));
  }
  const wordRegex = exactWords.length ? new RegExp(`\\b(?:${exactWords.join('|')})\\b`, 'i') : null;
  return (normText) => {
    if (!normText) return false;
    if (wordRegex && wordRegex.test(normText)) return true;
    for (let i = 0; i < substrings.length; i++) if (normText.includes(substrings[i])) return true;
    return false;
  };
}

export function prepareFilters(cfg) {
  const tf = cfg.title_filter ?? {};
  const lf = cfg.location_filter ?? {};
  const codes = (lf.allow_country_codes ?? []).map((c) => norm(c)).filter((c) => /^[a-z]{2,3}$/.test(c));
  const countryCodeRegex = codes.length ? new RegExp(`(?:^|[^a-z])(?:${codes.join('|')})(?=$|[^a-z])`) : null;
  const companyMap = new Map();
  for (const c of cfg.tracked_companies ?? []) {
    companyMap.set(c.name, {
      extraPositive: c.extra_positive?.length ? compileMatcher(c.extra_positive) : null,
      locOnly: c.location_only?.length ? compileMatcher(c.location_only) : null,
      locAllow: c.location_allow?.length ? compileMatcher(c.location_allow) : null,
      anyLoc: c.any_location === true,
    });
  }
  return {
    negativeTitleMatcher: compileMatcher(tf.negative),
    positiveTitleMatcher: compileMatcher(tf.positive),
    hasPositiveList: (tf.positive ?? []).length > 0,
    seniorityMatcher: compileMatcher(tf.seniority_boost),
    blockHardLocMatcher: compileMatcher(lf.block_hard),
    allowLocMatcher: compileMatcher(lf.allow),
    allowCountryCode: (normLocation) => Boolean(countryCodeRegex && countryCodeRegex.test(normLocation)),
    allowUnknownLoc: lf.allow_unknown !== false,
    companyMap,
  };
}

export function titleVerdictCompiled(filters, normTitle, company) {
  if (filters.negativeTitleMatcher(normTitle)) return 'negative-title';
  const c = filters.companyMap.get(company);
  if (!filters.hasPositiveList && !c?.extraPositive) return null;
  const hasPositive = filters.positiveTitleMatcher(normTitle) || (c?.extraPositive && c.extraPositive(normTitle));
  if (!hasPositive) return 'no-positive-title';
  return null;
}

export function locationVerdictCompiled(filters, normLocation, company) {
  if (!normLocation) return filters.allowUnknownLoc ? null : 'unknown-location';
  if (filters.blockHardLocMatcher(normLocation)) return 'blocked-location';
  const c = filters.companyMap.get(company);
  if (c?.locOnly) return c.locOnly(normLocation) ? null : 'location-not-allowed';
  if (c?.anyLoc) return null;
  if (filters.allowLocMatcher(normLocation) || (c?.locAllow && c.locAllow(normLocation)) || filters.allowCountryCode(normLocation)) return null;
  return 'location-not-allowed';
}

/**
 * crawl.mjs loadTitleRelease with its inputs explicit: off (flag/env), the window evaluated at `now` (the cycle start), the extra-shift
 * file read from `extraFile` (the crawl reads <data>/title-release-extra.json).
 */
export function loadTitleRelease(cfg, configPath, { noRelease = false, env = process.env, now = new Date(), extraFile = null, log = console.log } = {}) {
  const c = cfg.title_release;
  if (!c || c.enabled !== true || noRelease || env.JOBCRAWL_TITLE_RELEASE === '0') return null;
  const file = c.employers_file ? pathResolve(configPath, '..', c.employers_file) : '';
  if (!file || !existsSync(file)) { log(`title release: on, but the employers file ${file || '(none)'} is missing; off for this cycle`); return null; }
  let boards;
  try { boards = new Set((JSON.parse(readFileSync(file, 'utf8')).boards ?? []).map((b) => b.name)); } catch (e) { log(`title release: ${file} unreadable (${e.message}); off for this cycle`); return null; }
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  let outside = '';
  const at = env.JOBCRAWL_TITLE_RELEASE_NOW ? new Date(env.JOBCRAWL_TITLE_RELEASE_NOW) : now;
  if (c.window?.from && c.window?.to) {
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: c.window.tz || 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
    const { from, to } = c.window;
    const inside = from <= to ? hm >= from && hm < to : hm >= from || hm < to;
    if (!inside) outside = `outside the release window ${from}-${to} ${c.window.tz || 'Europe/Berlin'} (now ${hm})`;
  }
  let extra = null, maxCycle = num(c.max_per_cycle, 1000);
  if (outside && extraFile && existsSync(extraFile)) {
    try {
      const x = JSON.parse(readFileSync(extraFile, 'utf8'));
      const left = num(x.max_total, 0) - num(x.released, 0);
      if (Date.parse(x.until) > at.getTime() && left > 0) { extra = { file: extraFile, data: x }; maxCycle = Math.min(maxCycle, left); outside = ''; }
    } catch (e) { log(`title release: ${extraFile} unreadable (${e.message}); ignored`); }
  }
  return { boards, maxCycle: outside ? 0 : maxCycle, maxBoard: num(c.max_per_board_per_cycle, 150), outside, extra, used: 0, deferred: 0, released: 0, kept: 0 };
}

export function loadReleased(file) {
  const m = new Map();
  if (!existsSync(file)) return m;
  for (const l of readFileSync(file, 'utf8').split(/\r?\n/).slice(1)) { const [u, d] = l.split('\t'); if (u && d) m.set(u, d); }
  return m;
}

/** scan-history.tsv -> Map(url -> row) (crawl.mjs loadHistory). */
export function loadHistory(file) {
  const map = new Map();
  if (!existsSync(file)) return map;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const row = Object.fromEntries(line.split('\t').map((v, i) => [HEADER[i], v]));
    map.set(row.url, row);
  }
  return map;
}

/** The description part of a saved job file (crawl.mjs jdBody). */
export function jdBody(text) {
  const i = text.indexOf('\n- First seen:');
  const end = i < 0 ? -1 : text.indexOf('\n\n', i + 1);
  return end < 0 ? text : text.slice(end + 2);
}
export const clipDescription = (d, max = 9000, tail = 1500) => (d.length <= max ? d : `${d.slice(0, max - tail - 8)}\n[...]\n${d.slice(-tail)}`);

/** The bytes saveJd writes for a new description file (crawl.mjs saveJd, new-file branch). */
export function jdText(row, j) {
  const head = ['# ' + row.title, '', '- Company: ' + row.company, '- Location: ' + (row.location || '?'), '- URL: ' + row.url, '- First seen: ' + row.first_seen,
    j.postedAt ? '- Posted: ' + String(j.postedAt).slice(0, 10) : '', j.compensation ? '- Compensation (posted): ' + j.compensation : '', ...(j.meta?.departments ? ['- Department: ' + [].concat(j.meta.departments).join(' / ')] : []), ''].filter((x, i) => x !== '' || i === 1 || i > 2);
  return head.join('\n') + '\n' + clipDescription(j.description) + '\n';
}

/** The header fix saveJd applies to an existing file (Location '?' and a non-ISO Posted line), or null when nothing changes. */
export function jdPatch(cur, row, j) {
  let changed = false;
  if (row.location && cur.includes('\n- Location: ?\n')) { cur = cur.replace('\n- Location: ?\n', `\n- Location: ${row.location}\n`); changed = true; }
  const isoPosted = j.postedAt ? String(j.postedAt).slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoPosted)) {
    const next = cur.replace(/\n- Posted: (?!\d{4}-\d{2}-\d{2})[^\n]+\n/, `\n- Posted: ${isoPosted}\n`);
    if (next !== cur) { cur = next; changed = true; }
  }
  return changed ? cur : null;
}
