// R5: the frozen interfaces. `Source` (the provider shape of crawler/providers.mjs), `posting/v1` and `delta/v1` do not change
// incompatibly in 1.x; everything else stays 0.x-versioned (docs/ROADMAP.md, CHANGELOG "Compatibility promise").
//
// What is pinned here:
//   1. the two JSON schemas against committed copies (core/tests/fixtures/frozen/): the current schema must accept everything the frozen one
//      accepted and promise nothing more (no new required field, no removed or retyped property, no changed const / pattern / enum). A new
//      OPTIONAL property is the only allowed growth. A deliberate break needs a new schema version (posting/v2), not an edit.
//   2. the real writers: events and postings made by applyRun / toPosting validate against the FROZEN schemas and equal a committed golden.
//   3. the Source shape: every provider of the registry, the module exports, and the run result readBoard builds around a Source.
//   4. the exported names of the modules a 1.x consumer imports (package.json "exports" map).
// To change a golden on purpose: JC_UPDATE_GOLDEN=1 node --test core/tests/contract-frozen.test.mjs, then say why in the CHANGELOG.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, loadSchema } from '../schema/validate.mjs';
import { applyRun, toPosting, emptyState, LEGACY_RULES } from '../delta/board-delta.mjs';
import { readBoard } from '../run-board.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FROZEN = join(HERE, 'fixtures', 'frozen');
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
const frozenSchema = (n) => readJson(join(FROZEN, `${n}-v1.schema.json`));
const PKG = readJson(join(HERE, '..', '..', 'package.json'));

// ---- 1. schema compatibility -----------------------------------------------------------------------------------------------------
/** Violations of "current is compatible with frozen": frozen documents stay valid, no new obligation. */
export function compat(frozen, cur, path = '$') {
  const bad = [];
  if (cur === undefined) return [`${path}: removed`];
  if (frozen.$ref || cur.$ref) { if (frozen.$ref !== cur.$ref) bad.push(`${path}: $ref ${frozen.$ref} -> ${cur.$ref}`); return bad; }
  for (const k of ['type', 'const', 'pattern', 'minimum', 'minLength', 'format']) {
    if (JSON.stringify(frozen[k]) !== JSON.stringify(cur[k])) bad.push(`${path}: ${k} ${JSON.stringify(frozen[k])} -> ${JSON.stringify(cur[k])}`);
  }
  if (JSON.stringify(frozen.enum) !== JSON.stringify(cur.enum)) bad.push(`${path}: enum ${JSON.stringify(frozen.enum)} -> ${JSON.stringify(cur.enum)}`);
  if (JSON.stringify([...(frozen.required ?? [])].sort()) !== JSON.stringify([...(cur.required ?? [])].sort())) bad.push(`${path}: required ${JSON.stringify(frozen.required)} -> ${JSON.stringify(cur.required)}`);
  if (frozen.additionalProperties !== cur.additionalProperties) bad.push(`${path}: additionalProperties ${frozen.additionalProperties} -> ${cur.additionalProperties}`);
  for (const [k, v] of Object.entries(frozen.properties ?? {})) bad.push(...compat(v, cur.properties?.[k], `${path}.${k}`));
  if (frozen.items) bad.push(...compat(frozen.items, cur.items, `${path}[]`));
  return bad;
}

for (const name of ['posting', 'delta']) {
  test(`${name}/v1: the schema is compatible with the frozen copy (additions of optional properties only)`, () => {
    const cur = loadSchema(`${name}-v1`);
    assert.deepEqual(compat(frozenSchema(name), cur), []);
    assert.equal(cur.$id, frozenSchema(name).$id);
  });
}

test('the compatibility checker itself: catches a new required field, a removed property, a changed enum, a retyped field', () => {
  const f = frozenSchema('delta');
  const mut = (fn) => { const c = structuredClone(f); fn(c); return compat(f, c); };
  assert.ok(mut((c) => c.required.push('producer')).length);
  assert.ok(mut((c) => delete c.properties.board).length);
  assert.ok(mut((c) => c.properties.op.enum.push('moved')).length);
  assert.ok(mut((c) => { c.properties.seq.type = 'string'; }).length);
  assert.deepEqual(mut((c) => { c.properties.extra_optional = { type: 'string' }; }), [], 'a new optional property is allowed');
});

// ---- 2. the writers ----------------------------------------------------------------------------------------------------------------
const job = (n, o = {}) => ({ url: `https://boards.greenhouse.io/acme/jobs/${n}`, title: `Engineer ${n}`, location: 'Munich, Germany', postedAt: '2026-11-02', description: `Text ${n}`, ...o });
const ok = (items, o = {}) => ({ ok: true, items, complete: true, emptyOk: true, ...o });
function history() {
  const at = (h) => new Date(Date.UTC(2026, 10, 10, h));
  const events = [];
  let state = null;
  const step = (run, h, rules) => { const r = applyRun(state, run, { board: 'Acme', now: at(h), ...(rules ? { rules } : {}) }); state = r.state; events.push(...r.events); };
  step(ok([job(1), job(2), job(3)]), 0, LEGACY_RULES);                                          // added x3, board-ok
  step(ok([job(1, { title: 'Senior Engineer 1' }), job(2), job(3)]), 1, LEGACY_RULES);          // changed
  step(ok([job(1, { title: 'Senior Engineer 1' }), job(2)]), 2, LEGACY_RULES);                  // departed (3)
  step({ ok: false, error: { cls: 'HTTP', detail: 'status 500' } }, 3, LEGACY_RULES);           // board-failed
  step(ok([job(1, { title: 'Senior Engineer 1' }), job(2), job(3)]), 4, LEGACY_RULES);          // reappeared (3)
  return { state, events };
}
const stripProducer = (events) => events.map(({ producer, ...e }) => { assert.match(producer, /^@egidinas\/jobcrawl@\d+\.\d+\.\d+/); return e; });

test('delta/v1 events from the real writer validate against the FROZEN schemas and equal the committed golden', () => {
  const { events } = history();
  const ops = new Set(events.map((e) => e.op));
  for (const op of ['added', 'changed', 'departed', 'board-failed', 'reappeared', 'board-ok']) assert.ok(ops.has(op), `history covers ${op}`);
  const fz = frozenSchema('delta'), fp = frozenSchema('posting');
  for (const e of events) {
    assert.deepEqual(validate(e, fz), [], JSON.stringify(e));
    if (e.posting) assert.deepEqual(validate(e.posting, fp), [], 'embedded posting/v1');
  }
  const golden = join(FROZEN, 'delta-events.golden.json');
  if (process.env.JC_UPDATE_GOLDEN) writeFileSync(golden, JSON.stringify(stripProducer(events), null, 1) + '\n');
  assert.deepEqual(stripProducer(events), readJson(golden));
});

test('posting/v1 from toPosting validates against the FROZEN schema and equals the committed golden (JSON-LD JobPosting plus the jobcrawl block)', () => {
  const rec = { url: 'https://boards.greenhouse.io/acme/jobs/7', title: 'Thermal Engineer', location: 'Munich, Germany', posted: '2026-11-02', dh: 'abcdef0123456789', status: 'open', first_seen: '2026-11-10T00:00:00.000Z', last_seen: '2026-11-12T00:00:00.000Z', excerpt: 'Short text', description: 'Long text' };
  const p = toPosting('Acme', 'jc1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', rec);
  assert.deepEqual(validate(p, frozenSchema('posting')), []);
  const golden = join(FROZEN, 'posting.golden.json');
  if (process.env.JC_UPDATE_GOLDEN) writeFileSync(golden, JSON.stringify(p, null, 1) + '\n');
  assert.deepEqual(JSON.parse(JSON.stringify(p)), readJson(golden));
  assert.equal(emptyState('X').schema, 'board-state/v1');
});

// ---- 3. Source ---------------------------------------------------------------------------------------------------------------------
const SOURCE_MEMBERS = new Set(['detect', 'fetch', 'fetchDescription', 'fetchOnce', 'probe', 'detailSince']);
const SOURCE_FROZEN = new Set(['detect', 'fetch', 'fetchDescription']);       // fetchOnce, probe and detailSince are internal helpers (0.x)

test('Source: every provider of the registry has the frozen shape (fetch required; detect and fetchDescription optional functions; no unknown member)', async () => {
  const { providers, resolve } = await import('../../crawler/providers.mjs');
  const ids = Object.keys(providers);
  assert.ok(ids.length >= 127, `the registry has ${ids.length} sources`);
  for (const id of ids) {
    const p = providers[id];
    assert.equal(typeof p.fetch, 'function', `${id}.fetch`);
    assert.ok(p.fetch.length <= 3, `${id}.fetch(slug, entry, ctx) takes at most three arguments`);
    for (const m of Object.keys(p)) assert.ok(SOURCE_MEMBERS.has(m), `${id} has an unknown member "${m}" (a new Source member is a contract change: document it, then list it here)`);
    for (const m of SOURCE_FROZEN) if (m in p) assert.equal(typeof p[m], 'function', `${id}.${m}`);
  }
  assert.equal(typeof resolve, 'function');
  assert.deepEqual(resolve({ careers_url: 'https://jobs.lever.co/acme' }), { provider: 'lever', slug: 'acme' });
  assert.equal(resolve({ careers_url: 'https://example.invalid/' }), null);
});

test('Source contract at the call site: items { title, url, location, postedAt, description? }, .incomplete / .emptyOk on the array, a throw is an error result (never an empty list)', async () => {
  const items = Object.assign([job(1), job(2)], { incomplete: 'page budget', emptyOk: true });
  const good = { stub: { fetch: async (slug, entry, ctx) => { assert.equal(slug, 'acme'); assert.equal(entry.name, 'Acme'); assert.ok(ctx.signal instanceof AbortSignal); return items; } } };
  const resolve = () => ({ provider: 'stub', slug: 'acme' });
  const r = await readBoard({ name: 'Acme' }, { providers: good, resolve });
  assert.deepEqual(Object.keys(r).sort(), ['complete', 'emptyOk', 'incomplete', 'items', 'ms', 'ok', 'provider', 'slug']);
  assert.equal(r.ok, true);
  assert.equal(r.complete, false, 'an incomplete list is not complete');
  assert.equal(r.incomplete, 'page budget');
  assert.equal(r.provider, 'stub');
  const bad = { stub: { fetch: async () => { throw new Error('HTTP 500 from the board'); } } };
  const e = await readBoard({ name: 'Acme' }, { providers: bad, resolve });
  assert.equal(e.ok, false);
  assert.deepEqual(e.items, []);
  assert.deepEqual(Object.keys(e.error).sort(), ['cls', 'detail']);
  const none = await readBoard({ name: 'Acme' }, { providers: {}, resolve: () => null });
  assert.equal(none.ok, false);
  assert.equal(none.error.cls, 'CONFIG');
});

// ---- 4. exported names -------------------------------------------------------------------------------------------------------------
const FROZEN_EXPORTS = {
  './core/id': ['ID_VERSION', 'base32', 'normaliseUrl', 'canonicalKey', 'idForKey', 'postingId', 'sha256'],
  './core/delta': ['STATE_SCHEMA', 'DELTA_SCHEMA', 'DEFAULT_RULES', 'LEGACY_RULES', 'emptyState', 'isComplete', 'normaliseItem', 'toPosting', 'applyRun', 'openPostings'],
  './core/schema': ['loadSchema', 'validate'],
  './core/run-board': ['readBoard', 'runBoard', 'runBoardOn'],
  './core/store-sqlite': ['SqliteStore', 'openSqliteStore', 'SQLITE_FILE', 'SQLITE_SCHEMA_VERSION', 'hasSqliteStore'],
  './crawler/providers.mjs': ['providers', 'resolve'],
};

test('the modules a consumer imports keep their exported names and stay in the package "exports" map', async () => {
  for (const [spec, names] of Object.entries(FROZEN_EXPORTS)) {
    const target = PKG.exports[spec] ?? PKG.exports[spec.replace(/^\.\/crawler\/.*/, './crawler/*')];
    assert.ok(target, `${spec} is exported by package.json`);
    const file = spec.startsWith('./crawler/') ? join(HERE, '..', '..', 'crawler', spec.slice('./crawler/'.length)) : join(HERE, '..', '..', target);
    const mod = await import(new URL(`file:///${file.replace(/\\/g, '/')}`).href);
    for (const n of names) assert.ok(n in mod, `${spec} exports ${n}`);
  }
  assert.equal((await import('../id.mjs')).ID_VERSION, 'jc1');
  assert.equal((await import('../delta/board-delta.mjs')).DELTA_SCHEMA, 'delta/v1');
});
