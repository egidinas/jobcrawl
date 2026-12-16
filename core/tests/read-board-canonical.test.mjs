// PR A.2: readBoard attaches the CanonicalJob record to every item without touching the adapter's own fields or the run envelope.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readBoard } from '../run-board.mjs';

const entry = { name: 'Acme GmbH', careers_url: 'https://boards.example/acme' };
const mk = (jobs, extra = {}) => {
  const list = [...jobs]; Object.assign(list, extra);
  return { resolve: () => ({ provider: 'greenhouse', slug: 'acme' }), providers: { greenhouse: { fetch: async () => list } } };
};
const STAPPLY_43_PLUS = 45;

test('readBoard attaches a 45-key canonical record and keeps every legacy adapter field byte-identical', async () => {
  const job = { id: 5259160007, title: 'QA Engineer', url: 'https://job-boards.greenhouse.io/acme/jobs/5259160007', location: 'Munich, Germany', description: 'Test', postedAt: '2026-12-01', customLegacy: { a: 1 } };
  const run = await readBoard(entry, mk([job]));
  assert.equal(run.ok, true); assert.equal(run.items.length, 1);
  const it = run.items[0];
  for (const k of Object.keys(job)) assert.deepEqual(it[k], job[k], `legacy field ${k} preserved`);
  assert.equal(Object.keys(it.canonical).length, STAPPLY_43_PLUS);
  assert.ok('nuts_code' in it.canonical && 'enrichment' in it.canonical);
  assert.equal(it.canonical.global_id, 'greenhouse:5259160007');
  assert.equal(it.canonical.ats_type, 'greenhouse'); assert.equal(it.canonical.company, 'Acme GmbH');
  assert.equal(it.canonical.url, job.url); assert.equal(it.canonical.title, job.title);
  assert.match(it.canonical.fetched_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('readBoard passes a source-stated clearance (meta.clearance) through to enrichment.clearance; null otherwise', async () => {
  const withC = { id: 'a1', title: 'Systems Engineer', url: 'https://x.example/a1', meta: { clearance: 'SÜ2' } };
  const without = { id: 'a2', title: 'Other', url: 'https://x.example/a2' };
  const run = await readBoard(entry, mk([withC, without]));
  assert.deepEqual(run.items[0].canonical.enrichment.clearance, ['SÜ2']);
  assert.equal(run.items[1].canonical.enrichment.clearance, null);
  assert.equal(run.items[0].canonical.enrichment.employer_scope, null);
  assert.deepEqual(run.items[0].meta, withC.meta, 'legacy meta untouched');
});

test('readBoard keeps the run envelope: incomplete / emptyOk flags survive the item mapping', async () => {
  const run = await readBoard(entry, mk([{ id: 1, title: 't', url: 'https://x.example/1' }], { incomplete: { reason: 'cap' } }));
  assert.equal(run.complete, false); assert.deepEqual(run.incomplete, { reason: 'cap' }); assert.deepEqual(run.items.incomplete, { reason: 'cap' });
  const empty = await readBoard(entry, mk([], { emptyOk: true }));
  assert.equal(empty.ok, true); assert.equal(empty.emptyOk, true); assert.equal(empty.items.length, 0); assert.equal(empty.items.emptyOk, true);
});

test('readBoard never throws for a malformed item: it falls back to the raw job without canonical', async () => {
  const run = await readBoard(entry, mk([{ id: 1, title: 't', url: 'https://x.example/1' }, null, 'junk']));
  assert.equal(run.ok, true); assert.equal(run.items.length, 3);
  assert.ok(run.items[0].canonical);
});

test('readBoard error and unsupported-entry paths are unchanged', async () => {
  const bad = await readBoard(entry, { resolve: () => null, providers: {} });
  assert.equal(bad.ok, false); assert.equal(bad.error.cls, 'CONFIG');
  const boom = await readBoard(entry, { resolve: () => ({ provider: 'greenhouse', slug: 'acme' }), providers: { greenhouse: { fetch: async () => { throw new Error('HTTP 500'); } } } });
  assert.equal(boom.ok, false);
});
