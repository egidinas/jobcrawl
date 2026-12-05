// Visibility, not status: open postings on a Content-Signal search=no host stay open in the history but are kept out of the catalog (so no
// served surface lists them), each written to catalog-hidden.tsv with the reason policy:search-no. Child process, no network.
//   Run: node --test crawler/tests/catalog-search-no.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HEADER = 'url\tcompany\ttitle\tlocation\tfirst_seen\tlast_seen\tstatus\tposted';
const row = (u, c, t) => [u, c, t, 'Munich, Germany', '2026-11-20', '2026-12-04', 'open', ''].join('\t');

function setup(cleared = []) {
  const prof = mkdtempSync(join(tmpdir(), 'catsn-prof-'));
  writeFileSync(join(prof, 'profile.json'), JSON.stringify({ name: 'catsn', crawl: { companies_file: 'companies.json', robots: 'advisory', opt_out_cleared: cleared } }));
  writeFileSync(join(prof, 'companies.json'), JSON.stringify({ title_filter: { positive: ['Engineer'], negative: [] }, location_filter: { allow_unknown: true, block_hard: [], allow: ['Germany'] }, tracked_companies: [] }));
  const data = mkdtempSync(join(tmpdir(), 'catsn-data-'));
  writeFileSync(join(data, 'scan-history.tsv'), [HEADER,
    row('https://reorbit.teamtailor.com/jobs/1-engineer', 'ReOrbit', 'Satellite Engineer'),
    row('https://careers.greenjets.com/jobs/2', 'GreenJets', 'Test Engineer'),
    row('https://boards.greenhouse.io/alpha/jobs/3', 'Alpha', 'Systems Engineer')].join('\n') + '\n');
  writeFileSync(join(data, 'search-no.json'), JSON.stringify({ 'reorbit.teamtailor.com': { signals: 'search=no', at: '2026-12-05' } }));
  writeFileSync(join(data, 'content-signals.json'), JSON.stringify({ 'careers.greenjets.com': { signals: 'search=no, ai-train=no, ai-input=no', at: '2026-11-07' },
    'boards.greenhouse.io': { signals: 'search=yes, ai-train=no', at: '2026-11-07' } }));
  return { prof, data };
}
const run = (prof, data) => spawnSync(process.execPath, [resolve(ROOT, 'crawler', 'catalog.mjs'), '--profile', prof, '--data', data], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, JOBCRAWL_PROFILE: '' } });
const urlsOf = (data) => { const c = JSON.parse(readFileSync(join(data, 'catalog.json'), 'utf8')); return (Array.isArray(c) ? c : c.items).map((x) => x.url); };

test('catalog: open postings on search=no hosts are hidden (reason policy:search-no), not closed; ai-train=no alone stays listed', () => {
  const { prof, data } = setup();
  const r = run(prof, data);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(urlsOf(data), ['https://boards.greenhouse.io/alpha/jobs/3']);
  const hid = readFileSync(join(data, 'catalog-hidden.tsv'), 'utf8').trim().split('\n');
  assert.equal(hid[0], 'url\tcompany\ttitle\treason');
  assert.deepEqual(hid.slice(1).map((l) => l.split('\t')[3]), ['policy:search-no', 'policy:search-no']);
  assert.match(r.stdout, /2 open jobs hidden \(policy:search-no/);
  assert.ok(readFileSync(join(data, 'scan-history.tsv'), 'utf8').split('\n').slice(1, 4).every((l) => l.split('\t')[6] === 'open'), 'status unchanged: still open');
});

test('catalog: a host the owner cleared (crawl.opt_out_cleared) is listed again', () => {
  const { prof, data } = setup(['reorbit.teamtailor.com']);
  assert.equal(run(prof, data).status, 0);
  assert.deepEqual(urlsOf(data).sort(), ['https://boards.greenhouse.io/alpha/jobs/3', 'https://reorbit.teamtailor.com/jobs/1-engineer']);
});
