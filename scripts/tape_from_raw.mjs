#!/usr/bin/env node
// Builds provider tapes from SAVED public answers instead of new requests: the live crawl's raw capture (crawler/rawcapture.mjs, JOBCRAWL_RAW_DIR:
// index/<day>.jsonl lines {t,url,method,status,ct,sha256,req?} and objects/ab/<sha256>.gz). For providers whose endpoints robots.txt (strict)
// forbids the polite recorder, this is the way to a real tape with no extra request to the employer.
//   node scripts/tape_from_raw.mjs --raw ~/atlas/raw --providers a,b|all --companies companies.json [--seeds seeds.json] [--out-dir dir] [--log file]
// A candidate board is read with fetch served from the capture (the newest answer per method, url and POST body; anything not captured gets a
// 404); the first candidate that reads postings becomes the tape (trimmed like the recorder's), marked recorded_from: 'raw-capture'.
import { readFileSync, readdirSync, createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { providers, resolve } from '../crawler/providers.mjs';
import { makeRecorder, trimTape, tapeBytes, TAPE_SCHEMA, TRIM_LEVELS } from '../crawler/tape.mjs';
import { readFromTape, whyNotGood } from '../crawler/provider-tape.mjs';
import { readBoard } from '../core/run-board.mjs';
import { saveFixture } from '../crawler/provider-fixtures.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const raw = opt('raw');
if (!raw) { console.error('--raw <dir> is required'); process.exit(2); }
const ids = (opt('providers', 'all') === 'all' ? Object.keys(providers) : opt('providers').split(','));
const companies = opt('companies') ? JSON.parse(readFileSync(opt('companies'), 'utf8')).tracked_companies : [];
const seeds = opt('seeds') ? JSON.parse(readFileSync(opt('seeds'), 'utf8')) : {};
const maxCand = Number(opt('candidates', 8));
const logFile = opt('log');
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (logFile) writeFileSync(logFile, l + '\n', { flag: 'a' }); };
const sha1 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const KEEP_OUT = new Set(['note', 'notes', 'enabled', 'any_location', 'added', 'discovered', 'source']);

const cands = {};
for (const p of ids) {
  const mine = [...(seeds[p] ?? []).map((s) => (typeof s === 'string' ? { name: `${p} seed`, careers_url: s } : s)),
    ...companies.filter((e) => { try { return resolve(e)?.provider === p; } catch { return false; } })];
  cands[p] = mine.slice(0, 400).map((e) => ({ ...Object.fromEntries(Object.entries(e).filter(([k]) => !KEEP_OUT.has(k))), provider: p }));
}
const tokenOf = (e) => { try { return new URL(e.careers_url).host; } catch { return null; } };
const tokens = new Set();
for (const p of ids) for (const e of cands[p]) { const t = e.slug ?? tokenOf(e); if (t) tokens.add(String(t)); const h = tokenOf(e); if (h) tokens.add(h); }
log(`raw ${raw}: ${ids.length} providers, ${[...tokens].length} tokens`);

// pass 1: the index lines that mention a candidate's slug or host (cheap substring test before parsing)
const tok = [...tokens];
const lines = new Map();   // key -> newest line
let total = 0, kept = 0;
for (const f of readdirSync(join(raw, 'index')).filter((x) => x.endsWith('.jsonl')).sort()) {
  const rl = createInterface({ input: createReadStream(join(raw, 'index', f)), crlfDelay: Infinity });
  for await (const line of rl) {
    total++;
    if (!tok.some((t) => line.includes(t))) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    kept++;
    lines.set(`${o.method} ${o.url}${o.req ? ` #${sha1(o.req)}` : ''}`, o);
  }
}
log(`index: ${total} lines, ${kept} matching, ${lines.size} distinct answers`);

async function rawFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  const method = String(init.method ?? 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? init.body : undefined;
  const o = lines.get(`${method} ${url}${body ? ` #${sha1(body)}` : ''}`);
  if (!o || !o.status) return new Response('not captured', { status: 404, headers: { 'content-type': 'text/plain' } });
  if (!o.sha256) return new Response('', { status: o.status });
  const f = join(raw, 'objects', o.sha256.slice(0, 2), `${o.sha256}.gz`);
  if (!existsSync(f)) return new Response('', { status: 404 });
  return new Response(gunzipSync(readFileSync(f)), { status: o.status, headers: o.ct ? { 'content-type': o.ct } : {} });
}

const outDir = opt('out-dir', 'tapes-from-raw');
mkdirSync(outDir, { recursive: true });
let ok = 0; const missing = [];
for (const p of ids) {
  let done = false, tried = 0;
  for (const entry of cands[p]) {
    if (tried >= maxCand) break;
    const rec = makeRecorder(rawFetch, { gapMs: 0, maxRequests: 150, maxBytes: 20e6 });
    const real = globalThis.fetch;
    globalThis.fetch = rec.fetch;
    let run; try { run = await readBoard(entry, { timeoutMs: 120000 }); } finally { globalThis.fetch = real; }
    if (!rec.requests().some((r) => r.status === 200)) continue;   // never captured: not a try
    tried++;
    const why = whyNotGood(run);
    if (why) { log(`${p}: ${entry.name}: ${why}`); continue; }
    const tape = { schema: TAPE_SCHEMA, provider: p, entry, recorded: new Date().toISOString().slice(0, 10), recorded_from: 'raw-capture', requests: rec.requests() };
    let chosen = null;
    for (const [n, cap] of TRIM_LEVELS) { const t = trimTape(tape, n, cap); if (!whyNotGood(await readFromTape(t))) { chosen = { t, n: `${n || 'all'}/${cap || 'full'}` }; break; } }
    if (!chosen) { log(`${p}: ${entry.name}: read from the capture but no trimmed tape replays`); continue; }
    saveFixture(p, chosen.t);
    log(`${p}: OK ${entry.name}: ${run.items.length} postings, ${tape.requests.length} requests -> ${tapeBytes(chosen.t)} B (trim ${chosen.n})`);
    ok++; done = true; break;
  }
  if (!done) missing.push(p);
}
log(`done: ${ok} tapes, none for: ${missing.join(' ') || '-'}`);
