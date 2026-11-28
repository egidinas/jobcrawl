// Profile loader for the crawler. A profile is a folder with a profile.json (every key: profiles/schema.md) and the files it names.
//
//   --profile <dir>            or the environment variable JOBCRAWL_PROFILE=<dir>
//
// Relative paths in profile.json are resolved against the profile folder. The crawler reads only the crawl keys here.
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

export class ProfileError extends Error {}

/** The profile folder named on the command line (--profile <dir>) or in JOBCRAWL_PROFILE, or null. */
export function profileDirFromArgs(args, env = process.env) {
  const i = args.indexOf('--profile');
  if (i >= 0) {
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new ProfileError('--profile needs a folder, e.g. --profile profiles/minimal');
    return v;
  }
  return env.JOBCRAWL_PROFILE || null;
}

const strList = (v, key) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ProfileError(`${key} must be a list of strings`);
  return v;
};
const obj = (v, key) => {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProfileError(`${key} must be an object`);
  return v;
};

/**
 * Loads <dir>/profile.json. Returns null when no folder is given. Throws ProfileError naming the key that is wrong.
 * Result: { dir, file, name, companiesFile, catalogueFile, userAgent, reviewDir, relevance: {keywords, negative, ssic_deeptech}, titleFilter, locationFilter, minFreeMb, jdKeepDays,
 *   historyPruneDays, robots, robotsHosts, optOutHosts, optOutCleared, dataDir, raw }
 *   titleFilter / locationFilter are null unless the profile sets them (then they replace the filters in companies.json).
 */
export function loadProfile(dirArg) {
  if (!dirArg) return null;
  const dir = resolve(dirArg);
  const file = resolve(dir, 'profile.json');
  if (!existsSync(file)) throw new ProfileError(`no profile.json in ${dir}`);
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new ProfileError(`${file}: not valid JSON (${e.message})`); }
  obj(raw, 'profile.json');
  if (raw.name !== undefined && typeof raw.name !== 'string') throw new ProfileError('name must be a string');
  if (raw.data_dir !== undefined && typeof raw.data_dir !== 'string') throw new ProfileError('data_dir must be a string');
  const crawl = obj(raw.crawl, 'crawl');
  const rel = obj(crawl.relevance, 'crawl.relevance');
  if (crawl.companies_file !== undefined && typeof crawl.companies_file !== 'string') throw new ProfileError('crawl.companies_file must be a string');
  if (crawl.catalogue_file !== undefined && typeof crawl.catalogue_file !== 'string') throw new ProfileError('crawl.catalogue_file must be a string');
  if (crawl.user_agent !== undefined && typeof crawl.user_agent !== 'string') throw new ProfileError('crawl.user_agent must be a string');
  if (crawl.review_dir !== undefined && typeof crawl.review_dir !== 'string') throw new ProfileError('crawl.review_dir must be a string');
  if (crawl.min_free_mb !== undefined && (typeof crawl.min_free_mb !== 'number' || !(crawl.min_free_mb >= 0))) throw new ProfileError('crawl.min_free_mb must be a number >= 0');
  if (crawl.jd_keep_days !== undefined && (typeof crawl.jd_keep_days !== 'number' || !Number.isFinite(crawl.jd_keep_days) || crawl.jd_keep_days < 0)) throw new ProfileError('crawl.jd_keep_days must be a number >= 0');
  if (crawl.history_prune_days !== undefined && (typeof crawl.history_prune_days !== 'number' || !Number.isFinite(crawl.history_prune_days) || crawl.history_prune_days < 0)) throw new ProfileError('crawl.history_prune_days must be a number >= 0');
  // The crawl policy (policy.mjs): robots.txt mode, per-host overrides, explicit opt-outs.
  if (crawl.robots !== undefined && crawl.robots !== 'advisory' && crawl.robots !== 'strict') throw new ProfileError('crawl.robots must be "advisory" or "strict"');
  const robotsHosts = obj(crawl.robots_hosts, 'crawl.robots_hosts');
  for (const [h, m] of Object.entries(robotsHosts)) if (m !== 'advisory' && m !== 'strict') throw new ProfileError(`crawl.robots_hosts.${h} must be "advisory" or "strict"`);
  if (crawl.opt_out_hosts !== undefined && (!Array.isArray(crawl.opt_out_hosts) || crawl.opt_out_hosts.some((o) => typeof o !== 'string' && !(o && typeof o === 'object' && typeof o.host === 'string')))) {
    throw new ProfileError('crawl.opt_out_hosts must be a list of host names or { host, reason } objects');
  }
  // Conditional GET (httpcache.mjs): off unless crawl.http_cache.enabled is true.
  // Egress guard (core/fetch/guard.mjs) on the live crawl's fetch: off unless crawl.egress_guard is true (or JOBCRAWL_EGRESS_GUARD=1).
  if (crawl.egress_guard !== undefined && typeof crawl.egress_guard !== 'boolean') throw new ProfileError('crawl.egress_guard must be true or false');
  const hc = obj(crawl.http_cache, 'crawl.http_cache');
  if (hc.enabled !== undefined && typeof hc.enabled !== 'boolean') throw new ProfileError('crawl.http_cache.enabled must be true or false');
  if (hc.max_body_kb !== undefined && (typeof hc.max_body_kb !== 'number' || !(hc.max_body_kb > 0))) throw new ProfileError('crawl.http_cache.max_body_kb must be a number > 0');
  // Junk gate for probation boards (junkgate.mjs): "report" (default), "hold" or "off".
  if (crawl.junk_gate !== undefined && !['off', 'report', 'hold'].includes(crawl.junk_gate)) throw new ProfileError('crawl.junk_gate must be "off", "report" or "hold"');
  return {
    dir,
    file,
    name: raw.name ?? basename(dir),
    companiesFile: resolve(dir, crawl.companies_file ?? 'companies.json'),
    catalogueFile: crawl.catalogue_file ? resolve(dir, crawl.catalogue_file) : null,
    userAgent: crawl.user_agent || null,
    reviewDir: crawl.review_dir ? resolve(dir, crawl.review_dir) : null,
    relevance: {
      keywords: strList(rel.keywords, 'crawl.relevance.keywords'),
      negative: strList(rel.negative, 'crawl.relevance.negative'),
      ssic_deeptech: strList(rel.ssic_deeptech, 'crawl.relevance.ssic_deeptech'),
    },
    titleFilter: crawl.title_filter ?? null,
    locationFilter: crawl.location_filter ?? null,
    minFreeMb: crawl.min_free_mb ?? 0,
    jdKeepDays: crawl.jd_keep_days ?? 90,
    historyPruneDays: crawl.history_prune_days ?? 0,   // 0 = never prune (hoard first, reduce later)
    robots: crawl.robots ?? 'advisory',
    robotsHosts,
    optOutHosts: crawl.opt_out_hosts ?? [],
    optOutCleared: strList(crawl.opt_out_cleared, 'crawl.opt_out_cleared'),
    euresLane: crawl.eures_lane === true,
    junkGate: crawl.junk_gate ?? 'report',
    egressGuard: crawl.egress_guard === true,
    httpCache: hc.enabled === true ? { maxBodyBytes: Math.round((hc.max_body_kb ?? 5120) * 1024) } : null,   // EURES boards come from the slow lane's answers (crawler/eures-lane.mjs)
    dataDir: raw.data_dir ? resolve(dir, raw.data_dir) : null,
    raw,
  };
}

/** Data folder: --data <dir>, else the profile's data_dir, else ./data (relative to the working directory). */
export function resolveDataDir(dataArg, profile) {
  if (dataArg) return resolve(dataArg);
  if (profile?.dataDir) return profile.dataDir;
  return resolve('data');
}

/** The companies.json config with the profile's title/location filters applied when the profile sets them. */
export function applyProfileFilters(cfg, profile) {
  if (!profile) return cfg;
  return {
    ...cfg,
    ...(profile.titleFilter ? { title_filter: profile.titleFilter } : {}),
    ...(profile.locationFilter ? { location_filter: profile.locationFilter } : {}),
  };
}

// Per-entry fetch budget: "timeout_ms" on a companies-file entry (default 35 s, at most 10 min). crawl.mjs gives a board this long
// before it counts as failed; big Workday tenants (Thales, ZEISS, Leidos: thousands of rows paged by 20) need 2 to 4 minutes.
export const DEFAULT_TIMEOUT_MS = 35000;
export function entryTimeoutMs(entry = {}) {
  const n = Number(entry?.timeout_ms);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 600000) : DEFAULT_TIMEOUT_MS;
}
