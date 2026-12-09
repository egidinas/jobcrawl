// Regression tests for three CodeRabbit whole-codebase findings (isolated SQLite fixtures):
//   P1 imported jobs are missing from resolved snapshots; P2 feeds emit jobs whose latest event is a departure;
//   P2 the MCP search index keeps serving text after retention/compaction removed it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { runBoardOn } from '../run-board.mjs';
import { runResolver } from '../resolve/resolver.mjs';
import { readSnapshot, readAfter } from '../outputs/source.mjs';
import { PostingIndex } from '../mcp/fts.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-cr-'));
const T = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const URL1 = 'https://boards.greenhouse.io/acme/jobs/4011';
const SECRET = 'Zirconiumwidget';
const item = (extra = {}) => ({ url: URL1, title: 'Senior Thermal Engineer', location: 'Munich, Germany', postedAt: '2026-11-02', ...extra });
const read = (store, at, items) => runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => at, storeText: true });
const resolve = (store, at) => runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => at });

/** A store with one open posting, built by an import: postings and board rows but no events (as importJson writes them). */
async function importedStore() {
  const src = await openSqliteStore(tmp());
  await read(src, T(20), [item()]);
  const store = await openSqliteStore(tmp());
  const st = src.openBoard('Acme');
  store.withTransaction((db) => {
    for (const [id, rec] of Object.entries(st.postings)) db.prepare('INSERT INTO postings (board, id, status, rec) VALUES (?, ?, ?, ?)').run('Acme', id, rec.status, JSON.stringify(rec));
    const { postings, ...meta } = st;
    db.prepare('INSERT INTO boards (board, seq, state, updated_at) VALUES (?, ?, ?, ?)').run('Acme', st.seq, JSON.stringify(meta), T(20).toISOString());
    db.prepare('INSERT INTO imports (board, source, seq, event_id, postings, at) VALUES (?, ?, ?, ?, ?, ?)').run('Acme', 'test', st.seq, 0, 1, T(20).toISOString());
  });
  src.close();
  return store;
}

test('P1 snapshot from the resolved stream: an open imported job (silent baseline) is in the snapshot', async () => {
  const store = await importedStore();
  await resolve(store, T(21));
  assert.equal(readSnapshot(store, { from: 'delta' }).records.length, 1, 'the delta snapshot has the open job');
  const snap = readSnapshot(store, { from: 'resolved' });
  assert.equal(snap.records.length, 1, 'the resolved snapshot must have it too');
  assert.equal(snap.records[0].status, 'open');
  assert.equal(snap.records[0].title, 'Senior Thermal Engineer');
  store.close();
});

test('P2 feed (delta): a job added and then departed after the cursor is not emitted as an addition', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(20), [item()]);
  for (let d = 21; d <= 26; d++) await read(store, T(d), []);   // enough misses to depart
  const ops = store.events({ after: 0, limit: 100 }).map((e) => e.op);
  assert.ok(ops.includes('added') && ops.includes('departed'), ops.join());
  const r = readAfter(store, { from: 'delta', after: 0, additions: true });
  assert.deepEqual(r.records.map((x) => x.op), [], 'latest event is a departure: no addition');
  assert.equal(r.last, store.maxEventId(), 'the bookmark may advance only because the departure was seen');
  store.close();
});

test('P2 feed (resolved): a job added and then departed after the cursor is not emitted as an addition', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(20), [item()]);
  for (let d = 21; d <= 26; d++) await read(store, T(d), []);
  await resolve(store, T(27));
  const r = readAfter(store, { from: 'resolved', after: 0, additions: true });
  assert.deepEqual(r.records.map((x) => `${x.op}:${x.status}`), [], 'latest resolved record is a departure: no addition');
  store.close();
});

test('P2 search: text removed by retention is no longer returned by an already-built MCP index', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(1), [item({ description: `<p>We need a ${SECRET} specialist for thermal vacuum work in Munich.</p>` })]);
  const idx = new PostingIndex(store);
  assert.equal((await idx.search({ query: SECRET, status: 'all' })).rows.length, 1, 'indexed before retention');
  for (let d = 2; d <= 8; d++) await read(store, T(d), []);   // the job closes
  await idx.search({ query: SECRET, status: 'all' });          // index is warm on the current event_id
  const rep = store.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' });
  assert.ok(rep.closed_text_dropped >= 1, 'retention dropped the text');
  const after = await idx.search({ query: SECRET, status: 'all' });
  assert.equal(after.rows.length, 0, 'the retained-away text must not be searchable');
  idx.close(); store.close();
});
