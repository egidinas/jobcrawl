#!/usr/bin/env node
// Memory of an outbox run (row 2B.4; docs/PACKS.md "Sinks") under the systemd unit's heap flags: builds a store of N synthetic postings
// (bench/embed-rss.mjs --build), stages title_norm and embed (fake exec encoder, f16, --dim values), then runs the outbox in a child started with
// `node --max-old-space-size=32 --max-semi-space-size=1` (examples/systemd/jobcrawl-stages.service) and reports its rows, files, seconds, peak RSS
// (resourceUsage().maxRSS) and heap. A first export of every posting is the worst case (every part is new).
//   node bench/outbox-rss.mjs [--n 10000] [--dim 768] [--file-rows 5000] [--keep]
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 10000)), DIM = Number(arg('dim', 768)), FILE_ROWS = Number(arg('file-rows', 5000));
const FAKE = join(HERE, '..', 'core', 'tests', 'fixtures', 'stages', 'fake-encoder.mjs');
const mb = (b) => (b / 1048576).toFixed(1);
const FLAGS = ['--max-old-space-size=32', '--max-semi-space-size=1'];

if (process.argv[2] === '--child') {
  const { openSqliteStore } = await import('../core/state/sqlite-store.mjs');
  const { runOutbox } = await import('../core/stages/outbox.mjs');
  const store = await openSqliteStore(process.argv[3]);
  let heapPeak = 0;                                 // sampled at every log line (one per batch of 500): the run is synchronous, a timer would not fire
  const t0 = Date.now();
  const r = await runOutbox(store, { sink: 'bench', dir: process.argv[4], stages: ['title_norm', 'embed'], fileRows: Number(process.argv[5]), log: (l) => { heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed); if (/\[outbox\] (start|result)/.test(l)) console.error(l); } });
  store.close();
  console.log(JSON.stringify({ rows: r.rows, files: r.files.length, secs: (Date.now() - t0) / 1000, max_rss: process.resourceUsage().maxRSS * 1024, heap_peak: heapPeak }));
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'jcx-outbox-rss-'));
try {
  console.log(`[outbox-rss] start: ${N} postings, dim ${DIM}, file rows ${FILE_ROWS}, store ${dir}`);
  const b = spawnSync(process.execPath, ['--no-warnings', '--max-old-space-size=4096', join(HERE, 'embed-rss.mjs'), '--build', dir, String(N)], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (b.status !== 0) throw new Error(`build failed (${b.status})`);
  const { openSqliteStore } = await import('../core/state/sqlite-store.mjs');
  const { runStages } = await import('../core/stages/runner.mjs');
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  const refs = ['title_norm', { use: 'embed', options: { model: 'fake-bow', revision: 'bench', dim: DIM, dtype: 'f16', backend: 'exec', batchSize: 64, exec: { argv: [process.execPath, FAKE], timeoutMs: 60000, startupMs: 30000 } } }];
  const s = await runStages(store, { refs, baseDir: HERE, all: true, batch: 500, log: (l) => { if (/\[stages\] (start|result)/.test(l)) console.log(l); } });
  store.close();
  console.log(`[outbox-rss] staged: ${Object.entries(s.stages).map(([k, v]) => `${k} ok ${v.ok}`).join(', ')}`);
  const out = join(dir, 'outbox');
  const c = spawnSync(process.execPath, ['--no-warnings', ...FLAGS, process.argv[1], '--child', dir, out, String(FILE_ROWS)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (c.status !== 0) throw new Error(`outbox child failed (${c.status}): ${c.stdout}`);
  const r = JSON.parse(c.stdout.trim().split('\n').at(-1));
  console.log(`[outbox-rss] result: ${r.rows.posting + r.rows.value} rows in ${r.files} file(s) (${readdirSync(out).length} in the folder), ${r.secs.toFixed(1)} s, peak RSS ${mb(r.max_rss)} MB, peak heapUsed ${mb(r.heap_peak)} MB, flags ${FLAGS.join(' ')}`);
} finally {
  if (!process.argv.includes('--keep')) rmSync(dir, { recursive: true, force: true });
}
