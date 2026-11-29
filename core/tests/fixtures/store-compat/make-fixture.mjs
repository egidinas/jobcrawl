// Builds the committed store fixtures of core/tests/store-compat.test.mjs with the code of an OLD release (never with current code):
//   git archive v0.2.0 | tar -x -C /tmp/old02 && node core/tests/fixtures/store-compat/make-fixture.mjs /tmp/old02 core/tests/fixtures/store-compat/v0.2.0
//   (same for v0.1.0). It needs only the old tree; the fixture is committed so CI needs no git history.
// Output folder: store.sqlite (checkpointed, no -wal/-shm), expected.json (user_version, and per table the row count and a sha256 of its rows).
// The content: two boards with three runs (added, changed, departed events), a duplicate pair for the resolver, a purged posting with its
// tombstone, and (when the old code has the vectors table) two vectors. All titles are synthetic.
import { mkdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dumpTables } from './dump.mjs';

const [root, outDir] = process.argv.slice(2).map((p) => resolve(p));
if (!root || !outDir) { console.error('usage: make-fixture.mjs <old tree> <out dir>'); process.exit(2); }
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { openSqliteStore } = await imp('core/state/sqlite-store.mjs');
const { runBoardOn } = await imp('core/run-board.mjs');
const { runResolver } = await imp('core/resolve/resolver.mjs');
const { purge } = await imp('core/state/retention.mjs').catch(() => ({}));

const work = join(outDir, '_work');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const store = await openSqliteStore(work, { storeText: true, keepDescription: true });
const D = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const job = (b, n, title, loc = 'Munich, Germany') => ({ url: `https://boards.greenhouse.io/${b}/jobs/${n}`, title, location: loc, postedAt: '2026-11-02', description: `<p>${title}: synthetic fixture text about daily work.</p>` });
const read = (items) => ({ read: { ok: true, items, complete: true, emptyOk: true } });
await runBoardOn(store, { name: 'Acme' }, { ...read([job('acme', 1, 'Thermal Test Engineer'), job('acme', 2, 'AIT Manager'), job('acme', 3, 'Quality Lead')]), now: () => D(10) });
await runBoardOn(store, { name: 'Beta' }, { ...read([job('beta', 1, 'Thermal Test Engineer'), job('beta', 2, 'Optical Engineer', 'Berlin, Germany')]), now: () => D(10, 7) });
await runBoardOn(store, { name: 'Acme' }, { ...read([job('acme', 1, 'Senior Thermal Test Engineer'), job('acme', 2, 'AIT Manager'), job('acme', 4, 'Supply Chain Lead')]), now: () => D(12) });
for (const d of [13, 14, 16]) await runBoardOn(store, { name: 'Acme' }, { ...read([job('acme', 1, 'Senior Thermal Test Engineer'), job('acme', 2, 'AIT Manager'), job('acme', 4, 'Supply Chain Lead')]), now: () => D(d) });
await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => D(16, 12) });
if (purge) purge(store, { url: job('beta', 2, '').url, reason: 'fixture takedown' });
store.withTransaction((db) => {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vectors'").get();
  if (!has) db.exec('CREATE TABLE vectors (id TEXT NOT NULL, stage TEXT NOT NULL, cache_key TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL, dtype TEXT NOT NULL, blob BLOB NOT NULL, t TEXT NOT NULL, PRIMARY KEY (stage, id, cache_key)) WITHOUT ROWID');
  const id = db.prepare('SELECT id FROM resolver_groups ORDER BY id LIMIT 2').all();
  for (const [i, r] of id.entries()) db.prepare('INSERT INTO vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(r.id, 'embed', 'sk1_fixture', 'fixture@1', 2, 'f32', Buffer.from(new Float32Array([i + 1, 0.5]).buffer), '2026-11-16T12:00:00Z');
});
store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const expected = { made_with: JSON.parse((await import('node:fs')).readFileSync(join(root, 'package.json'), 'utf8')).version, user_version: store.db.prepare('PRAGMA user_version').get().user_version, tables: dumpTables(store.db) };
store.close();
copyFileSync(join(work, 'store.sqlite'), join(outDir, 'store.sqlite'));
rmSync(work, { recursive: true, force: true });
writeFileSync(join(outDir, 'expected.json'), JSON.stringify(expected, null, 1) + '\n');
console.log(`${outDir}: user_version ${expected.user_version}, ${Object.keys(expected.tables).length} tables, made with ${expected.made_with}`);
