// Edge hand-back: the crawl reads exactly the boards the edge did not cover; anything doubtful leaves the crawl unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHandback, coveredBoards, HANDBACK_VERSION } from '../edge-handback.mjs';

const NOW = Date.parse('2026-12-04T22:00:00Z');
const boards = ['A', 'B', 'C', 'D'].map((name) => ({ name }));
const doc = (o = {}) => ({ v: HANDBACK_VERSION, at: '2026-12-04T21:50:00Z', tick: '2026-12-04T21:50', edge_boards: ['A', 'B', 'C'], covered: ['A', 'B'], remainder: ['C'], ...o });

test('covered edge boards are left out; the remainder and every non-edge board are read', () => {
  const r = applyHandback(boards, doc(), NOW);
  assert.deepEqual(r.keep.map((b) => b.name), ['C', 'D']);
  assert.deepEqual(r.skipped.map((b) => b.name), ['A', 'B']);
  assert.equal(r.why, '');
});

test('a stale, missing or unknown list changes nothing', () => {
  assert.equal(applyHandback(boards, doc({ at: '2026-12-04T20:00:00Z' }), NOW).keep.length, 4);
  assert.equal(applyHandback(boards, null, NOW).keep.length, 4);
  assert.equal(applyHandback(boards, doc({ v: 'other' }), NOW).keep.length, 4);
  assert.match(coveredBoards(doc({ at: 'x' }), NOW).why, /stale/);
});
