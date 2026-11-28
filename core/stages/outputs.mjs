// Stage output tables of the SQLite store (row 2B.1; docs/STAGES.md). Created on first use by the stage runner, like the resolver's tables:
// no store schema (user_version) change.
//
//   stage_outputs  (id, stage, cache_key) -> status ok|skipped|error|timeout, the value JSON { v, conf?, evidence? }, provenance
//                  "<stage>@<version>", basis, time, attempts, error text. An ok/skipped row is the cache hit for its key; when a new key
//                  succeeds, the older rows of that (id, stage) are removed, so a posting holds one current value per stage (plus failed
//                  attempts at newer keys until they succeed).
//   stage_meta     k/v: the runner's cursor per consumer ("cursor:<consumer>", a resolved/v1 seq), the corpus version, last run summaries.
//
// Purge: this module registers a purgeHook (retention.mjs) that deletes the stage outputs of purged ids inside the purge transaction. It is
// imported by sqlite-store.mjs for that side effect, so every purge (CLI or library) removes stage outputs, whether or not stages ran.
import { purgeHooks } from '../state/retention.mjs';

export const STAGE_DDL = `
CREATE TABLE IF NOT EXISTS stage_outputs (id TEXT NOT NULL, stage TEXT NOT NULL, cache_key TEXT NOT NULL, status TEXT NOT NULL, value TEXT,
  provenance TEXT NOT NULL, basis TEXT NOT NULL, t TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1, error TEXT, PRIMARY KEY (id, stage, cache_key)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS stage_outputs_stage ON stage_outputs (stage, status);
CREATE TABLE IF NOT EXISTS stage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`;

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

export function ensureStageTables(store) { store.withTransaction((db) => db.exec(STAGE_DDL)); }

/** The purge hook: removes every stage output of the purged ids (idempotent; a store without stage tables is left alone). */
export function purgeStageOutputs({ db, ids }) {
  if (!ids?.length || !hasTable(db, 'stage_outputs')) return 0;
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const g = ids.slice(i, i + 500);
    n += Number(db.prepare(`DELETE FROM stage_outputs WHERE id IN (${g.map(() => '?').join(',')})`).run(...g).changes);
  }
  return n;
}
if (!purgeHooks.includes(purgeStageOutputs)) purgeHooks.push(purgeStageOutputs);

export function metaGet(db, k, d = null) { if (!hasTable(db, 'stage_meta')) return d; const r = db.prepare('SELECT v FROM stage_meta WHERE k = ?').get(k); return r ? JSON.parse(r.v) : d; }
export function metaSet(db, k, v) { db.prepare('INSERT INTO stage_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v)); }

/** The current stage values of a posting: { stage: { v, conf?, evidence?, basis, stage: "<id>@<version>", key, t, status } } (ok/skipped rows). */
export function stageValues(store, id) {
  return store.readTransaction((db) => {
    if (!hasTable(db, 'stage_outputs')) return {};
    const o = {};
    for (const r of db.prepare("SELECT stage, cache_key, status, value, provenance, basis, t FROM stage_outputs WHERE id = ? AND status IN ('ok', 'skipped') ORDER BY t").all(String(id))) {
      o[r.stage] = { ...(r.value ? JSON.parse(r.value) : {}), basis: r.basis, stage: r.provenance, key: r.cache_key, t: r.t, status: r.status };
    }
    return o;
  });
}

/** Counts per stage, provenance and status, plus the cursors and corpus version: the body of `jobcrawl stages status`. */
export function stageCounts(store) {
  return store.readTransaction((db) => {
    if (!hasTable(db, 'stage_outputs')) return { rows: [], meta: {} };
    const rows = db.prepare('SELECT stage, provenance, status, COUNT(*) AS n FROM stage_outputs GROUP BY stage, provenance, status ORDER BY stage, provenance, status').all()
      .map((r) => ({ stage: r.stage, provenance: r.provenance, status: r.status, n: Number(r.n) }));
    const meta = Object.fromEntries(db.prepare('SELECT k, v FROM stage_meta').all().map((r) => [r.k, JSON.parse(r.v)]));
    return { rows, meta };
  });
}
