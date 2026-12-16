// Explicit shadow only. No lane writes, detail calls, or lifecycle decisions.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { eures, parseSlug, readLaneAnswer, euresEmployerMatches, setEuresRateFile,
  regionalPage, tuning, EURES_MAX_JOBS, EURES_PAGE_SIZE } from './providers-eures.mjs';
import { loadProfile } from './profile.mjs';
import { setUserAgent } from './useragent.mjs';
import { configurePolicy, policyFromProfile, installGuard, policySettled } from './policy.mjs';
import { readFileSync, statSync } from 'node:fs';

export async function walk(region, boards, get = regionalPage) {
  const ids = new Set(), matches = new Set();
  let total, pages = 0;
  const report = reason => ({ region, boards: boards.length, pages, total, unique: ids.size,
    matchedPairs: matches.size, shared: [...matches].filter(k => boards[Number(k.split(':')[0])].ids.has(k.slice(k.indexOf(':')+1))).length,
    reason, authoritative: false });
  if (!boards.length) return report('no tracked employers');
  for (;;) {
    const d = await get(region, ++pages);
    if (!Array.isArray(d?.jvs) || !Number.isSafeInteger(d.numberRecords) || d.numberRecords < 0)
      return report('invalid response');
    total ??= d.numberRecords;
    if (total !== d.numberRecords) return report('total changed');
    if (!total && !d.jvs.length) return report('empty window, no coverage evidence');
    if (region.length === 2) return report('country control only');
    if (total > EURES_MAX_JOBS) return report('capped');
    if (Math.ceil(total / EURES_PAGE_SIZE) > boards.length) return report('cost exceeds one page per board');
    if (d.jvs.length !== Math.min(EURES_PAGE_SIZE, total - ids.size)) return report('page size mismatch');
    for (const v of d.jvs) {
      if (!v?.id || ids.has(String(v.id))) return report('missing or duplicate id');
      ids.add(String(v.id));
      for (const [i,b] of boards.entries()) {
        if (euresEmployerMatches(b.keyword, v.employer?.name)) matches.add(i + ':' + v.id);
      }
    }
    if (ids.size === total) return report('window complete');
  }
}

async function main([flag, profileDir, data, region, period = "LAST_DAY"]) {
  if (flag !== '--live' || !profileDir || !data || !/^[a-z]{2}(?:[a-z0-9]{3})?$/i.test(region))
    throw Error('usage: --live PROFILE DATA nuts3');
  const profile = loadProfile(profileDir);
  const boards = [];
  for (const c of JSON.parse(readFileSync(profile.companiesFile, 'utf8')).tracked_companies) {
    if (c.provider !== 'eures' || c.enabled === false || c.eures || c.max_jobs) continue;
    const slug = c.slug || eures.detect(c.careers_url);
    if (!slug) continue;
    const { mode, keyword, codes } = parseSlug(slug);
    if (mode !== 'EMPLOYER' || codes.length !== 1 || codes[0] !== region.slice(0,2).toLowerCase()) continue;
    const a = readLaneAnswer(join(data, 'eures-lane'), slug);
    const jobs = (a?.jobs ?? []).filter(j => [j.meta?.nuts].flat().some(n => String(n).toLowerCase().startsWith(region.toLowerCase())));
    if (jobs.length) boards.push({ keyword, ids: new Set(jobs.map(j => String(j.id))) });
  }
  const rate = join(data, 'eures-rate.json');
  if (!statSync(rate).isFile()) throw Error('shared pacing unavailable');
  setUserAgent(profile.userAgent);
  setEuresRateFile(rate);
  tuning.minGapMs = Math.max(10000, tuning.minGapMs);
  configurePolicy(policyFromProfile(profile, null));
  installGuard();
  console.log(period, 'shadow', region, boards.length, 'previously active employers');
  try {
    console.log(JSON.stringify(await walk(region, boards, async (r, page) => {
      console.log(new Date().toISOString(), 'page', page);
      return regionalPage(r, page, period);
    })));
  } finally { await policySettled(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2));
