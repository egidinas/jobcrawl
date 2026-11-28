// Takedown (purge), retention and compaction (row 2B.5): the posting leaves every output, a tombstone blocks re-admission, retention runs on a
// fake clock, compaction leaves open postings byte-identical, an expired bookmark is an error and never a silent gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { runBoardOn } from '../run-board.mjs';
import { LEGACY_RULES } from '../delta/board-delta.mjs';
import { runResolver, resolvedRecords } from '../resolve/resolver.mjs';
import { readSnapshot, readAfter } from '../outputs/source.mjs';
import { render } from '../outputs/render.mjs';
import { parseFields } from '../outputs/fields.mjs';
import { PostingIndex } from '../mcp/fts.mjs';
import { validate } from '../schema/validate.mjs';
import { retentionOf, purgeHooks } from '../state/retention.mjs';
import { StateError } from '../state/board-store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', '..', 'cli', 'jobcrawl.mjs');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
const cli = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: ENV, input: '' });
const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-purge-'));
const T = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const FIELDS = parseFields(null);
const U = (n) => `https://boards.greenhouse.io/acme/jobs/${n}`;
const job = (n, title, extra = {}) => ({ url: U(n), title, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${title}: ${extra.word ?? 'plain'} work in our team, with many details about the daily tasks and tools.</p>`, ...extra });
const ITEMS = () => [job(401, 'Senior Zirconium Engineer', { word: 'zirconium' }), job(402, 'AIT Manager', { word: 'integration' }), job(403, 'Quality Lead', { word: 'quality' })];

async function fixture({ clock } = {}) {
  const dir = tmp();
  const store = await openSqliteStore(dir, { storeText: true, ...(clock ? { clock } : {}) });
  const read = (board, at, items, extra = {}) => runBoardOn(store, { name: board }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => at, ...extra });
  await read('Acme', T(20), ITEMS());
  await read('Beta', T(20, 7), [{ url: 'https://jobs.lever.co/beta/aaaa-1111', title: 'Systems Engineer', location: 'Berlin', postedAt: '2026-11-03', description: '<p>Systems work at Beta.</p>' }]);
  await read('Acme', T(21), ITEMS());
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(21, 12) });
  return { dir, store, read };
}
const allText = (store) => JSON.stringify([
  store.db.prepare('SELECT * FROM postings').all(), store.db.prepare('SELECT * FROM posting_text').all(), store.db.prepare('SELECT * FROM events').all(),
  store.db.prepare('SELECT * FROM ids').all(), store.db.prepare('SELECT * FROM id_alias').all(),
  store.db.prepare('SELECT * FROM resolver_members').all(), store.db.prepare('SELECT * FROM resolver_groups').all(), store.db.prepare('SELECT * FROM resolved').all(),
].map((rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])))));
const outputs = (store) => {
  const snap = readSnapshot(store, { from: 'delta', status: 'all' });
  const res = readSnapshot(store, { from: 'resolved', status: 'all' });
  const o = { now: T(22), fields: FIELDS, from: 'delta' };
  return [snap, res].map((s, i) => ['ndjson', 'jsonfeed', 'rss'].map((f) => render(f, s.records, { ...o, from: i ? 'resolved' : 'delta', watermark: s.header.watermark }))).flat().join('\n');
};

test('purge by url removes the posting from every table, output and the search index', async () => {
  const { store } = await fixture();
  const index = new PostingIndex(store);
  assert.equal((await index.search({ query: 'zirconium', status: 'all' })).rows.length, 1);
  assert.match(outputs(store), /Zirconium/);
  assert.match(allText(store), /irconium/);
  const keep = JSON.stringify(readSnapshot(store, { from: 'delta', status: 'all' }).records.filter((r) => !/Zirconium/.test(r.title)));

  const sum = store.purge({ url: U(401), reason: 'employer request #1' });
  assert.equal(sum.ids.length, 1);
  assert.equal(sum.postings, 1);
  assert.ok(sum.text_rows >= 1 && sum.events_scrubbed >= 1 && sum.resolver_rows >= 2, JSON.stringify(sum));
  assert.equal(sum.events_appended, 1);

  assert.doesNotMatch(outputs(store), /Zirconium|zirconium|jobs\/401/);
  assert.doesNotMatch(allText(store), /irconium|jobs\/401/);
  assert.equal((await index.search({ query: 'zirconium', status: 'all' })).rows.length, 0, 'the search index is rebuilt past the purge event');
  assert.equal(JSON.stringify(readSnapshot(store, { from: 'delta', status: 'all' }).records.filter((r) => !/Zirconium/.test(r.title))), keep, 'other postings are untouched');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM ids WHERE id = ?").get(sum.ids[0]).n, 0);
  // the store stays consistent: integrity, gapless per-board seq, the resolver runs again
  assert.equal(store.integrity(), 'ok');
  const seqs = store.db.prepare("SELECT seq FROM events WHERE board = 'Acme' AND seq IS NOT NULL ORDER BY seq").all().map((r) => Number(r.seq));
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  assert.equal(Number(store.db.prepare("SELECT seq FROM boards WHERE board = 'Acme'").get().seq), seqs.at(-1));
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(22, 12) });
  assert.doesNotMatch(JSON.stringify(resolvedRecords(store, { limit: 1000 })), /Zirconium/);
  store.close();
});

test('purge emits a delta event: bookmarked consumers see a removal, feeds do not carry it', async () => {
  const { store } = await fixture();
  const mark = store.maxEventId();
  store.bookmarkSet('site', mark);
  const sum = store.purge({ id: [...store.db.prepare("SELECT id FROM postings WHERE rec LIKE '%401%'").all()][0].id });
  const res = readAfter(store, { from: 'delta', after: store.bookmarkGet('site') });
  assert.equal(res.records.length, 1);
  assert.deepEqual([res.records[0].op, res.records[0].id, res.records[0].status, res.records[0].title], ['purged', sum.ids[0], 'purged', '']);
  const nd = render('ndjson', res.records, { fields: FIELDS, from: 'delta', kind: 'delta', watermark: {}, now: T(22) });
  assert.equal(JSON.parse(nd.split('\n')[1]).op, 'purged');
  assert.equal(JSON.parse(render('jsonfeed', res.records, { fields: FIELDS, now: T(22) })).items.length, 0);
  assert.doesNotMatch(render('rss', res.records, { fields: FIELDS, now: T(22) }), /<item>/);
  const ev = store.events({ after: mark });
  assert.equal(ev.length, 1);
  const { event_id, ...body } = ev[0];
  assert.ok(event_id > mark);
  assert.deepEqual(validate(body, 'delta-v1'), []);
  assert.doesNotMatch(JSON.stringify(ev), /employer|Zirconium/);
  // readAfter with additions=false still carries it, and a consumer replaying from 0 sees only removal for the id
  assert.equal(readAfter(store, { from: 'delta', after: 0, additions: false }).records.filter((r) => r.id === sum.ids[0]).every((r) => r.op === 'purged'), true);
  store.close();
});

test('a tombstone suppresses re-admission until --allow-readmit; a purged board stays out', async () => {
  const { store, read } = await fixture();
  store.purge({ url: U(401), reason: 'takedown' });
  const t = store.tombstones();
  assert.ok(t.length >= 2 && t.every((r) => /^[0-9a-f]{64}$/.test(r.h) && r.reason === 'takedown'));
  assert.doesNotMatch(JSON.stringify(t), /greenhouse|Zirconium/, 'tombstones hold hashes, no content');
  // a URL variant of the same posting is also suppressed (key hashes)
  const r = await read('Acme', T(22), [...ITEMS(), { ...job(401, 'Senior Zirconium Engineer'), url: `${U(401)}?utm_source=x` }]);
  assert.equal(r.suppressed, 2);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE rec LIKE '%401%'").get().n, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE board = 'Acme'").get().n, 2);
  assert.doesNotMatch(allText(store), /irconium/);
  // allow-readmit: admitted again, tombstone lifted, later runs without the flag keep it
  store.allowReadmit = true;
  const r2 = await read('Acme', T(23), ITEMS());
  assert.ok(!r2.suppressed);
  assert.equal(r2.events.filter((e) => e.op === 'added').length, 1);
  store.allowReadmit = false;
  assert.equal(store.tombstones().length, 0);
  await read('Acme', T(24), ITEMS());
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE board = 'Acme'").get().n, 3);
  // purge --board: every posting goes and the board itself is suppressed
  const b = store.purge({ board: 'Acme', reason: 'board takedown' });
  assert.equal(b.postings, 3);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE board = 'Acme'").get().n, 0);
  const r3 = await read('Acme', T(25), [job(499, 'Brand New Role')]);
  assert.equal(r3.suppressed, 1);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE board = 'Acme'").get().n, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE board = 'Beta'").get().n, 1);
  store.close();
});

test('purge --dry-run reports and writes nothing; exactly one selector; long reasons refused', async () => {
  const { store } = await fixture();
  const before = allText(store), mark = store.maxEventId();
  const sum = store.purge({ url: U(402), dryRun: true });
  assert.equal(sum.dry_run, true);
  assert.equal(sum.postings, 1);
  assert.equal(allText(store), before);
  assert.equal(store.maxEventId(), mark);
  assert.equal(store.tombstones().length, 0);
  assert.throws(() => store.purge({}), StateError);
  assert.throws(() => store.purge({ url: U(1), id: 'x' }), StateError);
  assert.throws(() => store.purge({ url: U(1), reason: 'x'.repeat(501) }), StateError);
  // an unknown url is still tombstoned (a later crawl must not admit it)
  const s2 = store.purge({ url: 'https://example.com/never-stored' });
  assert.equal(s2.postings, 0);
  assert.ok(store.tombstones().length >= 2);
  store.close();
});

test('purge hook for vector stores (row 2B.2) runs inside the transaction with the purged ids', async () => {
  const { store } = await fixture();
  const calls = [];
  purgeHooks.push((x) => calls.push({ ids: x.ids, boards: x.boards, tx: x.db === store.db }));
  try {
    const sum = store.purge({ url: U(403) });
    assert.deepEqual(calls, [{ ids: sum.ids, boards: ['Acme'], tx: true }]);
    purgeHooks.push(() => { throw new Error('vector store down'); });
    assert.throws(() => store.purge({ url: U(402) }), /vector store down/);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM postings WHERE rec LIKE '%402%'").get().n, 1, 'a failing hook rolls the whole purge back');
    assert.equal(store.tombstones().filter((r) => r.kind === 'id').length, 1);
  } finally { purgeHooks.length = 0; }
  store.close();
});

test('retention closed_days (fake clock): text of closed postings goes, metadata stays, open postings are untouched', async () => {
  let now = T(20).getTime();
  const { store, read } = await fixture({ clock: () => now });
  // 402 and 403 leave the board on day 22 (LEGACY rules: first complete miss closes)
  await read('Acme', T(22), [job(401, 'Senior Zirconium Engineer', { word: 'zirconium' })], { rules: LEGACY_RULES });
  const open401 = JSON.stringify(store.snapshot({ status: 'open' }).slice(1).filter((p) => /401/.test(p.url)));
  assert.match(open401, /irconium/);
  const closed = () => store.db.prepare("SELECT id FROM posting_text WHERE id IN (SELECT id FROM postings WHERE status <> 'open')").all().length;
  assert.equal(closed(), 2);
  assert.equal(retentionOf({}).closedDays, null, 'default off');
  assert.equal(retentionOf({ retention: { closed_days: 30, events_days: 90 } }).eventsDays, 90);
  let rep = store.compact({ closedDays: 7, now: () => T(26).getTime(), vacuum: 'none' });   // closed 4 days ago: kept
  assert.equal(rep.closed_text_dropped, 0);
  assert.equal(closed(), 2);
  rep = store.compact({ closedDays: 7, now: () => T(30).getTime(), vacuum: 'none', dryRun: true });
  assert.equal(rep.closed_text_dropped, 2);
  assert.equal(closed(), 2, 'dry run drops nothing');
  rep = store.compact({ closedDays: 7, now: () => T(30).getTime(), vacuum: 'none' });
  assert.equal(rep.closed_text_dropped, 2);
  assert.equal(closed(), 0);
  const departed = store.snapshot({ status: 'departed' }).slice(1);
  assert.equal(departed.length, 2);
  assert.ok(departed.every((p) => p.title && p.url && !p.jobcrawl.excerpt && !p.description), 'metadata kept, text dropped');
  assert.doesNotMatch(JSON.stringify(store.events({ after: 0 }).filter((e) => e.id && /402|403/.test(e.posting?.url ?? ''))), /excerpt/);
  assert.equal(JSON.stringify(store.snapshot({ status: 'open' }).slice(1).filter((p) => /401/.test(p.url))), open401, 'the open posting is byte-identical');
  assert.equal(store.compact({ closedDays: 7, now: () => T(31).getTime(), vacuum: 'none' }).closed_text_dropped, 0, 'idempotent');
  store.close();
});

test('retention events_days: old events compact into a baseline; an older bookmark is "bookmark expired", never a silent gap', async () => {
  const { store, read } = await fixture();
  store.bookmarkSet('old', 2);
  store.bookmarkSet('fresh', store.maxEventId());
  await read('Acme', T(28), ITEMS());
  await read('Acme', T(29), [...ITEMS(), job(404, 'New Role')]);
  const maxBefore = store.maxEventId();
  const open = JSON.stringify(store.snapshot({ status: 'all' }).slice(1));
  const total = Number(store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
  const dry = store.compact({ eventsDays: 5, now: () => T(30).getTime(), vacuum: 'none', dryRun: true });
  assert.ok(dry.events_compacted > 0 && dry.events_compacted < total);
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n), total);
  const rep = store.compact({ eventsDays: 5, now: () => T(30).getTime() });
  assert.equal(rep.events_compacted, dry.events_compacted);
  assert.deepEqual(rep.expired_consumers.includes('old'), true);
  assert.ok(rep.events_floor > 0 && rep.events_floor < maxBefore);
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM events').get().n), total - rep.events_compacted);
  // the error is explicit and says how to resync
  const bm = store.bookmarkGet('old');
  assert.throws(() => store.events({ after: bm }), (e) => e.code === 'BOOKMARK_EXPIRED' && /resync|Resync/.test(e.message) && e.floor === rep.events_floor);
  assert.throws(() => store.events({ after: 0 }), /bookmark expired/);
  assert.throws(() => [...store.readEvents({ Acme: 0 })], /bookmark expired/);
  // a bookmark at the floor (or a fresh snapshot position) keeps working, and event ids keep increasing
  assert.ok(store.events({ after: rep.events_floor }).length > 0);
  assert.equal(store.maxEventId(), maxBefore);
  store.bookmarkSet('old', store.snapshot().at(0).event_id);
  assert.deepEqual(store.events({ after: store.bookmarkGet('old') }), []);
  await read('Acme', T(31), ITEMS());
  assert.ok(store.events({ after: maxBefore }).every((e) => e.event_id > maxBefore));
  // state is untouched: every posting, open or closed, is byte-identical
  assert.equal(JSON.stringify(store.snapshot({ status: 'all' }).slice(1)).replace(/"last_seen":"[^"]*"/g, ''), open.replace(/"last_seen":"[^"]*"/g, ''));
  // the CLI reports it as a state error (exit 4), not a stack trace
  store.close();
});

test('the resolver bookmark is never compacted past (an internal consumer cannot resync)', async () => {
  const { store } = await fixture();
  const rb = store.bookmarkGet('resolver');
  assert.ok(rb > 0);
  const rep = store.compact({ eventsDays: 1, now: () => T(30).getTime(), vacuum: 'none' });
  assert.ok(rep.events_floor <= rb);
  store.close();
});

test('compact: bytes before/after, integrity, open postings identical, safe beside a reader in WAL', async () => {
  const { dir, store, read } = await fixture();
  for (let d = 22; d < 27; d++) await read('Acme', T(d), ITEMS().map((j) => ({ ...j, title: `${j.title} v${d}` })));
  const snapBefore = JSON.stringify(store.snapshot({ status: 'open' }).slice(1));
  const reader = await openSqliteStore(dir);
  let rep;
  reader.readTransaction(() => {   // a reader is mid-transaction while the compaction runs
    rep = store.compact({ eventsDays: 2, closedDays: 1, now: () => T(30).getTime() });
  });
  assert.ok(rep.bytes_before > 0 && rep.bytes_after > 0);
  assert.ok(['full', 'incremental'].includes(rep.vacuum));
  assert.equal(store.integrity(), 'ok');
  assert.equal(reader.integrity(), 'ok');
  assert.equal(JSON.stringify(store.snapshot({ status: 'open' }).slice(1)), snapBefore);
  assert.equal(JSON.stringify(reader.snapshot({ status: 'open' }).slice(1)), snapBefore);
  assert.ok(rep.bytes_after <= rep.bytes_before);
  assert.equal(store.compact({ vacuum: 'none' }).events_compacted, 0, 'no retention configured: nothing is dropped (default off)');
  reader.close(); store.close();
});

test('a new store is created with incremental auto-vacuum', async () => {
  const dir = tmp();
  const store = await openSqliteStore(dir);
  assert.equal(Number(store.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum), 2);
  assert.equal(Number(store.db.prepare('PRAGMA user_version').get().user_version), 2);
  store.close();
});

test('CLI: purge (dry run, then for real), feed shows the removal, compact reports, expired bookmark exits 4', async () => {
  const { dir, store } = await fixture();
  store.bookmarkSet('site', store.maxEventId());
  store.close();
  let r = cli(['purge', '--data', dir]);
  assert.equal(r.status, 2);
  r = cli(['purge', '--data', dir, '--url', U(401), '--dry-run', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).dry_run, true);
  r = cli(['purge', '--data', dir, '--url', U(401), '--reason', 'ticket 7', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).postings, 1);
  r = cli(['feed', '--data', dir, '--store', 'sqlite', '--consumer', 'site', '--format', 'ndjson', '--commit']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].op, 'purged');
  r = cli(['snapshot', '--data', dir, '--store', 'sqlite', '--format', 'rss', '--status', 'all']);
  assert.doesNotMatch(r.stdout, /Zirconium/);
  r = cli(['compact', '--data', dir, '--events-days', '1', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.ok(rep.events_compacted > 0 && rep.bytes_before > 0 && rep.bytes_after > 0);
  r = cli(['feed', '--data', dir, '--store', 'sqlite', '--after', '0']);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /bookmark expired/);
  r = cli(['compact', '--data', dir, '--vacuum', 'sideways']);
  assert.equal(r.status, 2);
  assert.ok(existsSync(join(dir, 'store.sqlite')));
  assert.match(cli(['--help']).stdout, /purge --data/);
});
