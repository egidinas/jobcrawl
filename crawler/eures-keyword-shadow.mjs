// Shadow a bounded keyword sample. No serial answer writes and no saved vacancy payloads.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { eures, parseSlug, readLaneAnswer, setEuresRateFile, tuning } from './providers-eures.mjs';
import { loadProfile } from './profile.mjs';
import { setUserAgent } from './useragent.mjs';
import { configurePolicy, policyFromProfile, installGuard, policySettled } from './policy.mjs';

const [flag, dir, data, keyword] = process.argv.slice(2);
if (flag !== '--live' || !dir || !data || !keyword) throw Error('usage: --live PROFILE DATA KEYWORD');
const profile = loadProfile(dir);
const rows = JSON.parse(readFileSync(profile.companiesFile, 'utf8')).tracked_companies;
const slugs = rows.filter(c => c.enabled !== false && c.provider === 'eures' && !c.eures && !c.max_jobs)
  .map(c => c.slug || eures.detect(c.careers_url)).filter(Boolean).filter(s => {
    const x = parseSlug(s);
    return x.mode === 'EVERYWHERE' && x.codes.length && x.keyword.toLowerCase() === keyword.toLowerCase();
  });
if (slugs.length !== 1) throw Error('expected exactly one tracked keyword board');
const slug = slugs[0];
const previous = readLaneAnswer(join(data, 'eures-lane'), slug);
const ids = new Set(previous.jobs.map(j => String(j.id)));
const rate = join(data, 'eures-rate.json');
if (!statSync(rate).isFile()) throw Error('missing shared rate file');
setEuresRateFile(rate);
tuning.minGapMs = Math.max(10000, tuning.minGapMs);
setUserAgent(profile.userAgent);
configurePolicy(policyFromProfile(profile, null));
installGuard();
const guarded = globalThis.fetch;
let searches = 0, labelPages = 0, lookups = 0, resolved = 0;
const codes = new Set(), t = Date.now();
globalThis.fetch = async (url, init) => {
  const res = await guarded(url, init);
  console.log(new Date().toISOString(), new URL(url).pathname, res.status);
  if (!res.ok) return res;
  const d = await res.clone().json();
  if (d.jvs) {
    searches++;
    const uris = d.jvs.flatMap(v => v.jobCategoriesCodes ?? []).filter(u => /^https?:\/\/data\.europa\.eu\/esco\//.test(u));
    if (uris.length) labelPages++;
    uris.forEach(u => codes.add(u));
  } else {
    lookups++;
    resolved += JSON.parse(init.body).filter(u => d[u]).length;
  }
  return res;
};
console.log('keyword shadow', keyword, previous.at);
try {
  const jobs = await eures.fetch(slug, {max_jobs:150}, {laneBatch:true, laneBudgetMs:600000});
  console.log(JSON.stringify({searches, labelPages, lookups, codes:codes.size, resolved, jobs:jobs.length,
    unique:new Set(jobs.map(j => j.id)).size, cached:jobs.filter(j => ids.has(String(j.id))).length,
    total:jobs.numberRecords, partial:!!jobs.incomplete, elapsedMs: Date.now()-t}));
} finally { await policySettled(); }
