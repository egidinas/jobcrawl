// Identity/UUID parity with the e7279f9 reference and full-record hash stability over the recorded provider fixtures.
// The golden was first cut from e7279f9's canonical.mjs and is regenerated with regen-canonical-parity-golden.mjs (zone-less
// datetimes are read as UTC, so the hashes do not depend on the host timezone).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeJob } from '../canonical.mjs';
import { providers } from '../providers.mjs';
import { readFromTape } from '../provider-tape.mjs';
import { hasFixture, loadFixture, FIXTURE_ENV } from '../provider-fixtures.mjs';

const golden = JSON.parse(readFileSync(new URL('./fixtures/canonical_parity_e7279f9.json', import.meta.url), 'utf8'));
const stable = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v);

async function* records() {
  for (const id of Object.keys(providers)) {
    if (!hasFixture(id)) continue;
    const tape = loadFixture(id), env = FIXTURE_ENV[id] ?? {}, old = {};
    for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
    let run; try { run = await readFromTape(tape); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    for (const [i, it] of run.items.entries()) {
      yield { key: `${id}#${i}`, c: normalizeJob(it, { atsType: id, company: tape.entry?.name, boardUrl: tape.entry?.careers_url, fetchedAt: golden.fetchedAt }).canonical };
    }
  }
}

test('parity: identity and full-record hash match e7279f9 after projecting singleton clearance to its old scalar', async () => {
  let n = 0, randomIds = 0;
  for await (const { key, c } of records()) {
    const g = golden.items[key];
    assert.ok(g, `${key}: present in golden`);
    assert.equal(c.uuid, g.uuid, `${key}: uuid`);
    assert.equal(c.ats_id, g.ats_id, `${key}: ats_id`);
    if (g.ats_id == null) {
      // no ATS id: both generations fall back to a random per-run id; only the shape is comparable
      assert.match(c.global_id, /^[a-z0-9_]+:.*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, `${key}: random fallback shape`);
      assert.equal(c.global_id.split(':')[0], g.global_id.split(':')[0], `${key}: provider prefix`);
      randomIds++; n++; continue;
    }
    assert.equal(c.global_id, g.global_id, `${key}: global_id`);
    // e7279f9 stored one scalar. Verify the new shape before projecting
    // that one field back for the frozen reference hash. Never drop extra values.
    const levels = c.enrichment.clearance;
    if (levels !== null) {
      assert.ok(Array.isArray(levels) && levels.length === 1 && typeof levels[0] === 'string', key);
    }
    const legacy = { ...c, enrichment: { ...c.enrichment, clearance: levels === null ? null : levels[0] } };
    const sha = createHash('sha256').update(stable(legacy)).digest('hex').slice(0, 16);
    assert.equal(sha, g.sha, `${key}: full record`);
    n++;
  }
  assert.equal(n, Object.keys(golden.items).length, 'no golden item left unchecked');
});

test('contract: the record carries exactly the reference column set, in order', async () => {
  for await (const { c } of records()) { assert.deepEqual(Object.keys(c), golden.cols); break; }
  assert.equal(golden.cols.length, 45);
});

test('typed round-trip: JSON serialise/parse preserves types and values of every canonical record', async () => {
  let n = 0;
  for await (const { key, c } of records()) {
    const back = JSON.parse(JSON.stringify(c));
    assert.deepEqual(back, c, `${key}: round-trip`);
    for (const f of ['lat', 'lon', 'salary_min', 'salary_max']) assert.ok(c[f] == null || (typeof c[f] === 'number' && Number.isFinite(c[f])), `${key}: ${f} numeric or null`);
    assert.ok(c.is_remote == null || typeof c.is_remote === 'boolean', `${key}: is_remote bool/null`);
    n++;
  }
  assert.ok(n > 1000);
});

test('backwards compat: normalizeJob keeps every original adapter field on the returned job', async () => {
  const tape = loadFixture(Object.keys(providers).find((id) => hasFixture(id)));
  const run = await readFromTape(tape);
  const it = run.items[0], keys = Object.keys(it), out = normalizeJob({ ...it }, { atsType: 'x', fetchedAt: golden.fetchedAt });
  // `canonical` is excluded: once readBoard is wired (PR A.2) fixture items already carry one, and normalizeJob replaces it by design.
  for (const k of keys.filter((x) => x !== 'canonical')) assert.deepEqual(out[k], it[k], `field ${k} preserved`);
});

test('parity: synthetic id-bearing jobs reproduce the e7279f9 canonical record exactly (deterministic ids); random fallbacks match in shape', () => {
  const syn = JSON.parse(readFileSync(new URL('./fixtures/canonical_synthetic_e7279f9.json', import.meta.url), 'utf8'));
  let det = 0;
  for (const { atsType, input, expect } of syn.cases) {
    const c = normalizeJob({ ...input }, { atsType, company: 'Acme GmbH', boardUrl: 'https://boards.example/acme', fetchedAt: '2026-12-11T00:00:00.000Z' }).canonical;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(expect.global_id) && !/lever:a1b2/.test(expect.global_id)) {
      assert.match(c.global_id, /[0-9a-f]{8}-[0-9a-f]{4}-/); assert.equal(c.global_id.split(':')[0], expect.global_id.split(':')[0]);
      assert.deepEqual({ ...c, global_id: null }, { ...expect, global_id: null }, `${atsType}: record (random id masked)`);
    } else { assert.deepEqual(c, expect, `${atsType}:${input.id ?? input.externalPath ?? ''}`); det++; }
  }
  assert.ok(det >= 9, `deterministic cases ${det}`);
});

test('parity: the whole fixture set hashes identically under different host timezones (zone-less datetimes are UTC)', () => {
  const regen = fileURLToPath(new URL('./regen-canonical-parity-golden.mjs', import.meta.url));
  const outs = ['UTC', 'Europe/Berlin', 'America/Los_Angeles', 'Asia/Kolkata'].map((TZ) => {
    const r = spawnSync(process.execPath, [regen], { env: { ...process.env, TZ }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${TZ}: ${r.stderr}`);
    return r.stdout.split('\n').filter((l) => l.startsWith('items:') || l.startsWith('  ')).join('\n');
  });
  assert.match(outs[0], /changed: 0;/, 'the checked-in golden is current');
  for (const o of outs) assert.equal(o, outs[0]);
});
