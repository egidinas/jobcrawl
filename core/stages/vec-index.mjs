// Optional sqlite-vec acceleration of `similar` / MCP `similar_postings` (roadmap R4; docs/EMBED.md "Acceleration").
//
// The index is a REBUILDABLE CACHE in its own file beside the store (<data>/vec-index.sqlite); store.sqlite itself never loads an extension and
// never changes, so a store opens everywhere whether or not sqlite-vec exists. Nothing here is required:
//   * extension not found, index missing, stale (row count or newest vector time differs from the store), a Matryoshka `dims` query, or any
//     error: the caller falls back to the JS scan (core/stages/similar.mjs) and the answer is the same, only slower.
//   * the query asks the index for a few more candidates than k, drops the query posting and (when asked) postings whose resolver status does
//     not match, then RESCORES them exactly from the stored vectors with the same JS cosine as the scan, so the returned scores and order are
//     the scan's (ties by id). The index only chooses which rows are looked at.
//   * building is explicit (`jobcrawl vec-index`, or buildVecIndex); the read paths (CLI similar, MCP) never write the sidecar.
//   * a takedown (purge) deletes the sidecar (core/state/retention.mjs).
//
// Finding the extension: env JOBCRAWL_SQLITE_VEC (path of vec0.so / .dylib / .dll, with or without the suffix), the optional npm package
// `sqlite-vec` (optionalDependencies), then common locations.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { decodeVector, dot, normalise, VECTOR_DDL } from './vectors.mjs';
import { postingViews } from './runner.mjs';
import { StageError } from './contract.mjs';
import { loadSqlite } from '../state/sqlite-load.mjs';

export const VEC_FILE = 'vec-index.sqlite';
const PAGE = 500;
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const ph = (n) => Array.from({ length: n }, () => '?').join(',');
const SUFFIX = process.platform === 'win32' ? '.dll' : process.platform === 'darwin' ? '.dylib' : '.so';

let probe;
/** { available, path?, source?, reason? }: where is a loadable sqlite-vec? Cached; never throws. */
export async function findSqliteVec({ fresh = false } = {}) {
  if (probe && !fresh) return probe;
  const cands = [];
  if (process.env.JOBCRAWL_SQLITE_VEC) cands.push(['env', process.env.JOBCRAWL_SQLITE_VEC]);
  try { const mod = await import(/* @vite-ignore */ 'sqlite-vec'); const p = mod.getLoadablePath?.(); if (p) cands.push(['npm', p]); } catch { /* optional */ }
  for (const d of ['/usr/local/lib', '/usr/lib', '/usr/lib/sqlite-vec', '/opt/homebrew/lib', join(homedir(), '.local', 'lib'), join(homedir(), 'lib')]) cands.push(['common', join(d, `vec0${SUFFIX}`)]);
  let reason = 'sqlite-vec is not installed';
  const { DatabaseSync } = await loadSqlite();
  for (const [source, p] of cands) {
    if (!p || !(existsSync(p) || existsSync(p + SUFFIX))) { if (source === 'env') reason = `JOBCRAWL_SQLITE_VEC=${p} does not exist`; continue; }
    const db = new DatabaseSync(':memory:', { allowExtension: true });
    try { db.loadExtension(p); db.prepare('SELECT vec_version() AS v').get(); return (probe = { available: true, path: p, source }); }
    catch (e) { reason = String(e?.message ?? e).slice(0, 200); }
    finally { try { db.close(); } catch { /* scratch */ } }
  }
  return (probe = { available: false, reason });
}

async function openSidecar(root, { create = false, vec }) {
  const file = join(root, VEC_FILE);
  if (!create && !existsSync(file)) return null;
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(file, { allowExtension: true, ...(create ? {} : { readOnly: true }) });
  db.loadExtension(vec.path);
  db.exec('PRAGMA busy_timeout=5000');
  if (create) {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    db.exec('CREATE TABLE IF NOT EXISTS vec_meta (n INTEGER PRIMARY KEY, stage TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL, count INTEGER NOT NULL, max_t TEXT, built_at TEXT NOT NULL, UNIQUE (stage, model, dim))');
  }
  return db;
}

const ixName = (n) => `vi${Number(n)}`;
const stats = (db, stage, model, dim) => db.prepare('SELECT COUNT(*) AS n, MAX(t) AS max_t FROM vectors WHERE stage = ? AND model = ? AND dim = ?').get(stage, model, dim);

/**
 * Builds or maintains the index of every (stage, model, dim) group in the store's vectors (one vec0 table each; one row per posting).
 * Incremental: a posting whose cache key is unchanged is kept, a changed or new one is written, one that is gone from `vectors` (purged,
 * model change) is deleted. opts: { stage?, rebuild?, log? }. Returns { path, indexes: [{ stage, model, dim, count, added, updated, removed }] }.
 */
export async function buildVecIndex(store, { stage = null, rebuild = false, log = () => {} } = {}) {
  const vec = await findSqliteVec();
  if (!vec.available) throw new StageError(`sqlite-vec is not available (${vec.reason}); install the optional package (npm i sqlite-vec) or set JOBCRAWL_SQLITE_VEC`);
  if (store.kind !== 'sqlite') throw new StageError('the vec index needs the SQLite store');
  const groups = store.readTransaction((db) => (hasTable(db, 'vectors')
    ? db.prepare(`SELECT stage, model, dim, COUNT(*) AS n FROM vectors ${stage ? 'WHERE stage = ?' : ''} GROUP BY stage, model, dim ORDER BY stage, model, dim`).all(...(stage ? [stage] : []))
    : []));
  if (!groups.length) throw new StageError('no vectors in this store (run an embed stage: jobcrawl stages run)');
  store.withTransaction((db) => db.exec(VECTOR_DDL));        // adds the narrow vectors_sm index to a store made before it (idempotent)
  if (rebuild) { const { rmSync } = await import('node:fs'); for (const s of ['', '-wal', '-shm', '-journal']) rmSync(join(store.root, VEC_FILE + s), { force: true }); }
  const sc = await openSidecar(store.root, { create: true, vec });
  const indexes = [];
  try {
    for (const g of groups) {
      const dim = Number(g.dim);
      sc.exec('BEGIN IMMEDIATE');
      try {
        let m = sc.prepare('SELECT n FROM vec_meta WHERE stage = ? AND model = ? AND dim = ?').get(g.stage, g.model, dim);
        if (!m) {
          const n = Number(sc.prepare('INSERT INTO vec_meta (stage, model, dim, count, max_t, built_at) VALUES (?, ?, ?, 0, NULL, ?)').run(g.stage, g.model, dim, new Date().toISOString()).lastInsertRowid);
          sc.exec(`CREATE VIRTUAL TABLE ${ixName(n)} USING vec0(embedding float[${dim}] distance_metric=cosine)`);
          sc.exec(`CREATE TABLE ${ixName(n)}_map (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, cache_key TEXT NOT NULL)`);
          m = { n };
        }
        const T = ixName(m.n), M = `${T}_map`;
        sc.exec('DROP TABLE IF EXISTS temp.seen; CREATE TEMP TABLE seen (id TEXT PRIMARY KEY) WITHOUT ROWID');
        const have = sc.prepare(`SELECT rowid, cache_key FROM ${M} WHERE id = ?`);
        const insMap = sc.prepare(`INSERT INTO ${M} (id, cache_key) VALUES (?, ?)`);
        const updMap = sc.prepare(`UPDATE ${M} SET cache_key = ? WHERE rowid = ?`);
        const insVec = sc.prepare(`INSERT INTO ${T} (rowid, embedding) VALUES (?, ?)`);
        const delVec = sc.prepare(`DELETE FROM ${T} WHERE rowid = ?`);
        const seen = sc.prepare('INSERT OR IGNORE INTO temp.seen (id) VALUES (?)');
        let added = 0, updated = 0, last = '';
        const sel = (db) => db.prepare('SELECT id, cache_key, dtype, blob FROM vectors WHERE stage = ? AND id > ? AND model = ? AND dim = ? ORDER BY id LIMIT ' + PAGE);
        for (;;) {
          const rows = store.readTransaction((db) => sel(db).all(g.stage, last, g.model, dim));   // one short read transaction per page: the store is never held
          if (!rows.length) break;
          for (const r of rows) {
            last = r.id;
            seen.run(r.id);
            const cur = have.get(r.id);
            if (cur && cur.cache_key === r.cache_key) continue;
            const v = normalise(Float32Array.from(decodeVector(r.blob, r.dtype, dim)));
            const blob = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
            if (cur) { delVec.run(BigInt(cur.rowid)); insVec.run(BigInt(cur.rowid), blob); updMap.run(r.cache_key, cur.rowid); updated++; }
            else { const rid = BigInt(insMap.run(r.id, r.cache_key).lastInsertRowid); insVec.run(rid, blob); added++; }
          }
          if (rows.length < PAGE) break;
        }
        let removed = 0;
        for (const gone of sc.prepare(`SELECT rowid FROM ${M} WHERE id NOT IN (SELECT id FROM temp.seen)`).all()) { delVec.run(BigInt(gone.rowid)); sc.prepare(`DELETE FROM ${M} WHERE rowid = ?`).run(gone.rowid); removed++; }
        // the staleness stamp is read from the store AFTER the copy: a writer that slipped in between is caught by the next check
        const st = store.readTransaction((db) => stats(db, g.stage, g.model, dim));
        sc.prepare('UPDATE vec_meta SET count = ?, max_t = ?, built_at = ? WHERE n = ?').run(Number(st.n), st.max_t ?? null, new Date().toISOString(), m.n);
        sc.exec('DROP TABLE IF EXISTS temp.seen; COMMIT');
        indexes.push({ stage: g.stage, model: g.model, dim, count: Number(st.n), added, updated, removed });
        log(`vec-index ${g.stage} ${g.model} dim ${dim}: ${Number(st.n)} vectors (+${added} ~${updated} -${removed})`);
      } catch (e) { try { sc.exec('ROLLBACK'); } catch { /* none open */ } throw e; }
    }
  } finally { sc.close(); }
  return { path: join(store.root, VEC_FILE), extension: vec, indexes };
}

/** What the sidecar holds against the store: [{ stage, model, dim, count, store_count, fresh }]; null when there is none or no extension. */
export async function vecIndexStatus(store) {
  const vec = await findSqliteVec();
  if (!vec.available) return { extension: vec, indexes: null };
  const sc = await openSidecar(store.root, { vec });
  if (!sc) return { extension: vec, indexes: null };
  try {
    const metas = sc.prepare('SELECT n, stage, model, dim, count, max_t, built_at FROM vec_meta ORDER BY stage, model, dim').all();
    const indexes = store.readTransaction((db) => metas.map((m) => { const st = stats(db, m.stage, m.model, Number(m.dim)); return { stage: m.stage, model: m.model, dim: Number(m.dim), count: Number(m.count), store_count: Number(st.n), built_at: m.built_at, fresh: Number(st.n) === Number(m.count) && (st.max_t ?? null) === (m.max_t ?? null) }; }));
    return { extension: vec, indexes };
  } finally { sc.close(); }
}

/**
 * Like similarPostings (core/stages/similar.mjs) but asks the sqlite-vec index for the candidates when a fresh one exists. Always answers
 * (falls back to the JS scan); the extra `accel` field says which path ran: { used: 'sqlite-vec' } or { used: 'js', reason }.
 * opts: the same as similarPostings plus accel ('auto' default | 'off').
 */
export async function similarAuto(store, id, opts = {}) {
  const { similarPostings } = await import('./similar.mjs');
  const js = (reason) => ({ ...similarPostings(store, id, opts), accel: { used: 'js', reason } });
  if (opts.accel === 'off') return js('off');
  if (store.kind !== 'sqlite' || !store.root) return js('no sqlite store');
  if (opts.dims != null) return js('Matryoshka dims query');
  let vec, sc;
  try {
    vec = await findSqliteVec();
    if (!vec.available) return js(vec.reason);
    sc = await openSidecar(store.root, { vec });
    if (!sc) return js('no index (run: jobcrawl vec-index)');
    const res = fromIndex(store, sc, id, opts);
    return res.accel ? res : js(res.why);
  } catch (e) {
    if (e instanceof StageError) throw e;
    if (e?.cause instanceof StageError) throw e.cause;
    return js(`index unusable: ${String(e?.message ?? e).slice(0, 120)}`);
  } finally { try { sc?.close(); } catch { /* read-only */ } }
}

function fromIndex(store, sc, id, opts) {
  const k = Math.max(1, Math.min(200, Number.isInteger(opts.k) ? opts.k : 10));
  const statuses = opts.status === 'all' ? null : String(opts.status ?? 'open').split(',').map((s) => s.trim()).filter(Boolean);
  const ids = String(id);
  return store.readTransaction((db) => {
    if (!hasTable(db, 'vectors')) throw new StageError('no vectors in this store (run an embed stage: jobcrawl stages run)');
    let stage = opts.stage ?? null;
    if (!stage) {
      const st = db.prepare('SELECT DISTINCT stage FROM vectors').all().map((r) => r.stage);
      if (!st.length) throw new StageError('no vectors in this store (run an embed stage: jobcrawl stages run)');
      if (st.length > 1) throw new StageError(`several stages hold vectors (${st.join(', ')}): name one with --stage`);
      stage = st[0];
    }
    const q = db.prepare('SELECT model, dim, dtype, blob FROM vectors WHERE id = ? AND stage = ?').get(ids, stage);
    if (!q) throw new StageError(`posting ${id} has no vector for stage "${stage}"`);
    const dim = Number(q.dim);
    const meta = sc.prepare('SELECT n, count, max_t FROM vec_meta WHERE stage = ? AND model = ? AND dim = ?').get(stage, q.model, dim);
    if (!meta) return { why: 'no index for this stage and model' };
    const st = stats(db, stage, q.model, dim);
    if (Number(st.n) !== Number(meta.count) || (st.max_t ?? null) !== (meta.max_t ?? null)) return { why: 'index is stale (run: jobcrawl vec-index)' };
    const T = ixName(meta.n), M = `${T}_map`;
    const qv = normalise(Float32Array.from(decodeVector(q.blob, q.dtype, dim)));
    const qBlob = Buffer.from(qv.buffer, qv.byteOffset, qv.byteLength);
    const total = Number(meta.count);
    const knn = sc.prepare(`SELECT rowid FROM ${T} WHERE embedding MATCH ? AND k = ?`);
    const idOf = sc.prepare(`SELECT id FROM ${M} WHERE rowid = ?`);
    const join = statuses ? db.prepare(`SELECT 1 FROM resolver_groups WHERE id = ? AND status IN (${ph(statuses.length)})`) : null;
    const get = db.prepare('SELECT dtype, blob FROM vectors WHERE id = ? AND stage = ? AND model = ? AND dim = ?');
    // ask for k + slack candidates, widen while the status filter leaves fewer than k (an exact search at worst)
    let want = k + Math.max(k, 40), kept = [];
    for (;;) {
      const m = Math.min(want + 1, total);                   // +1: the query posting itself is among its own neighbours
      kept = [];
      for (const hit of knn.all(qBlob, BigInt(m))) {
        const r = idOf.get(hit.rowid);
        if (!r) continue;
        if (r.id === ids) continue;
        if (join && !join.get(r.id, ...statuses)) continue;
        const row = get.get(r.id, stage, q.model, dim);
        if (!row) continue;                                  // gone from the store since the stamp: never served
        const v = decodeVector(row.blob, row.dtype, dim);
        let n = 0;
        for (let i = 0; i < v.length; i++) n += v[i] * v[i];
        if (n > 0) kept.push({ id: r.id, score: dot(qv, v) / Math.sqrt(n) });
      }
      if (kept.length >= k || m >= total) break;
      want *= 4;
    }
    kept.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    let results = kept.slice(0, k).map((b) => ({ id: b.id, score: Math.round(b.score * 1e6) / 1e6 }));
    if (opts.fields !== false && results.length) {
      const views = postingViews(db, results.map((r) => r.id));
      results = results.map((r) => { const v = views.get(r.id); return { ...r, title: v?.title ?? null, url: v?.url ?? null, company: v?.company ?? null, location: v?.location ?? null }; });
    }
    const all = Number(sc.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM vec_meta WHERE stage = ?').get(stage).n);   // other models of the stage, from the index's own stamps (no scan)
    return { id: ids, stage, model: q.model, dim, dims: dim, compared: total - 1, skipped_other_model: all - total, results, accel: { used: 'sqlite-vec', candidates: kept.length } };
  });
}
