#!/usr/bin/env node
// Round 4 input discovery (no detector involved): for an ATS-board entry whose employer website is unknown, guess
// https://<normalised name>.<tld> and keep it only when the page itself names the employer (title / og:site_name / h1 contains the
// normalised company name, name >= 5 chars). Never looks for an ATS signal. Polite as fetch-pages.mjs: one request at a time,
// >= 1.5 s apart, robots.txt strict (the homepage path), guarded fetch (public addresses only), max 3 guesses per company.
//   node bench/detect/guess-sites.mjs --needs needs-site.jsonl --out guessed-sites.jsonl --log guess.log [--budget 900] [--labels personio,greenhouse]
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { parseRobots, robotsAllows } from '../../crawler/policy.mjs';
import { makeGuardedFetch } from '../../core/fetch/guard.mjs';
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const LOG = opt('log'), OUT = opt('out'), BUDGET = Number(opt('budget', 900)), LABELS = new Set((opt('labels') ?? '').split(',').filter(Boolean));
const UA = 'Mozilla/5.0 (compatible; MADE-jobs-crawler; +https://madenetwork.de/jobs.html)';
const TOKEN = 'MADE-jobs-crawler';
const t0 = Date.now(); const say = (m) => appendFileSync(LOG, `${new Date().toISOString()} [${Math.round((Date.now() - t0) / 1000)}s] ${m}\n`);
const normName = (n) => String(n).toLowerCase().replace(/\(via [^)]*\)/g, '').replace(/\b(gmbh|ag|se|ab|as|oy|oyj|inc|ltd|llc|plc|sa|sas|srl|spa|bv|nv|kg|co|corp|group|gruppe|holding|limited|company|aps|a\/s)\b\.?/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const ascii = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss');
const rows = readFileSync(opt('needs'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => !LABELS.size || LABELS.has(r.label));
const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).name) : []);
const guarded = makeGuardedFetch(globalThis.fetch);
let used = 0, last = 0; const robots = new Map(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, accept = 'text/html,*/*;q=0.8') {
  const w = last + 1500 - Date.now(); if (w > 0) await sleep(w); last = Date.now(); used++;
  const res = await guarded(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(15000) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, final: res.url || url, body: /html|text/i.test(type) ? (await res.text()).slice(0, 400_000) : '' };
}
async function robotsOk(origin) {
  if (!robots.has(origin)) { let r = { rules: [], delay: 0 }; try { const x = await get(`${origin}/robots.txt`, 'text/plain,*/*'); if (x.status >= 200 && x.status < 300) r = parseRobots(x.body, TOKEN); else if (x.status >= 500) r = { rules: [{ allow: false, path: '/' }], delay: 0 }; } catch { /* no robots reachable: host likely absent */ } robots.set(origin, r); }
  return robotsAllows(robots.get(origin), '/');
}
const names = (html) => { const g = (rx) => (html.match(rx)?.[1] ?? ''); return [g(/<title[^>]*>([^<]*)/i), g(/property=["']og:site_name["'][^>]*content=["']([^"']*)/i), g(/content=["']([^"']*)["'][^>]*property=["']og:site_name["']/i), g(/<h1[^>]*>([\s\S]{0,200}?)<\/h1>/i)].join(' '); };
let n = 0, found = 0;
for (const r of rows) {
  if (done.has(r.name)) continue;
  if (used + 6 > BUDGET) { say(`budget stop used=${used}; left undone: ${rows.length - n}`); break; }
  n++;
  const key = ascii(normName(r.name)); const want = normName(ascii(r.name));
  if (!key || key.length < 5 || key.length > 30) { appendFileSync(OUT, JSON.stringify({ name: r.name, label: r.label, url: null, why: 'name too short/long' }) + '\n'); continue; }
  const tlds = r.label === 'personio' || r.label === 'softgarden' ? ['de', 'com', 'io'] : ['com', 'io', 'de'];
  let hit = null;
  for (const t of tlds) {
    const url = `https://www.${key}.${t}/`;
    try {
      if (!(await robotsOk(new URL(url).origin))) continue;
      const x = await get(url);
      if (x.status >= 400 || !x.body) continue;
      const txt = normName(ascii(names(x.body)));
      if (txt.includes(want)) { hit = { name: r.name, label: r.label, url: x.final, via: url, status: x.status }; break; }
    } catch { /* absent host */ }
  }
  appendFileSync(OUT, JSON.stringify(hit ?? { name: r.name, label: r.label, url: null, why: 'no verified guess' }) + '\n');
  if (hit) found++;
  if (n % 10 === 0) say(`progress ${n}/${rows.length} found=${found} used=${used}/${BUDGET}`);
}
say(`result processed=${n} found=${found} requests=${used}`);
console.log(`done processed=${n} found=${found} requests=${used}`);
