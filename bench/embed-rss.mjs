#!/usr/bin/env node
// Memory of the stage runner process during an embed run (row 2B.2): builds a store of N synthetic postings (a child process, so the build's heap
// is not in the measurement), then runs the embed stage with the deterministic fake encoder (exec backend, f16, 384 dims) in THIS process and
// samples its RSS every 50 ms. Reports baseline (after the modules and the store are loaded), peak, the difference, and, on Linux, the peak RSS
// (VmHWM) of every child process (the stage worker and the encoder program), which are outside the runner's budget on purpose.
//   node bench/embed-rss.mjs [--n 10000] [--dim 384] [--dtype f16] [--batch 32] [--keep]
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 10000)), DIM = Number(arg('dim', 384)), DTYPE = arg('dtype', 'f16'), BATCH = Number(arg('batch', 32));
const FAKE = join(HERE, '..', 'core', 'tests', 'fixtures', 'stages', 'fake-encoder.mjs');
const mb = (b) => (b / 1048576).toFixed(1);

if (process.argv[2] === '--build') {
  const { openSqliteStore } = await import('../core/state/sqlite-store.mjs');
  const { runBoardOn } = await import('../core/run-board.mjs');
  const { runResolver } = await import('../core/resolve/resolver.mjs');
  const dir = process.argv[3];
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  const words = ['thermal', 'vacuum', 'optical', 'laser', 'quality', 'test', 'engineer', 'manager', 'systems', 'payload', 'cryogenic', 'avionics', 'software', 'production', 'supply', 'chain', 'lead', 'senior'];
  const items = Array.from({ length: Number(process.argv[4]) }, (_, i) => {
    const t = `${words[i % 18]} ${words[(i * 7 + 3) % 18]} ${words[(i * 11 + 5) % 18]} ${i}`;
    return { url: `https://boards.greenhouse.io/acme/jobs/${100000 + i}`, title: t, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${t}. ${'We build and test spacecraft hardware in a small team, with daily tasks across design, integration and verification. '.repeat(8)}</p>` };
  });
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => new Date(Date.UTC(2026, 10, 20, 6)) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => new Date(Date.UTC(2026, 10, 20, 12)) });
  store.close();
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'jcx-embed-rss-'));
try {
  console.log(`[embed-rss] building ${N} postings in ${dir}`);
  const b = spawnSync(process.execPath, ['--no-warnings', '--max-old-space-size=4096', process.argv[1], '--build', dir, String(N)], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (b.status !== 0) throw new Error(`build failed (${b.status})`);
  const { openSqliteStore } = await import('../core/state/sqlite-store.mjs');
  const { runStages } = await import('../core/stages/runner.mjs');
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  const refs = arg('stage') === 'title_norm' ? ['title_norm'] : [{ use: 'embed', options: { model: 'fake-bow', revision: 'bench', dim: DIM, dtype: DTYPE, backend: 'exec', batchSize: BATCH, exec: { argv: [process.execPath, FAKE], timeoutMs: 30000, startupMs: 30000 } } }];
  if (global.gc) global.gc();
  const base = process.memoryUsage().rss;
  let peak = base;
  const kids = new Map();
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage().rss);
    if (process.platform === 'linux') {
      const ppid = new Map();
      for (const p of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
        try { const s = readFileSync(`/proc/${p}/status`, 'utf8'); ppid.set(Number(p), { pp: Number(/PPid:\s+(\d+)/.exec(s)[1]), hwm: Number(/VmHWM:\s+(\d+)/.exec(s)?.[1] ?? 0) * 1024, rss: Number(/VmRSS:\s+(\d+)/.exec(s)?.[1] ?? 0) * 1024 }); } catch { /* gone */ }
      }
      const mine = new Set([process.pid]);
      for (let grew = true; grew;) { grew = false; for (const [p, v] of ppid) if (!mine.has(p) && mine.has(v.pp)) { mine.add(p); grew = true; } }
      for (const p of mine) if (p !== process.pid) kids.set(p, Math.max(kids.get(p) ?? 0, ppid.get(p).hwm, ppid.get(p).rss));
    }
  };
  const timer = setInterval(() => { if (global.gc && process.argv.includes('--gc')) global.gc(); sample(); }, 50);
  const t0 = Date.now();
  const r = await runStages(store, { refs, baseDir: HERE, all: true, batch: 200, log: (l) => { if (/\[stages\] (start|result)/.test(l)) console.log(l); } });
  clearInterval(timer);
  sample();
  const mu = process.memoryUsage();
  if (global.gc) global.gc();
  store.db.exec('PRAGMA shrink_memory');
  const after = process.memoryUsage();
  console.log(`[embed-rss] at end: heapUsed ${mb(mu.heapUsed)} external ${mb(mu.external)} arrayBuffers ${mb(mu.arrayBuffers)} rss ${mb(mu.rss)}; after gc: heapUsed ${mb(after.heapUsed)} rss ${mb(after.rss)}`);
  const s = Object.values(r.stages)[0];
  const secs = (Date.now() - t0) / 1000;
  const n = store.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n;
  const bytes = store.db.prepare('SELECT SUM(length(blob)) AS b FROM vectors').get().b;
  const { similarPostings } = await import('../core/stages/similar.mjs');
  const qid = store.db.prepare('SELECT id FROM vectors LIMIT 1').get().id;
  const tk = Date.now();
  const nn = similarPostings(store, qid, { k: 10, fields: false });
  const knn_ms = Date.now() - tk;
  store.close();
  console.log(JSON.stringify({ knn_ms, knn_compared: nn.compared, postings: N, dim: DIM, dtype: DTYPE, embedded: s.ok, errors: s.error + s.timeout, vectors: n, vector_mb: Number(mb(bytes)), seconds: Number(secs.toFixed(1)), per_sec: Math.round(N / secs),
    runner_rss_mb: { baseline: Number(mb(base)), peak: Number(mb(peak)), over_baseline: Number(mb(peak - base)) }, children_peak_rss_mb: [...kids.values()].map((v) => Number(mb(v))) }));
} finally { if (!process.argv.includes('--keep')) rmSync(dir, { recursive: true, force: true }); }
