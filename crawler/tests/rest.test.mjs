import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScope, newProbation, probationCycle, restDue, restVerdict, spotEarned } from '../relevance.mjs';

const T0 = Date.parse('2026-12-23T12:00:00Z'), now = new Date(T0).toISOString(), day = 864e5;
const cyc = (relevant, total, at) => ({ ok: true, total, relevant, irrelevant: total - relevant, now: new Date(at).toISOString(), nowMs: at });

test('a spot is earned by a share, not by one title on a long list', () => {
  assert.equal(spotEarned(2, 580), false);
  assert.equal(spotEarned(1, 8), true);
  assert.equal(spotEarned(58, 580), true);
  assert.equal(probationCycle(newProbation(now), cyc(2, 580, T0)).state, 'probation');
  assert.equal(probationCycle(newProbation(now), cyc(1, 6, T0)).state, 'promoted');
});

test('only a clear verdict sends an employer to rest', () => {
  assert.equal(restVerdict({ n: 378, other: 0.99, core: 0 }), true);
  assert.equal(restVerdict({ n: 561, other: 0.02, core: 300 }), false);
  assert.equal(restVerdict({ n: 3, other: 1, core: 0 }), false);
  assert.equal(restVerdict({ n: 100, other: 0.92, core: 8 }), false);
  assert.equal(restVerdict(undefined), false);
  assert.equal(restVerdict({ n: 40, other: 1, core: 0, vouched: true }), false);
});

test('rest lasts 30, 60, then 90 days, and also ends a protected or promoted spot', () => {
  const p = { A: { ...newProbation(now), state: 'promoted' } }, all = { A: { n: 200, other: 1, core: 0 }, B: { n: 200, other: 1, core: 0 }, C: { n: 200, other: 0.1, core: 90 } };
  assert.deepEqual(applyScope(p, all, [{ name: 'A' }, { name: 'B', pinned: true }, { name: 'C' }], { now, nowMs: T0 }), ['A']);
  assert.equal(p.A.state, 'resting'); assert.equal(p.B, undefined); assert.equal(p.C, undefined);
  assert.equal(restDue(p.A, T0 + 29 * day), false); assert.equal(restDue(p.A, T0 + 31 * day), true);
  let at = T0 + 31 * day; probationCycle(p.A, cyc(1, 200, at)); assert.equal(p.A.state, 'resting');
  assert.equal(restDue(p.A, at + 59 * day), false); at += 61 * day; assert.equal(restDue(p.A, at), true);
  probationCycle(p.A, cyc(0, 200, at)); assert.equal(restDue(p.A, at + 89 * day), false); assert.equal(restDue(p.A, at + 91 * day), true);
});

test('an employer comes back with a clear share of fitting roles and is then left alone for 90 days', () => {
  const p = {}, all = { A: { n: 50, other: 0.95, core: 0 } };
  applyScope(p, all, [{ name: 'A' }], { now, nowMs: T0 });
  const at = T0 + 40 * day; probationCycle(p.A, cyc(9, 20, at)); assert.equal(p.A.state, 'promoted');
  assert.deepEqual(applyScope(p, all, [{ name: 'A' }], { now, nowMs: at + 10 * day }), []);
  assert.deepEqual(applyScope(p, all, [{ name: 'A' }], { now, nowMs: at + 95 * day }), ['A']);
});

test('a failed read changes nothing', () => {
  const p = {}; applyScope(p, { A: { n: 50, other: 1, core: 0 } }, [{ name: 'A' }], { now, nowMs: T0 });
  const before = JSON.stringify(p.A); probationCycle(p.A, { ok: false, total: 0, relevant: 0, irrelevant: 0, now }); assert.equal(JSON.stringify(p.A), before);
});
