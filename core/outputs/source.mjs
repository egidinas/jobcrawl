// Outputs (row 2A.2): reads either stream into normalised records. `from` is 'delta' (per-board delta/v1 events and the posting/v1 snapshot)
// or 'resolved' (the resolver's resolved/v1 stream).
import { fromPosting, fromResolved } from './fields.mjs';
import { resolvedRecords, resolvedSnapshot } from '../resolve/resolver.mjs';

/** The normalised record of a removal event: the id, the board and the op; every content field empty. */
const purgedRecord = (e) => ({ id: e.id, title: '', company: '', location: '', url: '', date_posted: '', first_seen: '', last_seen: '', status: 'purged', boards: e.board ? [e.board] : [], description: '', excerpt: '', op: 'purged', cursor: e.event_id });
export const SOURCES = ['delta', 'resolved'];
const FEED_OPS = new Set(['added', 'changed', 'reappeared']);

/** Full snapshot: { header, records }. Delta: the store's posting/v1 snapshot. Resolved: the latest record of each id, sorted by id. */
export function readSnapshot(store, { from = 'delta', status = 'open' } = {}) {
  if (from === 'delta') {
    const [head, ...rows] = store.snapshot({ status: status === 'all' ? null : status });
    return { header: { watermark: { event_id: head.event_id, boards: head.watermarks } }, records: rows.map((p) => fromPosting(p)) };
  }
  const { seq, records } = resolvedSnapshot(store);
  const recs = records.filter((r) => status === 'all' || r.status === status).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { header: { watermark: { seq } }, records: recs.map((r) => fromResolved(r)) };
}

/** Records after a cursor: { records, last, read }. `last` is the cursor to commit (event_id for delta, resolver seq for resolved).
 *  The latest record of each id wins; records come in cursor order. With `additions` only added/changed/reappeared (delta) or open (resolved) rows stay. */
export function readAfter(store, { from = 'delta', after = 0, limit = 1000, additions = true } = {}) {
  let raw, last, recs;
  if (from === 'delta') {
    raw = store.events({ after, limit });
    last = raw.length ? raw.at(-1).event_id : after;
    // Latest event per (board, id) first, so a departure on one board cannot hide a listing that is still open on another (the id is
    // shared by every board that lists the same URL). With `additions`, an open refresh keeps a pending addition of the same listing;
    // a later departure still replaces it.
    const latest = new Map();
    for (const e of raw) {
      if (!e.id) continue;
      const k = `${e.board ?? ''}\u0000${e.id}`, prev = latest.get(k);
      if (additions && e.op === 'refreshed' && prev && FEED_OPS.has(prev.op)) continue;
      latest.set(k, e);
    }
    // A purge always passes: consumers must learn of a removal, even though it carries no content.
    recs = [...latest.values()].filter((e) => e.op === 'purged' ? e.id : e.posting && (!additions || FEED_OPS.has(e.op)))
      .map((e) => e.op === 'purged' ? purgedRecord(e) : fromPosting(e.posting, { op: e.op, cursor: e.event_id }));
  } else {
    raw = resolvedRecords(store, { after, limit });
    last = raw.length ? raw.at(-1).seq : after;
    const latest = new Map();
    for (const r of raw) if (r.id) latest.set(r.id, r);
    recs = [...latest.values()].filter((r) => r.title && (!additions || r.status === 'open')).map((r) => fromResolved(r, { op: r.op, cursor: r.seq }));
  }
  const byId = new Map();
  for (const r of recs) {
    const prev = byId.get(r.id);
    if (!prev || r.cursor > prev.cursor) byId.set(r.id, r);
  }
  return { records: [...byId.values()].sort((a, b) => a.cursor - b.cursor), last, read: raw.length };
}

/** Bookmarks. The delta stream uses the store's consumer bookmarks (event_id). The resolved stream has its own cursor (the resolver seq),
 *  kept in the same table under "<consumer>@resolved" through a plain upsert, since bookmarkSet only accepts event_ids. */
export function bookmarkGet(store, consumer, from) {
  if (from === 'delta') return store.bookmarkGet(consumer);
  return store.readTransaction((db) => Number(db.prepare('SELECT event_id FROM bookmarks WHERE consumer = ?').get(`${consumer}@resolved`)?.event_id ?? 0));
}
export function bookmarkSet(store, consumer, from, cursor, now = () => new Date()) {
  if (from === 'delta') return store.bookmarkSet(consumer, cursor);
  store.withTransaction((db) => db.prepare('INSERT INTO bookmarks (consumer, event_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (consumer) DO UPDATE SET event_id = excluded.event_id, updated_at = excluded.updated_at')
    .run(`${consumer}@resolved`, cursor, now().toISOString()));
  return cursor;
}
