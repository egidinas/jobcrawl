// R5 migration test: stores written by the 0.1 and 0.2 releases open under the current code, upgrade their PRAGMA user_version when the
// schema moved, lose no data, and keep working (new crawl runs continue the per-board sequence, the same URL keeps its id, a takedown
// stays a takedown). The fixtures are built with the OLD code (core/tests/fixtures/store-compat/make-fixture.mjs) and committed, so CI
// needs no git history. A store that is NEWER than the code is refused, never opened half-way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteStore, SQLITE_SCHEMA_VERSION, SQLITE_FILE } from '../state/sqlite-store.mjs';
import { openReadOnlyStore } from '../mcp/store-ro.mjs';
import { runBoardOn } from '../run-board.mjs';
import { runResolver } from '../resolve/resolver.mjs';
import { dumpTables } from './fixtures/store-compat/dump.mjs';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'store-compat');
const expectedOf = (v) => JSON.parse(readFileSync(join(FIX, v, 'expected.json'), 'utf8'));
const copyOf = (v) => { const d = mkdtempSync(join(tmpdir(), `jcx-compat-${v}-`)); cpSync(join(FIX, v, 'store.sqlite'), join(d, SQLITE_FILE)); return d; };
const job = (b, n, title) => ({ url: `https://boards.greenhouse.io/${b}/jobs/${n}`, title, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${title}: synthetic fixture text about daily work.</p>` });
const postingsOf = (store, status = null) => new Map(store.snapshot({ status }).slice(1).map((p) => [p.url, p.jobcrawl.id]));   // [head, ...posting/v1]
const D = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));

for (const version of ['v0.1.0', 'v0.2.0']) {
  test(`${version} store: opens under the current code, user_version is upgraded, every old table keeps its rows`, async () => {
    const exp = expectedOf(version);
    assert.ok(exp.user_version <= SQLITE_SCHEMA_VERSION, 'the fixture is not newer than the code');
    const dir = copyOf(version);
    const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
    try {
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SQLITE_SCHEMA_VERSION, 'user_version upgraded to the current schema');
      assert.equal(store.integrity(), 'ok');
      const now = dumpTables(store.db);
      for (const [t, e] of Object.entries(exp.tables)) {
        assert.ok(now[t], `table ${t} still exists`);
        // vectors: the current code adds only an index. All other tables: the same rows, byte for byte.
        assert.deepEqual(now[t], e, `table ${t}: no row lost, none changed`);
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${version} store: keeps working after the upgrade (ids, sequence, lifecycle, takedown, resolver, read-only open)`, async () => {
    const dir = copyOf(version);
    const before = await openSqliteStore(dir, { storeText: true, keepDescription: true });
    const postings0 = postingsOf(before);
    const seq0 = before.db.prepare("SELECT seq FROM boards WHERE board = 'Acme'").get().seq;
    const events0 = before.maxEventId();
    before.close();
    assert.ok(postings0.size >= 3);

    const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
    try {
      // the same listing again: nothing new, the same ids, the board sequence goes on from where 0.x stopped
      const run = await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items: [job('acme', 1, 'Senior Thermal Test Engineer'), job('acme', 2, 'AIT Manager'), job('acme', 4, 'Supply Chain Lead'), job('acme', 9, 'New Role After Upgrade')], complete: true, emptyOk: true }, now: () => D(20) });
      assert.ok(run.seqFrom > seq0 && run.seqTo >= run.seqFrom, `seq continues (${seq0} -> ${run.seqFrom}..${run.seqTo})`);
      assert.ok(store.maxEventId() > events0, 'event ids continue');
      const now = postingsOf(store);
      for (const [url, pid] of postings0) assert.equal(now.get(url), pid, `id of ${url} is stable`);
      assert.ok(now.has(job('acme', 9, '').url), 'a new posting is added');
      assert.equal([...postingsOf(store, 'open').keys()].filter((u) => u.includes('/acme/')).length, 4, 'Acme: four open (3 re-listed + 1 new)');
      await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => D(20, 12) });
      assert.ok(store.db.prepare('SELECT COUNT(*) AS n FROM resolver_groups').get().n >= 4);
      if (version === 'v0.2.0') {
        // the takedown of the fixture survives: the purged URL is suppressed when a board lists it again
        assert.ok(store.tombstones().length > 0);
        const r = await runBoardOn(store, { name: 'Beta' }, { read: { ok: true, items: [job('beta', 1, 'Thermal Test Engineer'), job('beta', 2, 'Optical Engineer')], complete: true, emptyOk: true }, now: () => D(21) });
        assert.ok(r, 'the run completes');
        assert.equal(postingsOf(store).has(job('beta', 2, '').url), false, 'a purged posting is not readmitted');
      }
    } finally { store.close(); }
    const ro = await openReadOnlyStore(dir, { kind: 'sqlite' });
    try { assert.ok(ro.listBoards().includes('Acme')); } finally { ro.close(); }
    rmSync(dir, { recursive: true, force: true });
  });
}

test('a store newer than the code is refused, not opened half-way', async () => {
  const dir = copyOf('v0.2.0');
  const { loadSqlite } = await import('../state/sqlite-load.mjs');
  const { DatabaseSync } = await loadSqlite();
  const raw = new DatabaseSync(join(dir, SQLITE_FILE));
  raw.exec(`PRAGMA user_version=${SQLITE_SCHEMA_VERSION + 1}`);
  raw.close();
  await assert.rejects(() => openSqliteStore(dir), /newer than this jobcrawl/);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the refused handle until GC; the temp folder is the OS's to clean */ }
});
