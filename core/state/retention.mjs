// Takedown (purge), retention and compaction of the SQLite store (design row 2B.5; docs/PURGE.md). Operates on a SqliteStore through its
// write-transaction seam (withTransaction = BEGIN IMMEDIATE, one writer at a time, readers keep their WAL snapshot).
//
// purge        removes a posting from every place the store keeps it: posting rows, posting_text, the ids row and alias rows, the content of
//              every event that carried it (the event rows stay as bare 'purged' markers so event_ids and per-board seq stay gapless), and
//              the resolver's derived rows (members, groups, resolved records). The FTS5 index of the MCP server and the snapshot/feed outputs
//              are built from those tables, so they lose the posting at once (the index is rebuilt when the last event_id moves, and the purge
//              appends a 'purged' delta event, which moves it). It leaves a tombstone: sha256 of the id, of every URL key and of the board
//              name, the time and the operator's reason, no content. A later crawl that lists a tombstoned posting is suppressed
//              (run-board.mjs) unless the run is started with --allow-readmit.
//              VECTORS (row 2B.2, core/stages/vectors.mjs): the hook is `purgeHooks` below, called inside the same transaction with the purged
//              ids; the vectors table registers a function there that deletes the vectors of those ids (idempotent). Vectors are not text:
//              closed_days retention keeps them.
// retention    closed_days: the text (posting_text, the excerpt/description inside event and resolver bodies, and text-bearing stage outputs
//              through closedTextHooks) of postings that closed more
//              than N days ago is dropped, metadata kept. events_days: events older than N days are compacted away; the highest compacted
//              event_id is the store's events_floor, and a bookmark below it gets a BOOKMARK_EXPIRED error (never a silent gap).
// compact      applies the retention, then gives the pages back (incremental_vacuum, or VACUUM for a store created before auto_vacuum was on).
import { statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { idForKey, sha256 } from '../id.mjs';
import { DELTA_SCHEMA, isComplete } from '../delta/board-delta.mjs';
import { PRODUCER } from '../compat/envelope.mjs';
import { StateError } from './board-store.mjs';

const DAY = 86400e3;
const CHUNK = 20000;

/** Hooks called inside the purge transaction with ({ db, ids, boards }); stage outputs and the vectors table (rows 2B.1, 2B.2) plug in here. */
export const purgeHooks = [];
/**
 * Extensions that keep text derived from postings (stage outputs, row 2B.1) and must lose it with closed_days retention:
 * { candidates(db) -> ids that are not open anywhere and still hold such text, drop({ db, ids }) -> rows removed }. drop runs inside the
 * same transaction that drops the posting text.
 */
export const closedTextHooks = [];

export const hashId = (id) => sha256(`id:${id}`);
export const hashKey = (key) => sha256(`key:${key}`);
export const hashBoard = (board) => sha256(`board:${board}`);

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');
const chunks = (arr, n = 500) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

/** Drops the text fields from a stored JSON body (event: posting.excerpt/description + jobcrawl.excerpt; resolved/member: excerpt/description). */
function stripText(obj) {
  let changed = false;
  const drop = (o, keys) => { if (o && typeof o === 'object') for (const k of keys) if (k in o) { delete o[k]; changed = true; } };
  drop(obj, ['excerpt', 'description']);
  drop(obj?.posting, ['description']);
  drop(obj?.posting?.jobcrawl, ['excerpt']);
  return changed;
}

// ---- tombstone matching (used by run-board.mjs) --------------------------------------------------------------------------------------
/** The tombstone hashes of the store (a Set), or null when there are none. */
export function tombstoneSet(store) {
  return store.readTransaction((db) => {
    const rows = db.prepare('SELECT h FROM purged').all();
    return rows.length ? new Set(rows.map((r) => r.h)) : null;
  });
}
/** The tombstone hashes an item (by URL) or a board would match. */
export function hashesOf(store, url) {
  const keys = store.keysOf(url);
  return [...keys.map(hashKey), hashId(idForKey(keys[0]))];
}
/**
 * Splits a read's items into admitted and suppressed ones. Returns { items, suppressed: [{ url, hashes }], boardPurged }.
 * A purged board suppresses every item. Pure on the given tombstone set.
 */
export function filterPurged(store, set, board, items) {
  if (!set) return { items, suppressed: [], boardPurged: false };
  if (set.has(hashBoard(board))) return { items: [], suppressed: items.map((it) => ({ url: it?.url, hashes: [hashBoard(board)] })), boardPurged: true };
  const keep = [], suppressed = [];
  for (const it of items ?? []) {
    const hs = it?.url ? hashesOf(store, it.url).filter((h) => set.has(h)) : [];
    if (hs.length) suppressed.push({ url: it.url, hashes: hs }); else keep.push(it);
  }
  return { items: keep, suppressed, boardPurged: false };
}
/** A read with some items suppressed: it must not count misses or look empty when the source returned items (capped or empty stay as they were). */
export function adjustRun(run, kept, maxJobs = null) {
  return { ...run, items: kept, complete: isComplete(run, maxJobs) };
}
/** Lifts the tombstones of the given hashes and of their groups (--allow-readmit). */
export function liftTombstones(store, hashes) {
  if (!hashes.length) return 0;
  return store.withTransaction((db) => {
    let n = 0;
    for (const h of hashes) {
      const row = db.prepare('SELECT grp FROM purged WHERE h = ?').get(h);
      if (row) n += Number(db.prepare('DELETE FROM purged WHERE grp = ?').run(row.grp).changes);
    }
    return n;
  });
}

// ---- purge ---------------------------------------------------------------------------------------------------------------------------
/**
 * Purges by exactly one of { url, id, board }. opts: { reason, dryRun, now }. Returns a summary of what was (or, with dryRun, would be) removed.
 * One BEGIN IMMEDIATE transaction: either everything is removed and tombstoned, or nothing.
 */
export function purge(store, { url, id, board, reason = null, dryRun = false, now = () => new Date(store.clock()) } = {}) {
  const given = [url, id, board].filter((x) => x != null && x !== '');
  if (given.length !== 1) throw new StateError('purge: give exactly one of url, id or board');
  if (reason != null && String(reason).length > 500) throw new StateError('purge: reason is limited to 500 characters (it is stored in clear; never put personal data or posting text in it)');
  const t = now().toISOString();
  const work = (db) => {
    const sum = { by: url ? 'url' : id ? 'id' : 'board', ids: [], postings: 0, text_rows: 0, events_scrubbed: 0, aliases: 0, id_rows: 0, resolver_rows: 0, tombstones: 0, events_appended: 0, dry_run: !!dryRun };
    // 1. the ids this takedown covers
    let ids = new Set();
    if (id) ids.add(String(id));
    if (url) {
      const keys = store.keysOf(url);
      for (const k of keys) {
        const a = db.prepare('SELECT id FROM ids WHERE key = ?').get(k) ?? db.prepare('SELECT id FROM id_alias WHERE key = ?').get(k);
        if (a) ids.add(a.id);
      }
      // a stored record whose url is exactly the one given (a posting imported before its id keys were recorded)
      for (const r of db.prepare("SELECT DISTINCT id FROM postings WHERE json_extract(rec, '$.url') = ?").all(String(url))) ids.add(r.id);
      if (!ids.size) ids.add(idForKey(keys[0]));   // never stored: the id it would get, so a later crawl is matched by id as well as by key
    }
    if (board) for (const r of db.prepare('SELECT DISTINCT id FROM postings WHERE board = ?').all(board)) ids.add(r.id);
    ids = [...ids].sort();
    sum.ids = ids;
    // 2. what is stored for them
    const rows = [], keysById = new Map(), boardOfId = new Map();
    const addKey = (i, k) => { if (!keysById.has(i)) keysById.set(i, new Set()); keysById.get(i).add(k); };
    for (const g of chunks(ids)) {
      rows.push(...db.prepare(`SELECT board, id, rec FROM postings WHERE id IN (${placeholders(g.length)})`).all(...g));
      for (const r of db.prepare(`SELECT id, key, board FROM ids WHERE id IN (${placeholders(g.length)})`).all(...g)) { addKey(r.id, r.key); boardOfId.set(r.id, r.board); }
      for (const r of db.prepare(`SELECT id, key FROM id_alias WHERE id IN (${placeholders(g.length)})`).all(...g)) addKey(r.id, r.key);
    }
    for (const r of rows) { try { const u = JSON.parse(r.rec).url; if (u) for (const k of store.keysOf(u)) addKey(r.id, k); } catch { /* unreadable record: removed below anyway */ } }
    if (url) for (const i of ids) for (const k of store.keysOf(url)) addKey(i, k);
    sum.postings = rows.length;
    const hasResolver = hasTable(db, 'resolver_members');
    for (const g of chunks(ids)) {
      const ph = placeholders(g.length);
      sum.text_rows += Number(db.prepare(`SELECT COUNT(*) AS n FROM posting_text WHERE id IN (${ph})`).get(...g).n);
      sum.events_scrubbed += Number(db.prepare(`SELECT COUNT(*) AS n FROM events WHERE id IN (${ph}) AND op <> 'purged'`).get(...g).n);
      sum.aliases += Number(db.prepare(`SELECT COUNT(*) AS n FROM id_alias WHERE id IN (${ph})`).get(...g).n);
      sum.id_rows += Number(db.prepare(`SELECT COUNT(*) AS n FROM ids WHERE id IN (${ph})`).get(...g).n);
      if (hasResolver) sum.resolver_rows += Number(db.prepare(`SELECT COUNT(*) AS n FROM resolver_members WHERE id IN (${ph})`).get(...g).n)
        + Number(db.prepare(`SELECT COUNT(*) AS n FROM resolver_groups WHERE id IN (${ph})`).get(...g).n)
        + Number(db.prepare(`SELECT COUNT(*) AS n FROM resolved WHERE id IN (${ph})`).get(...g).n);
    }
    const hashes = [];   // [h, kind, grp]: a posting's id hash and key hashes share one group (lifted together)
    for (const i of ids) {
      hashes.push([hashId(i), 'id', hashId(i)]);
      for (const k of keysById.get(i) ?? []) hashes.push([hashKey(k), 'key', hashId(i)]);
    }
    if (board) hashes.push([hashBoard(board), 'board', hashBoard(board)]);
    sum.tombstones = hashes.length;
    if (dryRun) return sum;
    // 3. remove
    for (const g of chunks(ids)) {
      const ph = placeholders(g.length);
      db.prepare(`DELETE FROM postings WHERE id IN (${ph})`).run(...g);
      db.prepare(`DELETE FROM posting_text WHERE id IN (${ph})`).run(...g);
      db.prepare(`DELETE FROM id_alias WHERE id IN (${ph})`).run(...g);
      db.prepare(`DELETE FROM ids WHERE id IN (${ph})`).run(...g);
      // events: the rows stay (event_id and per-board seq are a gapless contract), their content goes
      const upd = db.prepare("UPDATE events SET op = 'purged', body = ? WHERE event_id = ?");
      for (const e of db.prepare(`SELECT event_id, board, seq, t, id FROM events WHERE id IN (${ph}) AND op <> 'purged'`).all(...g)) {
        upd.run(JSON.stringify({ schema: DELTA_SCHEMA, producer: PRODUCER, board: e.board, seq: e.seq, run: 'purged', t: e.t, op: 'purged', id: e.id }), e.event_id);
      }
      if (hasResolver) {
        db.prepare(`DELETE FROM resolver_members WHERE id IN (${ph})`).run(...g);
        db.prepare(`DELETE FROM resolver_groups WHERE id IN (${ph})`).run(...g);
        db.prepare(`DELETE FROM resolved WHERE id IN (${ph})`).run(...g);
        // groups that were a duplicate of a purged one stand alone again; the resolver recomputes them (status null) on its next run
        const idSet = new Set(g);
        for (const r of db.prepare("SELECT id, rec FROM resolver_groups WHERE rec LIKE '%\"dup_of\"%'").all()) {
          const rec = JSON.parse(r.rec);
          if (rec.dup_of && idSet.has(rec.dup_of)) { rec.dup_of = null; rec.status = null; db.prepare('UPDATE resolver_groups SET status = NULL, rec = ? WHERE id = ?').run(JSON.stringify(rec), r.id); }
        }
      }
    }
    // 4. tombstones (no content: hashes, time, reason)
    const insT = db.prepare('INSERT INTO purged (h, kind, grp, at, reason) VALUES (?, ?, ?, ?, ?) ON CONFLICT (h) DO UPDATE SET at = excluded.at, reason = excluded.reason');
    for (const [h, kind, grp] of hashes) insT.run(h, kind, grp, t, reason == null ? null : String(reason));
    // 5. the removal event, once per (board, id): a fresh event_id, so a consumer whose bookmark is past the scrubbed rows sees it
    const insE = db.prepare('INSERT INTO events (board, seq, op, id, t, body) VALUES (?, ?, ?, ?, ?, ?)');
    const seqs = new Map();
    const seen = new Set();
    for (const r of rows) {
      const k = `${r.board}\u0000${r.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const cur = seqs.get(r.board) ?? db.prepare('SELECT seq FROM boards WHERE board = ?').get(r.board)?.seq ?? null;
      const seq = cur == null ? null : cur + 1;
      if (seq != null) seqs.set(r.board, seq);
      insE.run(r.board, seq, 'purged', r.id, t, JSON.stringify({ schema: DELTA_SCHEMA, producer: PRODUCER, board: r.board, seq, run: `purge#${t}`, t, op: 'purged', id: r.id }));
      sum.events_appended++;
    }
    for (const [b, seq] of seqs) db.prepare('UPDATE boards SET seq = ?, updated_at = ? WHERE board = ?').run(seq, t, b);
    // an id no board holds any more (closed and pruned, or never stored) still gets its removal event, so consumers that hold it learn of it
    const held = new Set(rows.map((r) => r.id));
    for (const i of ids) if (!held.has(i) && (boardOfId.has(i) || url || id)) {
      const b = boardOfId.get(i) ?? '';
      insE.run(b, null, 'purged', i, t, JSON.stringify({ schema: DELTA_SCHEMA, producer: PRODUCER, board: b, seq: null, run: `purge#${t}`, t, op: 'purged', id: i }));
      sum.events_appended++;
    }
    for (const h of purgeHooks) h({ db, ids, boards: [...new Set(rows.map((r) => r.board))] });
    return sum;
  };
  if (dryRun) return store.readTransaction(work);
  const sum = store.withTransaction(work);
  // the optional sqlite-vec index (core/stages/vec-index.mjs) is a rebuildable cache beside the store that holds copies of the vectors:
  // a takedown removes it (it is rebuilt by `jobcrawl vec-index`), so no purged vector survives on disk
  if (sum.ids?.length && store.root) for (const sfx of ['', '-wal', '-shm', '-journal']) { try { rmSync(join(store.root, `vec-index.sqlite${sfx}`), { force: true }); } catch { /* best effort: a stale index is also refused by its own staleness check */ } }
  return sum;
}

// ---- retention and compaction -----------------------------------------------------------------------------------------------------------
const closedAtOf = (rec) => Date.parse(rec.departed_at ?? rec.unknown_since ?? rec.last_seen ?? '');

/** The retention settings of a profile.json object: { closedDays, eventsDays } (null = off). */
export function retentionOf(profile) {
  const r = profile?.retention ?? {};
  const n = (v) => (v == null ? null : (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null));
  return { closedDays: n(r.closed_days), eventsDays: n(r.events_days) };
}

const fileBytes = (file) => { let n = 0; for (const f of [file, `${file}-wal`]) { try { n += statSync(f).size; } catch { /* absent */ } } return n; };

/**
 * Applies the retention, then vacuums. opts: { closedDays, eventsDays, vacuum: 'auto'|'incremental'|'full'|'none', dryRun, now }.
 * Defaults are OFF (null): with neither setting, only the vacuum step runs. Returns the report.
 */
export function compact(store, { closedDays = null, eventsDays = null, vacuum = 'auto', dryRun = false, now = () => store.clock() } = {}) {
  const t0 = now();
  const rep = { dry_run: !!dryRun, closed_days: closedDays, events_days: eventsDays, closed_text_dropped: 0, closed_derived_dropped: 0, events_compacted: 0, events_floor: store.eventsFloor(),
    expired_consumers: [], vacuum: 'none', bytes_before: store.file === ':memory:' ? 0 : fileBytes(store.file), bytes_after: 0 };
  // 1. closed postings' text
  if (closedDays) {
    const cutoff = t0 - closedDays * DAY;
    const old = store.readTransaction((db) => {
      const rows = db.prepare("SELECT p.board AS board, p.id AS id, p.rec AS rec FROM postings p WHERE p.status <> 'open' AND EXISTS (SELECT 1 FROM posting_text t WHERE t.id = p.id)").all();
      // ids whose only remaining text is derived (stage outputs): their posting rows too
      const seen = new Set(rows.map((r) => r.id));
      const extra = [...new Set(closedTextHooks.flatMap((h) => h.candidates(db)))].filter((i) => !seen.has(i));
      for (const g of chunks(extra)) rows.push(...db.prepare(`SELECT id, rec FROM postings WHERE status <> 'open' AND id IN (${placeholders(g.length)})`).all(...g));
      // closed postings whose text an earlier compaction already removed but whose resolver member still holds the excerpt ("ex")
      // (board, id) rows, not ids: the cutoff is applied per row afterwards, so a newer row of a shared id must not hide an older eligible one
      const have = new Set(rows.map((r) => `${r.board} ${r.id}`));
      if (hasTable(db, 'resolver_members')) for (const r of db.prepare("SELECT p.board AS board, p.id AS id, p.rec AS rec FROM postings p WHERE p.status <> 'open' AND EXISTS (SELECT 1 FROM resolver_members m WHERE m.id = p.id AND m.rec LIKE '%\"ex\":%')").all()) if (!have.has(`${r.board} ${r.id}`)) rows.push(r);
      return rows;
    }).filter((r) => { const c = closedAtOf(JSON.parse(r.rec)); return Number.isFinite(c) && c <= cutoff; }).map((r) => r.id);
    // an id listed open on another board keeps its text (posting_text is shared per id)
    const keep = new Set(store.readTransaction((db) => db.prepare("SELECT DISTINCT id FROM postings WHERE status = 'open'").all()).map((r) => r.id));
    const ids = [...new Set(old)].filter((i) => !keep.has(i));
    rep.closed_text_dropped = ids.length;
    if (!dryRun) for (const chunk of chunks(ids, 200)) store.withTransaction((db) => {
      // re-check inside the write transaction: a posting that reopened since the keep set was read keeps its text and excerpt
      const open = new Set(db.prepare(`SELECT DISTINCT id FROM postings WHERE status = 'open' AND id IN (${placeholders(chunk.length)})`).all(...chunk).map((r) => r.id));
      const g = chunk.filter((i) => !open.has(i));
      if (!g.length) return;
      const ph = placeholders(g.length);
      db.prepare(`DELETE FROM posting_text WHERE id IN (${ph})`).run(...g);
      // Invalidate read-only search caches in the same transaction as each chunk of removed text.
      db.prepare("INSERT INTO store_meta (k, v) VALUES ('text_generation', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)").run();
      const upE = db.prepare('UPDATE events SET body = ? WHERE event_id = ?');
      for (const e of db.prepare(`SELECT event_id, body FROM events WHERE id IN (${ph}) AND op <> 'purged'`).all(...g)) {
        const b = JSON.parse(e.body);
        if (stripText(b)) upE.run(JSON.stringify(b), e.event_id);
      }
      if (hasTable(db, 'resolved')) {
        const upR = db.prepare('UPDATE resolved SET body = ? WHERE seq = ?');
        for (const e of db.prepare(`SELECT seq, body FROM resolved WHERE id IN (${ph})`).all(...g)) { const b = JSON.parse(e.body); if (stripText(b)) upR.run(JSON.stringify(b), e.seq); }
        const upM = db.prepare('UPDATE resolver_members SET rec = ? WHERE board = ? AND id = ?');
        for (const e of db.prepare(`SELECT board, id, rec FROM resolver_members WHERE id IN (${ph})`).all(...g)) {
          const b = JSON.parse(e.rec), hadExcerpt = 'ex' in b;
          delete b.ex; // Resolver members store their excerpt under the compact key "ex".
          if (stripText(b) || hadExcerpt) upM.run(JSON.stringify(b), e.board, e.id);
        }
      }
      for (const h of closedTextHooks) rep.closed_derived_dropped += Number(h.drop({ db, ids: g }) || 0);
    });
  }
  // 2. old events into a baseline epoch (the floor)
  if (eventsDays) {
    const horizon = new Date(t0 - eventsDays * DAY).toISOString();
    const { floor, perBoard } = store.readTransaction((db) => {
      const firstNew = db.prepare('SELECT MIN(event_id) AS m FROM events WHERE t IS NULL OR t >= ?').get(horizon).m;
      const max = Number(db.prepare('SELECT COALESCE(MAX(event_id), 0) AS m FROM events').get().m);
      let f = firstNew == null ? max : Number(firstNew) - 1;
      // the resolver is an internal consumer that cannot "resync": never compact past its bookmark
      const rb = db.prepare("SELECT event_id FROM bookmarks WHERE consumer = 'resolver'").get();
      if (rb) f = Math.min(f, Number(rb.event_id));
      f = Math.max(f, store.eventsFloor());
      const pb = db.prepare('SELECT board, MAX(seq) AS s FROM events WHERE event_id <= ? AND seq IS NOT NULL GROUP BY board').all(f);
      return { floor: f, perBoard: pb };
    });
    const n = store.readTransaction((db) => Number(db.prepare('SELECT COUNT(*) AS n FROM events WHERE event_id <= ?').get(floor).n));
    rep.events_compacted = n;
    rep.events_floor = Math.max(floor, store.eventsFloor());
    rep.expired_consumers = store.readTransaction((db) => db.prepare('SELECT consumer FROM bookmarks WHERE event_id < ? ORDER BY consumer').all(rep.events_floor).map((r) => r.consumer));
    if (!dryRun && n > 0) {
      // the floor is published first, in the same transaction as the first chunk: a reader never sees a gap without the error
      store.withTransaction((db) => {
        const set = db.prepare('INSERT INTO store_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v');
        set.run('events_floor', JSON.stringify(rep.events_floor));
        set.run('events_floor_at', JSON.stringify(new Date(t0).toISOString()));
        for (const b of perBoard) {
          const cur = Number(JSON.parse(db.prepare('SELECT v FROM store_meta WHERE k = ?').get(`floor_seq:${b.board}`)?.v ?? '0'));
          set.run(`floor_seq:${b.board}`, JSON.stringify(Math.max(cur, Number(b.s))));
        }
      });
      for (;;) {
        const c = store.withTransaction((db) => Number(db.prepare('DELETE FROM events WHERE event_id IN (SELECT event_id FROM events WHERE event_id <= ? ORDER BY event_id LIMIT ?)').run(rep.events_floor, CHUNK).changes));
        if (!c) break;
      }
    }
  }
  // 3. give the pages back
  if (!dryRun && vacuum !== 'none' && store.file !== ':memory:') {
    const av = Number(store.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum);   // 0 none, 1 full, 2 incremental
    const mode = vacuum === 'auto' ? (av === 2 ? 'incremental' : 'full') : vacuum;
    store._wrap(() => {
      try { store.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* readers busy: harmless */ }
      if (mode === 'incremental' && av === 2) store.db.exec('PRAGMA incremental_vacuum');
      else store.db.exec('VACUUM');
      try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* readers still hold the WAL: it shrinks at the next checkpoint */ }
    });
    rep.vacuum = mode === 'incremental' && av !== 2 ? 'full' : mode;
  }
  rep.bytes_after = store.file === ':memory:' ? 0 : fileBytes(store.file);
  return rep;
}
