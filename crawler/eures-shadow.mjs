
// Offline baseline for the regional fast lane. Read saved answers only.
// Run from jobcrawl with node crawler/eures-shadow.mjs <lane-dir> de.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseSlug, euresEmployerMatches, nameTokens, EURES_PAGE_SIZE } from './providers-eures.mjs';

const [dir, region] = process.argv.slice(2);
if (!dir || !/^[a-z]{2}$/.test(region)) throw Error('expected lane directory and country code');
const files = readdirSync(dir).filter(f => f.endsWith('.json.gz'));
const read = f => JSON.parse(gunzipSync(readFileSync(join(dir, f))));
const boards = [], index = new Map(), pool = new Map();
let partial = 0, pages = 0, eligible = 0, first = Infinity, last = 0;
for (const f of files) {
  const a = read(f), { mode, keyword, codes } = parseSlug(a.slug);
  if (!codes.includes(region)) continue;
  const time = Date.parse(a.at);
  if (!Number.isFinite(time)) throw Error('missing snapshot time');
  first = Math.min(first, time);
  last = Math.max(last, time);
  if (mode === 'EMPLOYER' && codes.length === 1) {
    const b = { keyword, ids: new Set(a.jobs.map(j => String(j.id))), hits: new Set() };
    boards.push(b);
    const token = nameTokens(keyword)[0];
    if (!index.has(token)) index.set(token, []);
    index.get(token).push(b);
  } else if (mode === 'EVERYWHERE') {
    eligible++;
    if (a.incomplete || a.number_records !== a.jobs.length) partial++;
    pages += Math.ceil(a.jobs.length / EURES_PAGE_SIZE);
    for (const j of a.jobs) {
      if (!j.id || ![j.meta?.nuts].flat().some(n => String(n).toLowerCase().startsWith(region))) continue;
      const id = String(j.id);
      if (!pool.has(id) || pool.get(id).time < time)
        pool.set(id, { time, company: String(j.company ?? '').replace(/ \(via EURES\)$/, '') });
    }
  }
}
if (!boards.length || !eligible) throw Error('no overlapping regional boards');
for (const [id, { company }] of pool) {
  for (const token of new Set(nameTokens(company))) {
    for (const b of index.get(token) ?? [])
      if (euresEmployerMatches(b.keyword, company)) b.hits.add(id);
  }
}
let serial = 0, shared = 0, extra = 0, covered = 0;
for (const b of boards) {
  serial += b.ids.size;
  const matched = [...b.hits].filter(id => b.ids.has(id)).length;
  shared += matched;
  extra += b.hits.size - matched;
  if (matched && matched === b.ids.size) covered++;
}
console.log(JSON.stringify({ region, snapshotSpreadHours: (last-first)/3600000, keywordBoards: eligible,
  partialOrUnverified: partial, minimumKeywordPages: pages, distinctRegionalIds: pool.size,
  employerBoards: boards.length, nonempty: boards.filter(b=>b.ids.size).length, covered,
  serialBoardIdPairs: serial, shared, extra, missing: serial-shared, authoritative: false }));
