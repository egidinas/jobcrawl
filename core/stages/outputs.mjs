// Stage output tables of the SQLite store (row 2B.1; docs/STAGES.md). Created on first use by the stage runner, like the resolver's tables:
// no store schema (user_version) change.
//
//   stage_outputs  (id, stage, cache_key) -> status ok|skipped|error|timeout, the value JSON { v, conf?, evidence? }, provenance,
//                  text_output (1: the value carries posting text, dropped by closed_days retention), input_hash (sha256 of the declared inputs),
//                  "<stage>@<version>", basis, time, attempts, error text. An ok/skipped row is the cache hit for its key; when a new key
//                  succeeds, the older rows of that (id, stage) are removed, so a posting holds one current value per stage (plus failed
//                  attempts at newer keys until they succeed).
//   stage_meta     k/v: the runner's cursor per consumer ("cursor:<consumer>", a resolved/v1 seq), the corpus version, last run summaries.
//
// Purge: this module registers a purgeHook (retention.mjs) that deletes the stage outputs of purged ids inside the purge transaction. It is
// imported by sqlite-store.mjs for that side effect, so every purge (CLI or library) removes stage outputs, whether or not stages ran.
import { purgeHooks, closedTextHooks } from '../state/retention.mjs';
import { VECTOR_DDL } from './vectors.mjs';   // also registers the vectors purge hook (vectors are not text: no closedTextHooks entry)
import './outbox.mjs';                          // registers the outbox purge hook (row 2B.4: a takedown reaches the sink's files and sends a delete)
import '../ai/ledger.mjs';                      // registers the LLM ledger's purge and closed-days hooks (row 2B.3: recorded responses can quote posting text)

export const STAGE_DDL = `
CREATE TABLE IF NOT EXISTS stage_outputs (id TEXT NOT NULL, stage TEXT NOT NULL, cache_key TEXT NOT NULL, status TEXT NOT NULL, value TEXT,
  provenance TEXT NOT NULL, basis TEXT NOT NULL, t TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1, error TEXT, text_output INTEGER NOT NULL DEFAULT 1, input_hash TEXT,
  PRIMARY KEY (id, stage, cache_key)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS stage_outputs_stage ON stage_outputs (stage, status);
CREATE TABLE IF NOT EXISTS stage_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
`;

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

const hasTextCol = (db) => db.prepare('PRAGMA table_info(stage_outputs)').all().some((c) => c.name === 'text_output');
export function ensureStageTables(store) {
  store.withTransaction((db) => {
    db.exec(STAGE_DDL);
    db.exec(VECTOR_DDL);
    // a table made by the first 2B.1 commit has no text_output column: add it (existing rows count as text, the cautious side)
    if (!hasTextCol(db)) db.exec('ALTER TABLE stage_outputs ADD COLUMN text_output INTEGER NOT NULL DEFAULT 1');
    // input_hash (row 2B.3): sha256 of the stage's declared inputs for that row (contract.mjs contentHash), so the outbox can tell a
    // changed text from a version bump; rows written before it are NULL (treated as "changed")
    if (!db.prepare('PRAGMA table_info(stage_outputs)').all().some((c) => c.name === 'input_hash')) db.exec('ALTER TABLE stage_outputs ADD COLUMN input_hash TEXT');
  });
}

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

/** closed_days retention (retention.mjs compact): text-bearing stage outputs (text_output = 1) of postings open nowhere are dropped with the
 *  posting text; other outputs (flags, codes, keys) stay. A posting that reopens is re-staged by the next reconcile (its rows are missing). */
export const closedStageText = {
  candidates(db) {
    if (!hasTable(db, 'stage_outputs') || !hasTextCol(db)) return [];
    return db.prepare("SELECT DISTINCT s.id AS id FROM stage_outputs s WHERE s.text_output = 1 AND NOT EXISTS (SELECT 1 FROM postings p WHERE p.id = s.id AND p.status = 'open')").all().map((r) => r.id);
  },
  drop({ db, ids }) {
    if (!ids?.length || !hasTable(db, 'stage_outputs') || !hasTextCol(db)) return 0;
    let n = 0;
    for (let i = 0; i < ids.length; i += 500) { const g = ids.slice(i, i + 500); n += Number(db.prepare(`DELETE FROM stage_outputs WHERE text_output = 1 AND id IN (${g.map(() => '?').join(',')})`).run(...g).changes); }
    return n;
  },
};
if (!closedTextHooks.includes(closedStageText)) closedTextHooks.push(closedStageText);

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
