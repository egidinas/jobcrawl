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

test('imported snapshot watermark resumes at later changes and survives a purged last event', async () => {
  const store = await importedStore();
  await resolve(store, T(21));
  const before = readSnapshot(store, { from: 'resolved' });
  assert.ok(before.header.watermark.seq > 0);
  assert.equal(readAfter(store, { from: 'resolved', after: before.header.watermark.seq }).records.length, 0);
  await read(store, T(22), [item({ title: 'Principal Thermal Engineer' })]);
  await resolve(store, T(22, 7));
  const changes = readAfter(store, { from: 'resolved', after: before.header.watermark.seq });
  assert.equal(changes.records.length, 1);
  assert.equal(changes.records[0].title, 'Principal Thermal Engineer');
  assert.ok(changes.last > before.header.watermark.seq);
  const snap = readSnapshot(store, { from: 'resolved' });
  assert.equal(snap.records.length, 1);
  assert.equal(snap.records[0].title, 'Principal Thermal Engineer');
  store.purge({ id: snap.records[0].id });
  const afterPurge = readSnapshot(store, { from: 'resolved' });
  assert.deepEqual(afterPurge.records, []);
  assert.equal(afterPurge.header.watermark.seq, snap.header.watermark.seq);
  store.close();
});

test('feed reflects reappearance and purge after departures, across both streams and pages', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(1), [item()]);
  for (let d = 2; d <= 5; d++) await read(store, T(d), []);
  await resolve(store, T(5));
  const deltaMark = store.maxEventId();
  const resolvedMark = readSnapshot(store, { from: 'resolved' }).header.watermark.seq;
  await read(store, T(6), [item({ title: 'Reopened Engineer' })]);
  await resolve(store, T(6, 7));
  for (const [from, after] of [['delta', deltaMark], ['resolved', resolvedMark]]) {
    const page = readAfter(store, { from, after });
    assert.equal(page.records.length, 1, from);
    assert.equal(page.records[0].title, 'Reopened Engineer');
    assert.equal(page.records[0].op, 'reappeared');
    assert.deepEqual(readAfter(store, { from, after: page.last }).records, []);
  }
  const id = store.snapshot()[1].jobcrawl.id;
  store.purge({ id });
  const purged = readAfter(store, { from: 'delta', after: deltaMark });
  assert.deepEqual(purged.records.map((r) => [r.id, r.op]), [[id, 'purged']]);
  assert.equal(purged.records[0].title, '');
  assert.deepEqual(readSnapshot(store, { from: 'resolved' }).records, []);
  store.close();
});

test('retention invalidates a separate read-only MCP connection, while a dry run does not', async () => {
  const { openReadOnlyStore } = await import('../mcp/store-ro.mjs');
  const dir = tmp();
  const writer = await openSqliteStore(dir);
  await read(writer, T(1), [item({ description: `<p>${SECRET} unique skill.</p>` })]);
  for (let d = 2; d <= 5; d++) await read(writer, T(d), []);
  const reader = await openReadOnlyStore(dir);
  const idx = new PostingIndex(reader);
  assert.equal((await idx.search({ query: SECRET, status: 'all' })).rows.length, 1);
  const generation = reader.textGeneration();
  writer.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none', dryRun: true });
  assert.equal(reader.textGeneration(), generation);
  assert.equal((await idx.search({ query: SECRET, status: 'all' })).rows.length, 1);
  writer.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' });
  assert.ok(reader.textGeneration() > generation);
  assert.equal((await idx.search({ query: SECRET, status: 'all' })).rows.length, 0);
  idx.close(); reader.close(); writer.close();
});

test('feed page boundaries and readmission keep the newest event for each posting', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(1), [item()]);
  const first = readAfter(store, { from: 'delta', after: 0, limit: 1 });
  assert.deepEqual(first.records.map((r) => r.op), ['added']);
  for (let d = 2; d <= 5; d++) await read(store, T(d), []);
  const departure = readAfter(store, { from: 'delta', after: first.last });
  assert.deepEqual(departure.records, []);
  assert.equal(departure.last, store.maxEventId());
  const id = first.records[0].id;
  store.purge({ id });
  store.allowReadmit = true;
  await read(store, T(6), [item({ title: 'Readmitted Engineer' })]);
  const latest = readAfter(store, { from: 'delta', after: departure.last });
  assert.deepEqual(latest.records.map((r) => [r.id, r.op, r.title]), [[id, 'added', 'Readmitted Engineer']]);
  store.close();
});

test('retention removes resolver member excerpts as well as stored posting text', async () => {
  const store = await openSqliteStore(tmp());
  await read(store, T(1), [item({ description: `<p>${SECRET} unique skill.</p>` })]);
  await resolve(store, T(1, 7));
  for (let d = 2; d <= 5; d++) await read(store, T(d), []);
  await resolve(store, T(5, 7));
  const members = () => store.db.prepare('SELECT rec FROM resolver_members').all().map((r) => JSON.parse(r.rec));
  assert.match(members()[0].ex, new RegExp(SECRET));
  assert.equal(store.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' }).closed_text_dropped, 1);
  assert.equal(members()[0].ex, undefined);
  assert.ok(!JSON.stringify(readSnapshot(store, { from: 'resolved', status: 'all' })).includes(SECRET));
  store.close();
});

// ---- CodeRabbit review of PR #28 ---------------------------------------------------------------------------------------------------------
const readBoard = (store, board, at, items) => runBoardOn(store, { name: board }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => at, storeText: true });

test('PR28 feed (delta): a departure on board A does not hide the addition still pending on board B (same URL, same id)', async () => {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(20), [item()]);
  await readBoard(store, 'Beta', T(20, 7), [item()]);
  for (let d = 21; d <= 26; d++) { await readBoard(store, 'Acme', T(d), []); await readBoard(store, 'Beta', T(d, 7), [item()]); }
  const ev = store.events({ after: 0, limit: 100 });
  assert.ok(ev.some((e) => e.board === 'Acme' && e.op === 'departed'), 'A departed');
  assert.ok(!ev.some((e) => e.board === 'Beta' && e.op === 'departed'), 'B still lists it');
  const r = readAfter(store, { from: 'delta', after: 0, additions: true });
  assert.equal(r.records.length, 1, 'the job is open on B and must be fed');
  assert.equal(r.records[0].op, 'added');
  store.close();
});

test('PR28 feed (delta): an open refresh (description filled in later) keeps the pending addition; a later departure still suppresses it', async () => {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(20), [item()]);
  await readBoard(store, 'Acme', T(21), [item({ description: '<p>Now with a description text.</p>' })]);
  const ops = store.events({ after: 0, limit: 100 }).map((e) => e.op);
  assert.ok(ops.includes('refreshed'), ops.join());
  const r = readAfter(store, { from: 'delta', after: 0, additions: true });
  assert.deepEqual(r.records.map((x) => x.op), ['added'], 'the refresh must not erase the pending addition');
  for (let d = 22; d <= 27; d++) await readBoard(store, 'Acme', T(d), []);
  assert.deepEqual(readAfter(store, { from: 'delta', after: 0, additions: true }).records, [], 'a later departure suppresses it');
  store.close();
});

async function closedWithResolver() {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(1), [item({ description: `<p>We need a ${SECRET} specialist.</p>` })]);
  await resolve(store, T(2));
  for (let d = 3; d <= 9; d++) await readBoard(store, 'Acme', T(d), []);
  return store;
}
const memberRecs = (store) => store.readTransaction((db) => db.prepare('SELECT rec FROM resolver_members').all().map((r) => JSON.parse(r.rec)));

test('PR28 retention: resolver member excerpts of closed postings whose text was compacted earlier are removed by a later compaction', async () => {
  const store = await closedWithResolver();
  await resolve(store, T(10));
  store.withTransaction((db) => db.prepare('DELETE FROM posting_text').run());   // the text went in an earlier compaction that left the member excerpt behind
  store.withTransaction((db) => { for (const r of db.prepare('SELECT board, id, rec FROM resolver_members').all()) db.prepare('UPDATE resolver_members SET rec = ? WHERE board = ? AND id = ?').run(JSON.stringify({ ...JSON.parse(r.rec), ex: `old ${SECRET}` }), r.board, r.id); });
  assert.ok(memberRecs(store).every((m) => m.ex), 'fixture: members carry an excerpt');
  store.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' });
  assert.ok(memberRecs(store).every((m) => !('ex' in m)), 'excerpts removed');
  store.close();
});

test('PR28 resolver: a checkpoint built before a compaction does not write the removed excerpt back', async () => {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(1), [item({ description: `<p>We need a ${SECRET} specialist.</p>` })]);
  await resolve(store, T(2));
  assert.ok(memberRecs(store).some((m) => m.ex), 'fixture: the member holds the excerpt');
  for (let d = 3; d <= 9; d++) await readBoard(store, 'Acme', T(d), []);
  const events = store.events.bind(store);
  let done = false;
  store.events = (o) => { const r = events(o); if (!done && r.length) { done = true; store.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' }); } return r; };   // compaction lands while the resolver holds its loaded state
  await resolve(store, T(10));
  assert.ok(done, 'compaction ran mid-resolve');
  assert.ok(memberRecs(store).every((m) => !('ex' in m)), 'the checkpoint must not restore ex');
  store.close();
});

test('PR28 retention: a posting that reopens after the keep set was read keeps its text and excerpt', async () => {
  const store = await closedWithResolver();
  await resolve(store, T(10));
  const wt = store.withTransaction.bind(store);
  store.withTransaction = (fn) => { store.db.prepare("UPDATE postings SET status = 'open'").run(); return wt(fn); };   // reopened between the keep read and the write
  store.compact({ closedDays: 1, now: () => T(30).getTime(), vacuum: 'none' });
  store.withTransaction = wt;
  assert.ok(store.readTransaction((db) => db.prepare('SELECT COUNT(*) AS n FROM posting_text').get().n) >= 1, 'text kept');
  assert.ok(memberRecs(store).some((m) => m.ex), 'excerpt kept');
  store.close();
});

test('PR28 retention: an id shared by two closed boards is selected when ANY row is past the cutoff, whatever the row order', async () => {
  const store = await closedWithResolver();
  await resolve(store, T(10));
  store.withTransaction((db) => {
    db.prepare('DELETE FROM posting_text').run();
    const a = db.prepare("SELECT id, rec FROM postings WHERE board = 'Acme'").get();
    const rec = JSON.parse(a.rec);
    db.prepare("UPDATE postings SET status = 'departed', rec = ? WHERE board = 'Acme'").run(JSON.stringify({ ...rec, status: 'departed', departed_at: T(29).toISOString() }));   // newer, not eligible, sorts first
    db.prepare("INSERT INTO postings (board, id, status, rec) VALUES ('Beta', ?, 'departed', ?)").run(a.id, JSON.stringify({ ...rec, status: 'departed', departed_at: T(2).toISOString() }));   // older, eligible
    for (const r of db.prepare('SELECT board, id, rec FROM resolver_members').all()) db.prepare('UPDATE resolver_members SET rec = ? WHERE board = ? AND id = ?').run(JSON.stringify({ ...JSON.parse(r.rec), ex: `old ${SECRET}` }), r.board, r.id);
  });
  store.compact({ closedDays: 5, now: () => T(30).getTime(), vacuum: 'none' });
  assert.ok(memberRecs(store).every((m) => !('ex' in m)), 'excerpt removed');
  store.close();
});

test('feed (delta): among open boards the latest event wins regardless of first board order', async () => {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(20), [item()]);
  await readBoard(store, 'Beta', T(20, 7), [item()]);
  await readBoard(store, 'Acme', T(21), [item({ title: 'Updated Acme title' })]);
  const r = readAfter(store, { from: 'delta', after: 0 });
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].title, 'Updated Acme title');
  assert.equal(r.records[0].op, 'changed');
  store.close();
});

test('feed (delta): a later readmission wins over purged records from another board', async () => {
  const store = await openSqliteStore(tmp());
  await readBoard(store, 'Acme', T(20), [item()]);
  await readBoard(store, 'Beta', T(20, 7), [item()]);
  const id = store.snapshot()[1].jobcrawl.id;
  store.purge({ id });
  store.allowReadmit = true;
  await readBoard(store, 'Acme', T(21), [item({ title: 'Readmitted on Acme' })]);
  const r = readAfter(store, { from: 'delta', after: 0 });
  assert.deepEqual(r.records.map((x) => [x.id, x.op, x.title]), [[id, 'added', 'Readmitted on Acme']]);
  store.close();
});
