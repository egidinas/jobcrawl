// The lineage outbox (row 2B.4; docs/PACKS.md "Sinks", docs/ATLAS_PACK.md): committed stage outputs leave the store as NDJSON files for a
// downstream database (the atlas pack's atlasdb sink), with only the ADDED or CHANGED parts and their lineage. It reads what the stage
// runner COMMITTED (stage_outputs ok rows, vectors), never a stage's run(), so nothing that a crash or a purge undid is ever exported.
//
//   tables      outbox_emitted (sink, id, part, key, t): the last key exported per posting and part. part "_posting" (key = sha256 of the
//               posting's public fields and status) or a stage id (key = its cache key). outbox_deletes (sink, h, t): sha256 ids (hashId,
//               the tombstone hash) of purged postings that this sink had exported, waiting to be sent. Both are created on first use: the
//               store schema version (user_version 2) does not change.
//   a run       files <dir>/<sink>-<UTC time, ms>-<pid>-<n>.ndjson (never an existing name) of about fileRows rows each; each is written as
//               .part, fsynced, renamed, THEN its keys are committed (one BEGIN IMMEDIATE, under a lease "stages:outbox:<sink>", renewed
//               at each commit). A crash between a rename and its commit re-exports those rows on the next run: delivery is AT LEAST ONCE,
//               and every row carries a row_id (sha256 of sink, id, part, key) to dedupe on.
//   rows        { op: "posting", posting_id, key, posting: { url, title, company, location, first_seen, status, boards, content_hash } }
//               { op: "value", posting_id, stage, provenance: "<id>@<version>", cache_key, basis, generation, held_out: null, value: { v, conf?,
//                 evidence? }, t, vector?: { model, dim, dtype, b64 } }
//               { op: "delete", posting_id_sha256 }                      a purged posting: everything of it goes
//               (row 2B.3: a skip marked transient, a model stage's fallback, on unchanged inputs (input_hash) retracts nothing: the value sent
//                 before stays until a successful run replaces it)
//               { op: "delete", posting_id_sha256, stage, cache_key }     a RETRACTED value: the stage later skipped the posting (e.g. embed
//                 with no text left, its vector removed), so the value sent under cache_key is no longer current; the part is then marked
//                 "retracted:<skipped key>" and a later ok value is sent as new. (The runner keeps the old ok row beside the newer skipped
//                 one; the two coexist only after a skip, because a success removes every other key.)
//               each with schema, sink, row_id, source "jobcrawl", emitted_at. No excerpt or description text: the posting part carries the
//               public listing fields only (a stage value carries what that stage produced).
//   purge       the purge hook below moves the posting's exported state into outbox_deletes (hash only, no id or text stays). The next run
//               rewrites this sink's files still in <dir> without that posting's rows, then appends a delete row. Files a consumer already
//               moved elsewhere are the consumer's to purge, on the delete row.
import { openSync, writeSync, fsyncSync, closeSync, renameSync, readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { purgeHooks, hashId } from '../state/retention.mjs';
import { canonical, StageError } from './contract.mjs';

export const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox_emitted (sink TEXT NOT NULL, id TEXT NOT NULL, part TEXT NOT NULL, key TEXT NOT NULL, t TEXT NOT NULL, PRIMARY KEY (sink, id, part)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS outbox_emitted_id ON outbox_emitted (id);
CREATE TABLE IF NOT EXISTS outbox_deletes (sink TEXT NOT NULL, h TEXT NOT NULL, t TEXT NOT NULL, PRIMARY KEY (sink, h)) WITHOUT ROWID;
`;
export const OUTBOX_SCHEMA = 'jobcrawl-outbox/1';
const SINK_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const POSTING_FIELDS = ['url', 'title', 'company', 'location', 'first_seen', 'status', 'boards', 'content_hash'];
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const ph = (n) => Array.from({ length: n }, () => '?').join(',');
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const rowId = (sink, id, part, key) => sha(`${sink}\u0000${id}\u0000${part}\u0000${key}`).slice(0, 32);
/** generation of a value by its basis: declared and derived values 0, model values 1 (atlasdb caps model-on-model at 2 itself). */
export const generationOf = (basis) => (String(basis).startsWith('model:') ? 1 : 0);
export const postingKey = (view) => sha(canonical(Object.fromEntries(POSTING_FIELDS.map((f) => [f, view[f] ?? null]))));

/** The purge hook: exported postings of every sink become pending deletes (by hash), their exported state goes. */
export function purgeOutbox({ db, ids }) {
  if (!ids?.length || !hasTable(db, 'outbox_emitted')) return 0;
  const t = new Date().toISOString();
  let n = 0;
  const sinks = db.prepare('SELECT DISTINCT sink FROM outbox_emitted WHERE id = ?');
  const del = db.prepare('INSERT INTO outbox_deletes (sink, h, t) VALUES (?, ?, ?) ON CONFLICT (sink, h) DO NOTHING');
  const drop = db.prepare('DELETE FROM outbox_emitted WHERE id = ?');
  for (const id of ids) {
    for (const r of sinks.all(id)) del.run(r.sink, hashId(id), t);
    n += Number(drop.run(id).changes);
  }
  return n;
}
if (!purgeHooks.includes(purgeOutbox)) purgeHooks.push(purgeOutbox);

export function ensureOutboxTables(store) { store.withTransaction((db) => db.exec(OUTBOX_DDL)); }

/** Rewrites this sink's finished files in dir without the rows of the given posting hashes. Returns { files, rows } changed. */
export function scrubFiles(dir, sink, hashes) {
  const out = { files: 0, rows: 0 };
  if (!hashes.size || !existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.startsWith(`${sink}-`) && x.endsWith('.ndjson')).sort()) {
    const full = join(dir, f);
    const lines = readFileSync(full, 'utf8').split('\n');
    const keep = lines.filter((l) => {
      if (!l.trim()) return false;
      try { const r = JSON.parse(l); return !(r.posting_id != null && hashes.has(hashId(r.posting_id))); } catch { return true; }
    });
    const dropped = lines.filter((l) => l.trim()).length - keep.length;
    if (!dropped) continue;
    const tmp = `${full}.scrub-${process.pid}`;
    writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '');
    const fd = openSync(tmp, 'r+'); fsyncSync(fd); closeSync(fd);
    renameSync(tmp, full);
    out.files++; out.rows += dropped;
  }
  return out;
}

/**
 * One outbox run. opts: sink (name), dir (output folder), stages (stage ids to export; their committed ok values), vectors (true: a value of a
 * stage with stored vectors carries the vector bytes), schema (row schema name), batch (500 postings), fileRows (5000: a file is finished and
 * its keys committed after about this many rows, so memory stays bounded), maxRows (100000 rows per run; the rest waits for the next run),
 * now, log. Returns { sink, file (the last), files, rows: { posting, value, delete }, postings, scrubbed, more }.
 */
export async function runOutbox(store, opts = {}) {
  const { sink, dir, stages, vectors = true, schema = OUTBOX_SCHEMA, batch = 500, maxRows = 100000, fileRows = 5000, now = () => new Date(), log = () => {}, hooks = {} } = opts;
  if (!store || store.kind !== 'sqlite') throw new StageError('the outbox needs the SQLite store: use --store sqlite');
  if (!SINK_RE.test(String(sink ?? ''))) throw new StageError('outbox: sink name must match [a-z][a-z0-9_-]{0,39}');
  if (!dir) throw new StageError('outbox: an output folder is required (--dir)');
  if (!Array.isArray(stages) || !stages.length || stages.some((s) => !/^[a-z][a-z0-9_]{0,39}$/.test(s))) throw new StageError('outbox: stages must be a non-empty list of stage ids');
  const { ensureStageTables } = await import('./outputs.mjs');
  const { postingViews, acquireLease } = await import('./runner.mjs');
  const { ensureResolverTables } = await import('../resolve/resolver.mjs');
  ensureResolverTables(store);
  ensureStageTables(store);
  ensureOutboxTables(store);
  const out = resolve(dir);
  mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  const lease = acquireLease(store, `outbox:${sink}`, 30 * 60e3, () => now().getTime(), log);
  if (!lease) { log(`[outbox] skipped: another ${sink} run holds the lease`); return { sink, skipped: 'lease held by another run' }; }
  try {
    // stale .part files of this sink (a crashed run) are incomplete: remove them (they are only ever ours)
    for (const f of readdirSync(out)) if (f.startsWith(`${sink}-`) && f.endsWith('.part')) { try { unlinkSync(join(out, f)); log(`[outbox] removed an unfinished file of a crashed run: ${f}`); } catch { /* busy */ } }
    const pending = store.readTransaction((db) => db.prepare('SELECT h FROM outbox_deletes WHERE sink = ?').all(sink).map((r) => r.h));
    log(`[outbox] start: sink ${sink}, stages ${stages.join(',')}, vectors ${vectors ? 'on' : 'off'}, ${pending.length} pending delete(s), dir ${out}`);
    const scrubbed = scrubFiles(out, sink, new Set(pending));
    if (scrubbed.rows) log(`[outbox] scrubbed ${scrubbed.rows} row(s) of purged postings from ${scrubbed.files} file(s)`);

    const emittedAt = now().toISOString();
    const stamp = now().toISOString().replace(/[-:]/g, '').replace('.', '');
    const counts = { posting: 0, value: 0, delete: 0 };
    const files = [];
    let fd = null, name = null, part = null, inFile = 0, seq = 0, marks = [], toClear = pending;
    const open = () => {
      // names sort by time; never an existing name (two runs in one millisecond, or a clock step back, must not replace a file)
      do { name = `${sink}-${stamp}-${process.pid}-${seq++}.ndjson`; } while (existsSync(join(out, name)) || existsSync(join(out, `${name}.part`)));
      part = join(out, `${name}.part`);
      fd = openSync(part, 'w');
    };
    const write = (row) => {
      if (fd == null) open();
      writeSync(fd, JSON.stringify({ schema, sink, ...row, source: 'jobcrawl', emitted_at: emittedAt }) + '\n');
      counts[row.op]++; inFile++;
    };
    // finish the current file (fsync, rename), then commit what it holds: memory stays bounded by fileRows marks, whatever the store size
    const flush = () => {
      if (fd != null) {
        try { fsyncSync(fd); } finally { closeSync(fd); fd = null; }
        if (inFile) { renameSync(part, join(out, name)); files.push(join(out, name)); } else unlinkSync(part);
        hooks.afterRename?.();
      }
      if (!marks.length && !toClear.length) { inFile = 0; return; }
      lease.renew();
      // a posting purged meanwhile (its rows are in the file) becomes a pending delete again: the next run scrubs it and sends the delete
      store.withTransaction((db) => {
        lease.fence(db);
        const live = db.prepare('SELECT 1 FROM resolver_groups WHERE id = ?'), dead = db.prepare('SELECT 1 FROM purged WHERE h = ?');
        const up = db.prepare('INSERT INTO outbox_emitted (sink, id, part, key, t) VALUES (?, ?, ?, ?, ?) ON CONFLICT (sink, id, part) DO UPDATE SET key = excluded.key, t = excluded.t');
        const redo = db.prepare('INSERT INTO outbox_deletes (sink, h, t) VALUES (?, ?, ?) ON CONFLICT (sink, h) DO NOTHING');
        const clear = db.prepare('DELETE FROM outbox_deletes WHERE sink = ? AND h = ?');
        for (const h of toClear) clear.run(sink, h);
        const gone = new Set();
        for (const id of new Set(marks.map((m) => m[0]))) if (!live.get(id) || dead.get(hashId(id))) gone.add(id);
        for (const [id, pt, k] of marks) if (!gone.has(id)) up.run(sink, id, pt, k, emittedAt);
        for (const id of gone) redo.run(sink, hashId(id), emittedAt);
        if (gone.size) log(`[outbox] ${gone.size} posting(s) purged during the run: their rows are scrubbed and a delete sent by the next run`);
      });
      marks = []; toClear = []; inFile = 0;
    };
    let lastId = '', postings = 0, more = false;
    try {
      for (const h of pending) write({ op: 'delete', row_id: rowId(sink, h, '_delete', h), posting_id_sha256: h });
      for (;;) {
        if (counts.posting + counts.value >= maxRows) { more = true; break; }
        const ids = store.readTransaction((db) => db.prepare(`SELECT DISTINCT id FROM stage_outputs WHERE status = 'ok' AND stage IN (${ph(stages.length)}) AND id > ? ORDER BY id LIMIT ?`).all(...stages, lastId, batch).map((r) => r.id));
        if (!ids.length) break;
        lastId = ids.at(-1);
        const { views, vals, sent, vecs, skips } = store.readTransaction((db) => {
          const views = postingViews(db, ids);
          const hasInput = db.prepare('PRAGMA table_info(stage_outputs)').all().some((c) => c.name === 'input_hash');
          const ih = hasInput ? 'input_hash' : 'NULL AS input_hash';
          const skips = new Map(db.prepare(`SELECT id, stage, cache_key, value, ${ih} FROM stage_outputs WHERE status = 'skipped' AND stage IN (${ph(stages.length)}) AND id IN (${ph(ids.length)})`).all(...stages, ...ids).map((r) => [`${r.id}\u0000${r.stage}`, r]));
          const vals = db.prepare(`SELECT id, stage, cache_key, value, provenance, basis, t, ${ih} FROM stage_outputs WHERE status = 'ok' AND stage IN (${ph(stages.length)}) AND id IN (${ph(ids.length)})`).all(...stages, ...ids);
          const sent = new Map(db.prepare(`SELECT id, part, key FROM outbox_emitted WHERE sink = ? AND id IN (${ph(ids.length)})`).all(sink, ...ids).map((r) => [`${r.id}\u0000${r.part}`, r.key]));
          const vecs = new Map();
          if (vectors && hasTable(db, 'vectors')) for (const r of db.prepare(`SELECT id, stage, cache_key, model, dim, dtype, blob FROM vectors WHERE stage IN (${ph(stages.length)}) AND id IN (${ph(ids.length)})`).all(...stages, ...ids)) vecs.set(`${r.id}\u0000${r.stage}\u0000${r.cache_key}`, r);
          return { views, vals, sent, vecs, skips };
        });
        const byId = new Map();
        for (const v of vals) { if (!byId.has(v.id)) byId.set(v.id, []); byId.get(v.id).push(v); }
        for (const id of ids) {
          const view = views.get(id);
          if (!view) continue;                           // gone from the resolver: nothing to say about it (a purge sends its own delete)
          let any = false;
          const pk = postingKey(view);
          if (sent.get(`${id}\u0000_posting`) !== pk) {
            write({ op: 'posting', row_id: rowId(sink, id, '_posting', pk), posting_id: id, key: pk, posting: Object.fromEntries(POSTING_FIELDS.map((f) => [f, view[f] ?? null])) });
            marks.push([id, '_posting', pk]); any = true;
          }
          for (const v of byId.get(id) ?? []) {
            const skr = skips.get(`${id}\u0000${v.stage}`);
            const sk = skr?.cache_key;
            // a TRANSIENT skip (a model stage fell back: endpoint down, budget; row 2B.3) on the SAME inputs (a version bump, say) keeps the
            // value sent before until a successful run replaces it; a skip on changed inputs (the old value no longer describes the text)
            // or any non-transient skip retracts it. Rows without an input hash count as changed.
            const keep = skr && sk !== v.cache_key && (() => { try { return JSON.parse(skr.value ?? 'null')?.transient === true; } catch { return false; } })()
              && skr.input_hash != null && skr.input_hash === v.input_hash;
            if (keep) continue;
            if (sk && sk !== v.cache_key) {               // skipped after this ok value: retract what was sent, send nothing else
              const was = sent.get(`${id}\u0000${v.stage}`), marker = `retracted:${sk}`;
              if (was !== undefined && was !== marker) {
                write({ op: 'delete', row_id: rowId(sink, id, v.stage, marker), posting_id_sha256: hashId(id), stage: v.stage, cache_key: was });
                marks.push([id, v.stage, marker]); any = true;
              }
              continue;
            }
            if (sent.get(`${id}\u0000${v.stage}`) === v.cache_key) continue;
            const vec = vecs.get(`${id}\u0000${v.stage}\u0000${v.cache_key}`);
            write({ op: 'value', row_id: rowId(sink, id, v.stage, v.cache_key), posting_id: id, stage: v.stage, provenance: v.provenance, cache_key: v.cache_key,
              basis: v.basis, generation: generationOf(v.basis), held_out: null, value: v.value ? JSON.parse(v.value) : null, t: v.t,
              ...(vec ? { vector: { model: vec.model, dim: Number(vec.dim), dtype: vec.dtype, b64: Buffer.from(vec.blob).toString('base64') } } : {}) });
            marks.push([id, v.stage, v.cache_key]); any = true;
          }
          if (any) postings++;
        }
        log(`[outbox] batch: to id ${lastId}; ${postings} posting(s) with changes, rows ${counts.posting} posting / ${counts.value} value / ${counts.delete} delete, ${files.length} file(s), ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        if (inFile >= fileRows) flush();
      }
      flush();
    } finally {
      if (fd != null) { try { closeSync(fd); } catch { /* already */ } }
    }
    const nrows = counts.posting + counts.value + counts.delete;
    const res = { sink, file: files.at(-1) ?? null, files, rows: counts, postings, scrubbed, more };
    log(`[outbox] result: ${files.length ? `${nrows} row(s) in ${files.length} file(s), last ${name}` : 'nothing new'} (posting ${counts.posting}, value ${counts.value}, delete ${counts.delete}); ${postings} posting(s)${more ? '; more waiting (maxRows)' : ''}; ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return res;
  } finally { lease.release(); }
}

/** Exported counts per part and the pending deletes of a sink. */
export function outboxStatus(store, sink) {
  return store.readTransaction((db) => {
    if (!hasTable(db, 'outbox_emitted')) return { sink, parts: [], pending_deletes: 0 };
    return { sink, parts: db.prepare('SELECT part, COUNT(*) AS n, MAX(t) AS last FROM outbox_emitted WHERE sink = ? GROUP BY part ORDER BY part').all(sink).map((r) => ({ part: r.part, n: Number(r.n), last: r.last })),
      pending_deletes: Number(db.prepare('SELECT COUNT(*) AS n FROM outbox_deletes WHERE sink = ?').get(sink).n) };
  });
}
