import test from 'node:test';
import assert from 'node:assert/strict';
import { walk } from '../eures-regional.mjs';
const boards = Array.from({length: 40}, (_,i) => ({ keyword: 'Example ' + i, ids: new Set(['1']) }));
const page = (total, start=1) => ({numberRecords: total, jvs: Array.from({length: Math.min(50, total-start+1)}, (_,i) =>
  ({id: String(i+start), employer: {name: 'Example 0 GmbH'}}))});
test('regional candidate comparison keeps the serial baseline separate', async () => {
  const x = await walk('de212', boards, async (_,p) => page(51, 50*(p-1)+1));
  assert.equal(x.reason, 'window complete');
  assert.equal(x.shared, 1);
  assert.equal(x.matchedPairs, 51);
  assert.equal(x.authoritative, false);
});
for (const [reason, get] of [
  ['capped', () => page(2001)],
  ['missing or duplicate id', () => page(100)],
  ['page size mismatch', () => ({numberRecords: 75, jvs: []})],
  ['total changed', (_,p) => page(99+p)],
  ['invalid response', () => ({jvs: []})],
]) test(reason, async () => {
  const x = await walk('de212', boards, get);
  assert.equal(x.reason, reason);
  assert.equal(x.authoritative, false);
});
test('expensive partition stops after its first page', async () => {
  const x = await walk('de212', boards.slice(0,1), () => page(51));
  assert.equal(x.pages, 1);
  assert.match(x.reason, /cost/);
});
