// Escalating per-host hold after 429/503 without Retry-After (crawler/hostbackoff.mjs). No network.
// Run: node --test crawler/tests/hostbackoff.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostBackoff, MAX_FACTOR } from '../hostbackoff.mjs';

test('a refusal after the hold ran out doubles the next default hold, up to the cap', () => {
  let t = 1_000_000;
  const b = new HostBackoff({ now: () => t });
  assert.equal(b.refused('h', 30), 30);
  t += 31_000;
  assert.equal(b.refused('h', 30), 60);
  t += 61_000;
  assert.equal(b.refused('h', 30), 120);
  t += 121_000;
  assert.equal(b.refused('h', 30), 30 * MAX_FACTOR);
  t += 121_000;
  assert.equal(b.refused('h', 30), 30 * MAX_FACTOR);
});

test('refusals of one burst count once; a longer Retry-After still lengthens the hold', () => {
  let t = 0;
  const b = new HostBackoff({ now: () => t });
  assert.equal(b.refused('h', 30), 30);
  t += 1000;
  assert.equal(b.refused('h', 30), 0);       // same burst
  t += 1000;
  assert.equal(b.refused('h', 30, 90), 90);  // server asks for more
  t += 91_000;
  assert.equal(b.refused('h', 30), 60);      // only one escalation step so far
});

test('Retry-After is the server figure; a served response resets the streak; hosts are independent', () => {
  let t = 0;
  const b = new HostBackoff({ now: () => t });
  assert.equal(b.refused('a', 10, 5), 5);
  t += 6000;
  assert.equal(b.refused('a', 10), 20);
  b.served('a');
  t += 21_000;
  assert.equal(b.refused('a', 10), 10);
  assert.equal(b.refused('b', 10), 10);
  t += 60_000;
  b.served('a'); b.served('b');
  b.sweep();
  assert.equal(b.until.size, 0);
});

test('policy: a reset policy forgets the escalation and the burst hold (backoff lives in the policy state)', async () => {
  const { resetPolicy, checkResponse, cooldownLeftMs } = await import('../policy.mjs');
  const res = (status) => ({ status, headers: new Headers() });
  resetPolicy();
  checkResponse('https://reset-test.example/a', res(429));
  assert.ok(cooldownLeftMs('reset-test.example') > 25_000);
  resetPolicy();
  assert.equal(cooldownLeftMs('reset-test.example'), 0);
  checkResponse('https://reset-test.example/a', res(429));   // would be 0 s (burst) if the old hold survived the reset
  assert.ok(cooldownLeftMs('reset-test.example') > 25_000);
  resetPolicy();
});
