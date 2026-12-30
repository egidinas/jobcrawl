import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBreaker } from '../resilience.mjs';

const dns = { cls: 'DNS', code: 'ENOTFOUND', detail: 'getaddrinfo ENOTFOUND' };
const make = () => makeBreaker({ dryRun: true, log: () => {} });

test('dead tenants do not take the vendor down (iCIMS, 20-23 Dec 2026)', () => {
  const b = make();
  for (const h of ['careers-a.icims.com', 'careers-b.icims.com', 'careers-c.icims.com']) assert.equal(b.record('icims', h, false, dns), null);
  assert.equal(b.shouldSkip('icims', 'careers-viasat.icims.com'), false);
});

test('the same for a vendor with one key: three unknown names are three dead boards', () => {
  const b = make();
  for (const h of ['x.csod.com', 'y.csod.com', 'z.csod.com']) assert.equal(b.record('cornerstone', h, false, dns), null);
  assert.equal(b.shouldSkip('cornerstone', 'w.csod.com'), false);
});

test('a vendor that is really gone still trips: many hosts, none answers', () => {
  const b = make(); let k = null;
  for (let i = 0; i < 8 && !k; i++) k = b.record('icims', `careers-${i}.icims.com`, false, dns);
  assert.equal(k, 'icims'); b.commit(k, true); assert.equal(b.shouldSkip('icims', 'careers-viasat.icims.com'), true);
});

test('other failures of a one-key vendor trip as before', () => {
  const b = make(); let k = null;
  for (let i = 0; i < 3; i++) k = b.record('greenhouse', 'boards-api.greenhouse.io', false, { cls: 'HTTP_5XX', code: '503' });
  assert.equal(k, 'greenhouse');
});
