import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeOutages } from '../outage.mjs';

const dir = mkdtempSync(join(tmpdir(), 'outage-')), file = join(dir, 'outages.json'), U = 'https://careers-here.icims.com/jobs/1/x/job';
writeFileSync(file, JSON.stringify([{ provider: 'icims', hosts: ['icims.com'], since: '2026-12-17', until: '2026-12-29', grace_days: 7, why: 'incident' }]));
const at = (d, o = {}) => makeOutages({ file, now: () => new Date(`${d}T12:00:00Z`), log: () => {}, ...o });

test('held from the first day to seven days after the expected end, and only this vendor', () => {
  for (const [d, want] of [['2026-12-16', false], ['2026-12-17', true], ['2026-12-31', true], ['2027-01-05', true], ['2027-01-06', false]]) assert.equal(at(d).holds(U), want, d);
  assert.equal(at('2026-12-31').holds('https://jobs.lever.co/a/1'), false);
  assert.equal(at('2026-12-31').holds('https://noticims.com/1'), false);
  assert.equal(at('2026-12-31').holds('not a url'), false);
});

test('a longer outage moves the end by itself', () => {
  const a = at('2027-01-04', { dataDir: dir }); a.down('icims'); a.finish();
  assert.equal(JSON.parse(readFileSync(join(dir, 'outage-state.json'), 'utf8')).icims, '2027-01-04');
  assert.equal(at('2027-01-10', { dataDir: dir }).holds(U), true); assert.equal(at('2027-01-12', { dataDir: dir }).holds(U), false);
});

test('no list or a broken one: no hold and no crash', () => {
  assert.equal(makeOutages({ file: join(dir, 'none.json'), log: () => {} }).holds(U), false);
  writeFileSync(join(dir, 'bad.json'), '{'); assert.equal(makeOutages({ file: join(dir, 'bad.json'), log: () => {} }).holds(U), false);
});

test('the crawl asks before every closing', () => {
  const s = readFileSync(new URL('../crawl.mjs', import.meta.url), 'utf8').split('\n');
  const closes = s.map((l, i) => [l, i]).filter(([l]) => /row\.status = '(gone|unknown)'/.test(l));
  assert.ok(closes.length >= 4);
  for (const [l, i] of closes) assert.ok(s.slice(Math.max(0, i - 12), i + 1).some((x) => x.includes('outages.holds(')), `line ${i + 1}: ${l.trim()}`);
});
