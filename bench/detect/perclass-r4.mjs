#!/usr/bin/env node
// Round 4 per-class table with a paired bootstrap per class (v2 - v1 F1). Reads --rows (eval-detect --rows-out).
// A class "drops beyond noise" when the 95 % interval of its F1 gap lies entirely below 0 (upper bound < 0).
//   node bench/detect/perclass-r4.mjs --rows rows.json [--boot 2000]
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2); const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const rows = JSON.parse(readFileSync(opt('rows'), 'utf8')); const BOOT = Number(opt('boot', 2000));
const MAJORS = ['greenhouse', 'workday', 'personio', 'teamtailor', 'ashby', 'lever', 'successfactors'];
function f1(list, key, c) { let tp = 0, fp = 0, fn = 0; for (const r of list) { const y = r.label === c, p = r[key] === c; if (y && p) tp++; else if (p) fp++; else if (y) fn++; } const P = tp + fp ? tp / (tp + fp) : 0, R = tp + fn ? tp / (tp + fn) : 0; return { P, R, F: P + R ? 2 * P * R / (P + R) : 0 }; }
let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const classes = [...new Set(rows.flatMap((r) => [r.label, r.v1, r.v2]))].filter((c) => c !== 'custom');
const boots = Array.from({ length: BOOT }, () => Array.from({ length: rows.length }, () => rows[Math.floor(rnd() * rows.length)]));
console.log('class\tn\tmajor\tv1 P/R/F1\tv2 P/R/F1\tgap F1\t95% [lo,hi]\tdrop_beyond_noise');
const out = [];
for (const c of classes) {
  const n = rows.filter((r) => r.label === c).length, a = f1(rows, 'v1', c), b = f1(rows, 'v2', c);
  const d = boots.map((s) => f1(s, 'v2', c).F - f1(s, 'v1', c).F).sort((x, y) => x - y);
  const lo = d[Math.floor(0.025 * BOOT)], hi = d[Math.floor(0.975 * BOOT)];
  out.push({ c, n, major: MAJORS.includes(c), a, b, gap: b.F - a.F, lo, hi, drop: hi < 0 });
}
const fx = (x) => x.toFixed(2);
for (const o of out.sort((x, y) => y.n - x.n)) console.log([o.c, o.n, o.major ? 'MAJOR' : '', `${fx(o.a.P)}/${fx(o.a.R)}/${fx(o.a.F)}`, `${fx(o.b.P)}/${fx(o.b.R)}/${fx(o.b.F)}`, o.gap.toFixed(3), `[${o.lo.toFixed(3)}, ${o.hi.toFixed(3)}]`, o.drop ? 'DROP' : ''].join('\t'));
