#!/usr/bin/env node
// Cost of the egress guard (core/fetch/guard.mjs) under the crawl's concurrency, measured against the host set of a companies file.
// The guard resolves each name before the request and once more after the headers; this tool shows what that adds.
//
//   dns    two resolutions per host at --concurrency (the guard does two per request), a cold and a warm pass: p50/p95/max ms, failures
//   fetch  the same hosts fetched (HEAD, --timeout-ms) without the guard and through makeGuardedFetch, arms interleaved per host: latency p50/p95, failures,
//          and which requests the guard refused (host and reason): a refusal of a public host is a FALSE refusal
// Output: one progress line per --every requests on stderr, one JSON result on stdout. Read-only; HEAD requests only (the crawl
// reads these hosts every cycle anyway). Needs the network. Usage:
//   node bench/ops/egress-dns.mjs --companies <companies.json> [--hosts 400] [--concurrency 8] [--mode dns|fetch|both] [--timeout-ms 8000] [--seed 1]
import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { makeGuardedFetch } from '../../core/fetch/guard.mjs';

const a = process.argv.slice(2), opt = (n, d) => (a.includes(`--${n}`) ? a[a.indexOf(`--${n}`) + 1] : d);
if (a.includes('--help') || a.includes('-h') || !opt('companies')) {
  console.log('usage: egress-dns.mjs --companies <companies.json> [--hosts 400] [--concurrency 8] [--mode dns|fetch|both] [--timeout-ms 8000] [--seed 1] [--every 50]');
  process.exit(a.includes('--help') || a.includes('-h') ? 0 : 2);
}
const N = Number(opt('hosts', 400)), C = Number(opt('concurrency', 8)), MODE = opt('mode', 'both'), TMO = Number(opt('timeout-ms', 8000));
const EVERY = Number(opt('every', 50)); let seed = Number(opt('seed', 1));
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };   // fixed seed: the same sample every run

const cfg = JSON.parse(readFileSync(opt('companies'), 'utf8'));
const entries = Array.isArray(cfg) ? cfg : (cfg.tracked_companies ?? []);
const hosts = new Set();
const walk = (v) => { if (typeof v === 'string') { if (/^https?:\/\//i.test(v)) { try { hosts.add(new URL(v).hostname.toLowerCase()); } catch { /* skip */ } } } else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x); };
for (const e of entries) if (e.enabled !== false) walk({ careers_url: e.careers_url, api: e.api, feed_url: e.feed_url });
const all = [...hosts].sort();
for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
const sample = all.slice(0, N);
const log = (m) => process.stderr.write(`${new Date().toISOString()} [egress-dns] ${m}\n`);
log(`start: ${entries.length} entries, ${all.length} distinct hosts, sample ${sample.length}, concurrency ${C}, mode ${MODE}`);

const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10; };
const stats = (xs) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), max: xs.length ? Math.round(Math.max(...xs)) : null });

async function pool(items, fn, label) {
  let i = 0, done = 0; const t0 = performance.now();
  await Promise.all(Array.from({ length: Math.min(C, items.length) }, async () => {
    while (i < items.length) {
      const it = items[i++]; await fn(it);
      if (++done % EVERY === 0) log(`${label}: ${done}/${items.length} ${Math.round((performance.now() - t0) / 1000)}s`);
    }
  }));
  return performance.now() - t0;
}

const out = { at: new Date().toISOString(), node: process.version, hosts: sample.length, concurrency: C };

if (MODE === 'dns' || MODE === 'both') {
  // two lookups per host back to back, as the guard does around one request (check, then the second resolution after the headers);
  // pass 1 meets a cold resolver cache, pass 2 the warm one (the crawl revisits its hosts every cycle, so pass 2 is its steady state)
  out.dns = {};
  for (const pass of ['cold', 'warm']) {
    const ms = [], fails = {};
    const wall = await pool(sample, async (h) => {
      for (let k = 0; k < 2; k++) {
        const t = performance.now();
        try { await lookup(h, { all: true, verbatim: true }); ms.push(performance.now() - t); }
        catch (e) { fails[e.code ?? 'ERR'] = (fails[e.code ?? 'ERR'] ?? 0) + 1; ms.push(performance.now() - t); }
      }
    }, 'dns ' + pass);
    out.dns[pass] = { lookups: ms.length, wall_s: Math.round(wall / 100) / 10, per_s: Math.round(ms.length / (wall / 1000)), ms: stats(ms), failures: fails };
    log(`dns ${pass}: ${JSON.stringify(out.dns[pass])}`);
  }
}

if (MODE === 'fetch' || MODE === 'both') {
  // both arms per host, back to back, the order alternating by host index: neither arm systematically gets the warm resolver cache
  const arms = { plain: (u, o) => fetch(u, o), guarded: makeGuardedFetch(fetch, {}) };
  const res = Object.fromEntries(Object.keys(arms).map((k) => [k, { ms: [], fails: {}, refused: [] }]));
  const order = new Map(sample.map((h, i) => [h, i % 2 ? ['guarded', 'plain'] : ['plain', 'guarded']]));
  const wall = await pool(sample, async (h) => {
    for (const name of order.get(h)) {
      const r = res[name], t = performance.now();
      try { const x = await arms[name](`https://${h}/`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(TMO) }); await x.body?.cancel(); r.ms.push(performance.now() - t); }
      catch (e) {
        if (e?.constructor?.name === 'SsrfError') r.refused.push({ host: h, why: String(e.message).slice(0, 120) });
        else { const k = String(e?.cause?.code ?? e?.name ?? 'ERR'); r.fails[k] = (r.fails[k] ?? 0) + 1; }
      }
    }
  }, 'fetch');
  out.fetch = { wall_s: Math.round(wall / 100) / 10 };
  for (const [k, r] of Object.entries(res)) out.fetch[k] = { requests: sample.length, answered: r.ms.length, ms: stats(r.ms), failures: r.fails, refused: r.refused };
  const p = out.fetch.plain, g = out.fetch.guarded, sum = (o) => Object.values(o).reduce((x, y) => x + y, 0);
  out.fetch.delta = { p50_ms: Math.round((g.ms.p50 - p.ms.p50) * 10) / 10, p95_ms: Math.round((g.ms.p95 - p.ms.p95) * 10) / 10,
    new_failures: sum(g.failures) - sum(p.failures), refusals: g.refused.length };
  log(`fetch: ${JSON.stringify(out.fetch.delta)}`);
}
process.stdout.write(JSON.stringify(out, null, 1) + '\n');
log('done');
