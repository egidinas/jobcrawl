// Every provider of the registry reads its recorded public board from a tape (no network), and an unreadable answer (a 200 HTML
// "maintenance" page for every request) is an ERROR from the shared source interface (core/run-board.mjs readBoard), never an empty
// list reported as success. Tapes: crawler/tests/fixtures/providers/<id>.json (scripts/record_provider_fixtures.mjs).
// Run: node --test crawler/tests/provider-fixtures.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { providers } from '../providers.mjs';
import { readFromTape, whyNotGood } from '../provider-tape.mjs';
import { hasFixture, loadFixture, API_KEY_EXEMPT, FIXTURE_ENV } from '../provider-fixtures.mjs';

async function withEnv(id, fn) {
  const env = FIXTURE_ENV[id] ?? {}, old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('every provider has a fixture tape, or an explicit exemption that still has a synthetic one', () => {
  const lacking = Object.keys(providers).filter((id) => !hasFixture(id));
  assert.deepEqual(lacking, [], `providers without a fixture tape: ${lacking.join(', ')} (node scripts/provider_coverage.mjs)`);
  for (const id of Object.keys(API_KEY_EXEMPT)) assert.ok(providers[id], `exemption for an unknown provider ${id}`);
});

for (const id of Object.keys(providers)) {
  if (!hasFixture(id)) continue;
  const tape = loadFixture(id);
  test(`${id}: reads its recorded board`, async () => {
    assert.equal(tape.provider, id);
    const run = await withEnv(id, () => readFromTape(tape));
    assert.equal(whyNotGood(run), '', `${id} read from its tape`);
  });
  test(`${id}: an unreadable board throws, never an empty list as success`, async () => {
    const run = await withEnv(id, () => readFromTape(tape, { garbage: true }));
    assert.equal(run.ok, false, `${id}: a 200 HTML maintenance page came back as success with ${run.items?.length} postings`);
    assert.ok(run.error?.cls, 'the failure carries a class');
  });
}
