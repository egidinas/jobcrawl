// Nearest neighbours over the stored vectors (row 2B.2; docs/EMBED.md): brute-force cosine in JS, streamed in keyset pages (the vectors are
// never all in memory; a 10k x 768 f16 store is ~15 MB of blobs read 500 rows at a time). Read-only: works on a read-only store handle.
//
// One space: a query compares only vectors of the SAME stage and model and dim as the query posting's own vector (vectors of different
// spaces never mix; rows of another model, left by a partial reconcile after a model change, are counted and skipped).
// sqlite-vec: optional and NOT wired in yet. detectSqliteVec() only reports whether the npm package `sqlite-vec` loads here (scratch in-memory
// connection; never required, never throws); the scan below is always the JS one. See docs/EMBED.md "Acceleration".
import { decodeVector, dot, normalise } from './vectors.mjs';
import { postingViews } from './runner.mjs';
import { StageError } from './contract.mjs';

const PAGE = 500;
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const ph = (n) => Array.from({ length: n }, () => '?').join(',');

let vecProbe;
/** { available, path?, reason? }: is the optional sqlite-vec extension usable here? Cached. Never throws. */
export async function detectSqliteVec() {
  if (vecProbe) return vecProbe;
  try {
    const mod = await import(/* @vite-ignore */ 'sqlite-vec');
    const path = mod.getLoadablePath?.();
    if (!path) return (vecProbe = { available: false, reason: 'sqlite-vec has no loadable path' });
    const { loadSqlite } = await import('../state/sqlite-load.mjs');
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(':memory:', { allowExtension: true });
    try { db.loadExtension(path); db.prepare('SELECT vec_version() AS v').get(); } finally { db.close(); }
    return (vecProbe = { available: true, path });
  } catch (e) { return (vecProbe = { available: false, reason: String(e?.code === 'ERR_MODULE_NOT_FOUND' ? 'sqlite-vec is not installed' : e?.message ?? e).slice(0, 200) }); }
}

/** Keeps the k best (score, id) pairs: a sorted array, k is small. */
class TopK {
  constructor(k) { this.k = k; this.a = []; }
  add(score, id) {
    const a = this.a;
    if (a.length >= this.k && score <= a[a.length - 1].score) return;
    let i = a.length;
    while (i > 0 && a[i - 1].score < score) i--;
    a.splice(i, 0, { score, id });
    if (a.length > this.k) a.pop();
  }
}

/**
 * The k postings nearest to posting `id`.
 *   opts: { k (10, max 200), stage (the only embed stage by default), dims (Matryoshka: compare on the first dims values), status ('open' | 'all'
 *           | 'open,dup'... resolver statuses; default 'open'), fields: add title/url/company/location to every row (default true) }
 * Returns { id, stage, model, dim, dims, compared, skipped_other_model, results: [{ id, score, title?, url?, company?, location? }] }.
 * Throws StageError when the posting has no vector, or several embed stages hold vectors and none was named.
 */
export function similarPostings(store, id, opts = {}) {
  const k = Math.max(1, Math.min(200, Number.isInteger(opts.k) ? opts.k : 10));
  const statuses = opts.status === 'all' ? null : String(opts.status ?? 'open').split(',').map((s) => s.trim()).filter(Boolean);
  try { return similarIn(store, id, opts, k, statuses); } catch (e) { throw e?.cause instanceof StageError ? e.cause : e; }   // the store wraps what a read throws
}

function similarIn(store, id, opts, k, statuses) {
  return store.readTransaction((db) => {
    if (!hasTable(db, 'vectors')) throw new StageError('no vectors in this store (run an embed stage: jobcrawl stages run)');
    let stage = opts.stage ?? null;
    if (!stage) {
      const st = db.prepare('SELECT DISTINCT stage FROM vectors').all().map((r) => r.stage);
      if (!st.length) throw new StageError('no vectors in this store (run an embed stage: jobcrawl stages run)');
      if (st.length > 1) throw new StageError(`several stages hold vectors (${st.join(', ')}): name one with --stage`);
      stage = st[0];
    }
    const q = db.prepare('SELECT model, dim, dtype, blob FROM vectors WHERE id = ? AND stage = ?').get(String(id), stage);
    if (!q) throw new StageError(`posting ${id} has no vector for stage "${stage}"`);
    const dim = Number(q.dim);
    if (opts.dims != null && (!Number.isInteger(opts.dims) || opts.dims < 1 || opts.dims > dim)) throw new StageError(`dims must be an integer 1..${dim}`);
    const dims = opts.dims && opts.dims < dim ? opts.dims : null;
    const qv = normalise(Float32Array.from(decodeVector(q.blob, q.dtype, dim, { dims })));
    const buf = new Float32Array(dim);
    const top = new TopK(k);
    let compared = 0, other = 0, last = '';
    const join = statuses ? `JOIN resolver_groups g ON g.id = v.id AND g.status IN (${ph(statuses.length)})` : '';
    const sel = db.prepare(`SELECT v.id AS id, v.model AS model, v.dim AS dim, v.dtype AS dtype, v.blob AS blob FROM vectors v ${join} WHERE v.stage = ? AND v.id > ? ORDER BY v.id LIMIT ${PAGE}`);
    for (;;) {
      const rows = sel.all(...(statuses ?? []), stage, last);
      if (!rows.length) break;
      for (const r of rows) {
        last = r.id;
        if (r.id === String(id)) continue;
        if (r.model !== q.model || Number(r.dim) !== dim) { other++; continue; }
        const v = decodeVector(r.blob, r.dtype, dim, { dims, into: buf });
        // stored vectors may be unit length already; the norm is cheap next to the decode, so cosine is exact either way
        let n = 0;
        for (let i = 0; i < v.length; i++) n += v[i] * v[i];
        if (n > 0) top.add(dot(qv, v) / Math.sqrt(n), r.id);
        compared++;
      }
      if (rows.length < PAGE) break;
    }
    const best = top.a.slice(0, k);
    let results = best.map((b) => ({ id: b.id, score: Math.round(b.score * 1e6) / 1e6 }));
    if (opts.fields !== false && results.length) {
      const views = postingViews(db, results.map((r) => r.id));
      results = results.map((r) => { const v = views.get(r.id); return { ...r, title: v?.title ?? null, url: v?.url ?? null, company: v?.company ?? null, location: v?.location ?? null }; });
    }
    return { id: String(id), stage, model: q.model, dim, dims: dims ?? dim, compared, skipped_other_model: other, results };
  });
}
