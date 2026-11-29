// R4: the optional sqlite-vec index gives the same top-k as the JS scan (ids, order, scores), falls back cleanly, is maintained
// incrementally and never serves a stale or purged vector. Tests that need the extension skip when it is not installed
// (it is an optionalDependency: `npm install` fetches the prebuilt binary).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { VECTOR_DDL, encodeVector } from '../stages/vectors.mjs';
import { similarPostings } from '../stages/similar.mjs';
import { findSqliteVec, buildVecIndex, vecIndexStatus, similarAuto, VEC_FILE } from '../stages/vec-index.mjs';

const vec = await findSqliteVec();
const skip = vec.available ? false : `sqlite-vec not available: ${vec.reason}`;
const DIM = 16;
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const id = (i) => `jc1_v${String(i).padStart(5, '0')}`;
const vecOf = (r) => Float32Array.from({ length: DIM }, () => r() * 2 - 1);
const INS = 'INSERT INTO vectors (id, stage, cache_key, model, dim, dtype, blob, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

async function corpus(n = 600, seed = 7) {
  const dir = mkdtempSync(join(tmpdir(), 'jcx-vec-'));
  const store = await openSqliteStore(dir);
  const { runResolver } = await import('../resolve/resolver.mjs');
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => new Date(Date.UTC(2026, 10, 20, 12)) });   // creates the resolver tables
  const r = rng(seed);
  store.withTransaction((db) => {
    db.exec(VECTOR_DDL);
    db.exec('CREATE TABLE IF NOT EXISTS resolver_groups (id TEXT PRIMARY KEY, status TEXT, rec TEXT NOT NULL) WITHOUT ROWID');
    const iv = db.prepare(INS);
    const ig = db.prepare('INSERT INTO resolver_groups (id, status, rec) VALUES (?, ?, ?)');
    const dt = ['f32', 'f16', 'int8'];
    for (let i = 0; i < n; i++) {
      const v = vecOf(r);
      iv.run(id(i), 'embed', 'ck1', 'm@1', DIM, dt[i % 3], encodeVector(v, dt[i % 3]), `2026-11-20T00:00:${String(i % 60).padStart(2, '0')}Z`);
      ig.run(id(i), i % 4 === 0 ? 'dup' : 'open', JSON.stringify({ title: `t${i}`, status: i % 4 === 0 ? 'dup' : 'open' }));
    }
    // another model in the same stage: never compared
    iv.run('jc1_other', 'embed', 'ck1', 'm@2', DIM, 'f32', encodeVector(vecOf(r), 'f32'), '2026-11-20T00:01:00Z');
    ig.run('jc1_other', 'open', '{}');
  });
  return { dir, store };
}
const same = (a, b) => {
  assert.deepEqual(a.results.map((x) => x.id), b.results.map((x) => x.id));
  for (let i = 0; i < a.results.length; i++) assert.ok(Math.abs(a.results[i].score - b.results[i].score) < 1e-9);
};

test('vec index: same top-k as the JS scan (ids, order, scores) for several queries, k and status filters', { skip }, async () => {
  const { store } = await corpus();
  const built = await buildVecIndex(store);
  assert.equal(built.indexes.length, 2);                       // m@1 and m@2 are separate spaces
  assert.equal(built.indexes.find((x) => x.model === 'm@1').count, 600);
  for (const q of [id(0), id(1), id(77), id(333), id(599)]) {
    for (const k of [1, 5, 20, 100]) {
      for (const status of ['open', 'all']) {
        const a = await similarAuto(store, q, { k, status, fields: false });
        assert.equal(a.accel.used, 'sqlite-vec', JSON.stringify(a.accel));
        same(a, similarPostings(store, q, { k, status, fields: false }));
      }
    }
  }
  const o = await similarAuto(store, 'jc1_other', { k: 5, fields: false });
  assert.equal(o.results.length, 0, 'the lone vector of another model has no neighbours');
  store.close();
});

test('vec index: falls back to the scan (same answer) when off, dims, no index, stale', { skip }, async () => {
  const { dir, store } = await corpus(80);
  const base = similarPostings(store, id(3), { k: 5, fields: false });
  assert.equal((await similarAuto(store, id(3), { k: 5, fields: false })).accel.used, 'js', 'no index yet');
  await buildVecIndex(store);
  assert.equal((await similarAuto(store, id(3), { k: 5, fields: false, accel: 'off' })).accel.reason, 'off');
  assert.match((await similarAuto(store, id(3), { k: 5, dims: 4, fields: false })).accel.reason, /Matryoshka/);
  same(await similarAuto(store, id(3), { k: 5, fields: false }), base);
  // a store write after the build: stale, so the scan answers (and sees the new vector)
  const nv = Float32Array.from({ length: DIM }, (_, i) => (i === 3 ? 1 : 0.01));
  store.withTransaction((db) => db.prepare(INS).run('jc1_new', 'embed', 'ck1', 'm@1', DIM, 'f32', encodeVector(nv, 'f32'), '2026-11-21T00:00:00Z'));
  const st = await similarAuto(store, id(3), { k: 5, fields: false, status: 'all' });
  assert.equal(st.accel.used, 'js');
  assert.match(st.accel.reason, /stale/);
  assert.equal((await vecIndexStatus(store)).indexes.find((x) => x.model === 'm@1').fresh, false);
  store.close();
  assert.ok(existsSync(join(dir, VEC_FILE)));
});

test('vec index: maintained incrementally (added, changed, removed vectors) and fresh again afterwards', { skip }, async () => {
  const { store } = await corpus(120);
  await buildVecIndex(store);
  const r = rng(99);
  store.withTransaction((db) => {
    db.prepare(INS).run('jc1_add', 'embed', 'ck1', 'm@1', DIM, 'f32', encodeVector(vecOf(r), 'f32'), '2026-11-22T00:00:00Z');
    db.prepare("UPDATE vectors SET cache_key = 'ck2', blob = ?, dtype = 'f32', t = '2026-11-22T00:00:01Z' WHERE id = ?").run(encodeVector(vecOf(r), 'f32'), id(5));
    db.prepare('DELETE FROM vectors WHERE id IN (?, ?)').run(id(10), id(11));
  });
  const b = await buildVecIndex(store);
  const m1 = b.indexes.find((x) => x.model === 'm@1');
  assert.deepEqual([m1.added, m1.updated, m1.removed, m1.count], [1, 1, 2, 119]);
  assert.ok((await vecIndexStatus(store)).indexes.every((x) => x.fresh));
  const a = await similarAuto(store, id(5), { k: 10, status: 'all', fields: false });
  assert.equal(a.accel.used, 'sqlite-vec');
  assert.ok(!a.results.some((x) => x.id === id(10) || x.id === id(11)));
  same(a, similarPostings(store, id(5), { k: 10, status: 'all', fields: false }));
  store.close();
});

test('vec index: without the extension nothing is required (the scan answers, same result)', async () => {
  const { store } = await corpus(40);
  const r = await similarAuto(store, id(1), { k: 3, fields: false });
  assert.equal(r.results.length, 3);
  assert.ok(r.accel.used === 'js' || r.accel.used === 'sqlite-vec');
  same(r, similarPostings(store, id(1), { k: 3, fields: false }));
  store.close();
});

test('vec index: a takedown (purge) deletes the sidecar, so no purged vector stays on disk', { skip }, async () => {
  const { runBoardOn } = await import('../run-board.mjs');
  const { runResolver } = await import('../resolve/resolver.mjs');
  const { purge } = await import('../state/retention.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'jcx-vec-purge-'));
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  const items = [1, 2, 3].map((n) => ({ url: `https://boards.greenhouse.io/acme/jobs/${n}`, title: `Engineer ${n}`, location: 'Munich', postedAt: '2026-11-02', description: '<p>Work in a team.</p>' }));
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => new Date(Date.UTC(2026, 10, 20, 6)) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => new Date(Date.UTC(2026, 10, 20, 18)) });
  const ids = store.db.prepare('SELECT id FROM resolver_groups ORDER BY id').all().map((x) => x.id);
  const r = rng(5);
  store.withTransaction((db) => { db.exec(VECTOR_DDL); for (const i of ids) db.prepare(INS).run(i, 'embed', 'ck1', 'm@1', DIM, 'f32', encodeVector(vecOf(r), 'f32'), '2026-11-20T00:00:00Z'); });
  await buildVecIndex(store);
  assert.ok(existsSync(join(dir, VEC_FILE)));
  purge(store, { id: ids[0], reason: 'test' });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM vectors WHERE id = ?').get(ids[0]).n, 0);
  assert.equal(existsSync(join(dir, VEC_FILE)), false, 'the sidecar copy of the vectors is gone');
  assert.equal((await similarAuto(store, ids[1], { k: 5, fields: false, status: 'all' })).accel.used, 'js');
  store.close();
});

test('vec index: CLI vec-index builds and reports, similar uses it (--accel off does not), MCP similar_postings answers the same', { skip }, async () => {
  const { spawnSync } = await import('node:child_process');
  const CLI = join(import.meta.dirname, '..', '..', 'cli', 'jobcrawl.mjs');
  const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
  const cli = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: ENV, input: '' });
  const { dir, store } = await corpus(200);
  store.close();
  assert.match(cli(['vec-index', '--data', dir, '--status']).stdout, /no index/);
  const b = cli(['vec-index', '--data', dir, '--json']);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(JSON.parse(b.stdout).indexes.find((x) => x.model === 'm@1').count, 200);
  assert.match(cli(['vec-index', '--data', dir, '--status']).stdout, /200 indexed of 200\s+fresh/);
  const on = JSON.parse(cli(['similar', '--data', dir, '--id', id(4), '--k', '7', '--status', 'all', '--json']).stdout);
  const off = JSON.parse(cli(['similar', '--data', dir, '--id', id(4), '--k', '7', '--status', 'all', '--accel', 'off', '--json']).stdout);
  assert.equal(on.accel.used, 'sqlite-vec');
  assert.equal(off.accel.used, 'js');
  assert.deepEqual(on.results.map((x) => x.id), off.results.map((x) => x.id));
  const { openReadOnlyStore } = await import('../mcp/store-ro.mjs');
  const { buildTools } = await import('../mcp/tools.mjs');
  const ro = await openReadOnlyStore(dir, { kind: 'sqlite' });
  const tool = (await buildTools({ store: ro })).find((t) => t.name === 'similar_postings');
  const m = await tool.handler({ id: id(4), k: 7, status: 'all' });
  assert.deepEqual(m.data.results.map((x) => x.id), off.results.map((x) => x.id));
  ro.close();
});
