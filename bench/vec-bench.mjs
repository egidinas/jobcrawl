#!/usr/bin/env node
// Benchmark of the sqlite-vec index against the JS scan (roadmap R4; docs/EMBED.md "Acceleration").
//   node bench/vec-bench.mjs [--n 1000000] [--dim 384] [--dtype f16] [--queries 5] [--k 10] [--dir <scratch folder>] [--keep] [--reuse]
// Builds a store of N synthetic unit vectors (clustered, seeded: the same every run), builds the vec index, then times `queries` nearest-
// neighbour queries both ways, checks that the top-k ids are identical, and prints build time, index size, per-query times and the peak RSS
// of this process. The scratch folder (default: a new folder under the OS temp dir) is removed at the end unless --keep.
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../core/state/sqlite-store.mjs';
import { VECTOR_DDL, encodeVector } from '../core/stages/vectors.mjs';
import { similarPostings } from '../core/stages/similar.mjs';
import { buildVecIndex, similarAuto, findSqliteVec, VEC_FILE } from '../core/stages/vec-index.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 1_000_000)), DIM = Number(arg('dim', 384)), DTYPE = arg('dtype', 'f16'), Q = Number(arg('queries', 5)), K = Number(arg('k', 10));
const mb = (b) => (b / 1048576).toFixed(0);
const t0 = Date.now();
const log = (m) => console.error(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`);
let peak = 0;
const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 200);
sample.unref();

const vec = await findSqliteVec();
if (!vec.available) { console.error(`sqlite-vec is not available: ${vec.reason}`); process.exit(2); }
const dir = arg('dir') ? arg('dir') : mkdtempSync(join(tmpdir(), 'jcx-vecbench-'));
let s = 12345;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.7;
const CL = 200;                                              // 200 cluster centres so neighbours are meaningful, not a flat random cloud
const centres = Array.from({ length: CL }, () => Float32Array.from({ length: DIM }, gauss));
const store = await openSqliteStore(dir);
const REUSE = process.argv.includes('--reuse');   // measure again on a store and index a previous run kept (--keep or --dir)
if (!REUSE) store.withTransaction((db) => {
  db.exec(VECTOR_DDL);
  db.exec('CREATE TABLE IF NOT EXISTS resolver_groups (id TEXT PRIMARY KEY, status TEXT, rec TEXT NOT NULL) WITHOUT ROWID');
  const ins = db.prepare('INSERT INTO vectors (id, stage, cache_key, model, dim, dtype, blob, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const g = db.prepare('INSERT INTO resolver_groups (id, status, rec) VALUES (?, ?, ?)');
  const v = new Float32Array(DIM);
  for (let i = 0; i < N; i++) {
    const c = centres[i % CL];
    let n = 0;
    for (let j = 0; j < DIM; j++) { v[j] = c[j] + gauss() * 0.6; n += v[j] * v[j]; }
    const k = 1 / Math.sqrt(n);
    for (let j = 0; j < DIM; j++) v[j] *= k;
    const id = `jc1_b${String(i).padStart(8, '0')}`;
    ins.run(id, 'embed', 'ck1', 'bench@1', DIM, DTYPE, encodeVector(v, DTYPE), '2026-11-20T00:00:00Z');
    g.run(id, 'open', '{}');
    if (i % 100000 === 99999) log(`inserted ${i + 1}`);
  }
});
log(`store ready: ${N} x ${DIM} ${DTYPE}, store.sqlite ${mb(statSync(join(dir, 'store.sqlite')).size)} MB`);

const tb = Date.now();
const built = await buildVecIndex(store, { log });   // with --reuse nothing has changed: a no-op sync, so the build time is the cost of a no-change update
const buildS = (Date.now() - tb) / 1000;
const idxMb = mb(statSync(join(dir, VEC_FILE)).size);
log(`index built in ${buildS.toFixed(1)} s, ${idxMb} MB`);

const qs = Array.from({ length: Q }, (_, i) => `jc1_b${String((i * 7919 + 13) % N).padStart(8, '0')}`);
// the index queries first (a cold pass, then a warm pass over the same queries), then the JS scan: the scan streams the whole table and
// would otherwise evict the index from the OS page cache between two index queries
const timed = async (f) => { const t = Date.now(); const r = await f(); return [r, Date.now() - t]; };
const vecRes = [];
let vecCold = 0, vecWarm = 0, jsMs = 0, same = 0;
for (const q of qs) { const [r, ms] = await timed(() => similarAuto(store, q, { k: K, fields: false })); vecCold += ms; vecRes.push(r); if (r.accel.used !== 'sqlite-vec') throw new Error(`the index was not used: ${JSON.stringify(r.accel)}`); }
log(`index queries (first pass): ${(vecCold / Q).toFixed(0)} ms each`);
for (const q of qs) vecWarm += (await timed(() => similarAuto(store, q, { k: K, fields: false })))[1];
log(`index queries (second pass): ${(vecWarm / Q).toFixed(0)} ms each`);
for (const [i, q] of qs.entries()) {
  const [b, ms] = await timed(() => similarPostings(store, q, { k: K, fields: false }));
  jsMs += ms;
  if (JSON.stringify(vecRes[i].results.map((r) => r.id)) === JSON.stringify(b.results.map((r) => r.id))) same++;
  log(`js scan ${q}: ${ms} ms`);
}
clearInterval(sample);
peak = Math.max(peak, process.memoryUsage().rss);
const res = { n: N, dim: DIM, dtype: DTYPE, k: K, queries: Q, node: process.version, platform: `${process.platform}-${process.arch}`, extension_source: built.extension.source,
  build_s: Number(buildS.toFixed(1)), index_mb: Number(idxMb), store_mb: Number(mb(statSync(join(dir, 'store.sqlite')).size)),
  js_ms_per_query: Math.round(jsMs / Q), vec_ms_per_query_first_pass: Math.round(vecCold / Q), vec_ms_per_query_warm: Math.round(vecWarm / Q), speedup_first_pass: Number((jsMs / vecCold).toFixed(1)), speedup_warm: Number((jsMs / vecWarm).toFixed(1)), identical_top_k: `${same}/${Q}`, peak_rss_mb: Number(mb(peak)) };
console.log(JSON.stringify(res, null, 1));
store.close();
if (!process.argv.includes('--keep') && !arg('dir')) rmSync(dir, { recursive: true, force: true });
else if (existsSync(dir)) console.error(`kept ${dir}`);
