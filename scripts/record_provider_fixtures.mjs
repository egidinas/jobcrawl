#!/usr/bin/env node
// Records ONE public board per provider as a tape (crawler/tests/fixtures/providers/<id>.json) and curates crawler/smoke-boards.json.
// Polite by construction: robots.txt strict (the crawl policy's guard), the crawler's User-Agent, no credentials, ~1 request a second per host,
// at most 40 requests and 3 MB of answers per board. A candidate whose read fails, is refused by robots.txt or is too big is skipped for the next.
//   node scripts/record_provider_fixtures.mjs --providers greenhouse,lever|all [--companies companies.json] [--seeds seeds.json]
//        [--ledger ledger-slim.json] [--candidates 4] [--out-dir crawler/tests/fixtures/providers] [--only-missing] [--log file]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { providers, resolve } from '../crawler/providers.mjs';
import { configurePolicy, installGuard } from '../crawler/policy.mjs';
import { makeRecorder, trimTape, tapeBytes, TAPE_SCHEMA, TRIM_LEVELS } from '../crawler/tape.mjs';
import { readFromTape, whyNotGood } from '../crawler/provider-tape.mjs';
import { hasFixture, loadFixture, saveFixture, fixturePath } from '../crawler/provider-fixtures.mjs';
import { readBoard } from '../core/run-board.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);
const outDir = opt('out-dir', join(root, 'crawler/tests/fixtures/providers'));
const smokeFile = join(root, 'crawler/smoke-boards.json');
const ids = opt('providers', 'all') === 'all' ? Object.keys(providers) : opt('providers').split(',');
const companies = opt('companies') ? JSON.parse(readFileSync(opt('companies'), 'utf8')).tracked_companies : [];
const seeds = opt('seeds') ? JSON.parse(readFileSync(opt('seeds'), 'utf8')) : {};
const ledger = opt('ledger') ? JSON.parse(readFileSync(opt('ledger'), 'utf8')) : {};
const maxCand = Number(opt('candidates', 4));
const logFile = opt('log');
const log = (s) => { const line = `${new Date().toISOString()} ${s}`; console.log(line); if (logFile) writeFileSync(logFile, line + '\n', { flag: 'a' }); };

const KEEP_OUT = new Set(['note', 'notes', 'enabled', 'any_location', 'added', 'discovered', 'source']);
const clean = (e) => Object.fromEntries(Object.entries(e).filter(([k]) => !KEEP_OUT.has(k)));

function candidatesFor(p) {
  const out = (seeds[p] ?? []).map((s) => (typeof s === 'string' ? { name: `${p} seed`, careers_url: s } : s));
  const mine = companies.filter((e) => { try { return e.enabled !== false && resolve(e)?.provider === p; } catch { return false; } });
  mine.sort((a, b) => ((ledger[b.name]?.passes > 0) - (ledger[a.name]?.passes > 0)) || a.name.localeCompare(b.name));
  for (const e of mine) out.push(e);
  return out.slice(0, maxCand).map((e) => ({ ...clean(e), provider: p }));
}

mkdirSync(outDir, { recursive: true });
if (flag('retrim')) {   // offline: shrink the saved tapes that are over --max-bytes (default 150000) to the smallest level that still replays
  const max = Number(opt('max-bytes', 150000));
  for (const p of ids) {
    const file = fixturePath(p);
    if (!hasFixture(p)) continue;
    const tape = loadFixture(p);
    if (tapeBytes(tape) <= max) continue;
    let best = null;
    for (const [n, cap] of TRIM_LEVELS) {
      const t = trimTape(tape, n, cap);
      if (whyNotGood(await readFromTape(t))) continue;
      best = t; if (tapeBytes(t) <= max) break;
    }
    if (best && tapeBytes(best) < tapeBytes(tape)) { saveFixture(p, best); log(`${p}: retrimmed ${tapeBytes(tape)} -> ${tapeBytes(best)} B`); }
    else log(`${p}: stays ${tapeBytes(tape)} B (no smaller level replays)`);
  }
  process.exit(0);
}
configurePolicy({ robots: 'strict' });
installGuard();
const netFetch = globalThis.fetch;
const smoke = existsSync(smokeFile) ? JSON.parse(readFileSync(smokeFile, 'utf8')) : { schema: 'jobcrawl-smoke-boards-v1', boards: {} };
let ok = 0, failed = [];
log(`record: ${ids.length} providers, robots strict, <=${maxCand} candidates each`);
for (const p of ids) {
  const file = fixturePath(p);
  if (flag('only-missing') && hasFixture(p)) { log(`${p}: fixture exists, skipped`); continue; }
  const cands = candidatesFor(p);
  if (!cands.length) { log(`${p}: NO CANDIDATE board (no company entry, no seed)`); failed.push(p); continue; }
  let done = false;
  for (const entry of cands) {
    const rec = makeRecorder(netFetch, { maxRequests: Number(opt('max-requests', 40)), maxBytes: Number(opt('max-bytes-rec', 3e6)) });
    globalThis.fetch = rec.fetch;
    let run;
    try { run = await readBoard(entry, { timeoutMs: 120000 }); } finally { globalThis.fetch = netFetch; }
    const why = whyNotGood(run);
    if (why) { log(`${p}: ${entry.name} skipped: ${why}`); continue; }
    const tape = { schema: TAPE_SCHEMA, provider: p, entry, recorded: new Date().toISOString().slice(0, 10), requests: rec.requests() };
    let chosen = null;
    for (const [n, cap] of TRIM_LEVELS) {
      const t = trimTape(tape, n, cap);
      const r = await readFromTape(t);
      if (!whyNotGood(r)) { chosen = { t, n: `${n || 'all'}/${cap || 'full'}`, jobs: r.items.length }; break; }
    }
    if (!chosen) { log(`${p}: ${entry.name} read live (${run.items.length} postings) but no trimmed tape replays: skipped`); continue; }
    saveFixture(p, chosen.t);
    smoke.boards[p] = { ...(smoke.boards[p]?.fallback ? { fallback: smoke.boards[p].fallback } : {}), board: entry };
    log(`${p}: OK ${entry.name}: live ${run.items.length} postings, ${tape.requests.length} requests, ${rec.bytes()} B -> fixture ${tapeBytes(chosen.t)} B (trim ${chosen.n}, ${chosen.jobs} postings)`);
    ok++; done = true; break;
  }
  if (!done) failed.push(p);
}
smoke.boards = Object.fromEntries(Object.entries(smoke.boards).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(smokeFile, JSON.stringify(smoke, null, 1) + '\n');
log(`record: done, ${ok} recorded, ${failed.length} without fixture: ${failed.join(' ') || '-'}`);
