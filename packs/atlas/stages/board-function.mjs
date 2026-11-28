// atlas pack: board_function stage (row 2B.4; docs/ATLAS_PACK.md). The board's display function (one of the 57 functions of
// data/functions.json, family.function) from the posting title, with a second function for hybrid roles and a confidence 0-100.
//
// It is a port of the title-only path of the board's function model: jobcrawl/classify/functions.py `assign` for a role without a vector
// (the path the board takes for every role that has no published assignment; the board's serving copy vendors the same title path). Verdict from the title words and word pairs (gender tags, reference numbers and the employer's own name removed), smoothed
// word log-odds per function plus the function prior; confidence capped at 59 (a title-only verdict). The vector path (centroids on the
// old map vectors) is NOT ported: it needs vectors of another space and the published assignment files.
//
// Numbers follow numpy 2 (NEP 50) as the Python does: float32 arrays, the word term in float64 then rounded into the float32 sum, numpy's
// pairwise float32 sum, round half to even. Text rules follow Python's Unicode regex semantics (\b, \d, \w) by explicit lookarounds.
//
//   { "pack": "atlas@0.1.1", "stage": "board_function" }      value { fn, fn2, conf, family }   basis model:made-fn-title@<model sha8>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const TITLE_ONLY_CAP = 59;
const W = '[\\p{L}\\p{N}_]';                                           // Python's str \w
const NOISE = new RegExp(`(?<!${W})(?:m/w/d|w/m/d|m/f/d|f/m/d|d/f/m|m/w/x|w/m/x|f/m/x|all genders?|alle geschlechter|h/f|f/h|mfd|mwd|[a-z]?\\p{Nd}{3,})(?!${W})`, 'gu');
const TOKEN = /[a-zäöüßéèàç0-9+#&/.-]{2,}/g;
const KEEP_COMPANY_WORDS = new Set(['group', 'gmbh', 'systems', 'system', 'technologies', 'technology', 'space', 'aerospace', 'defence', 'defense',
  'engineering', 'solutions', 'robotics', 'research']);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
const cpLen = (s) => [...s].length;

/** Python str.strip(chars) for the token edges. */
function stripChars(s, chars) {
  let a = 0, b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

/** The title without the employer's name and its distinctive words (functions.strip_employer). */
export function stripEmployer(title, company) {
  const co = String(company ?? '').toLowerCase().replace(/\s*[([].*$/u, '').trim();
  let t = String(title ?? '').toLowerCase();
  if (cpLen(co) > 3) t = t.split(co).join(' ');
  const words = new Set(co.match(/[a-zäöüß]{3,}/g) ?? []);
  for (const w of words) {
    if (KEEP_COMPANY_WORDS.has(w)) continue;
    t = t.replace(new RegExp(`(?<!${W})${escapeRe(w)}(?!${W})`, 'gu'), ' ');
  }
  return t;
}

/** Title words and word pairs (functions.tokens). */
export function tokens(title, company = '') {
  const t = stripEmployer(title, company).replace(NOISE, ' ');
  const w = (t.match(TOKEN) ?? []).map((x) => stripChars(x, '.-/')).filter((x) => x.length > 1);
  const out = [...w];
  for (let i = 0; i + 1 < w.length; i++) out.push(`${w[i]}_${w[i + 1]}`);
  return out;
}

const f = Math.fround;
/** numpy's pairwise float32 sum (8-way unrolled below 128 elements, halves above): the order the Python's tot.sum() uses. */
export function npSum32(a, lo = 0, n = a.length) {
  if (n < 8) { let s = 0; for (let i = 0; i < n; i++) s = f(s + a[lo + i]); return s; }
  if (n <= 128) {
    const r = new Array(8);
    for (let k = 0; k < 8; k++) r[k] = f(a[lo + k]);
    let i = 8;
    for (; i < n - (n % 8); i += 8) for (let k = 0; k < 8; k++) r[k] = f(r[k] + a[lo + i + k]);
    let s = f(f(f(r[0] + r[1]) + f(r[2] + r[3])) + f(f(r[4] + r[5]) + f(r[6] + r[7])));
    for (; i < n; i++) s = f(s + a[lo + i]);
    return s;
  }
  let n2 = Math.floor(n / 2); n2 -= n2 % 8;
  return f(npSum32(a, lo, n2) + npSum32(a, lo + n2, n - n2));
}

/** Python round(): half to even. */
export function roundHalfEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** The title model: { fids, assign(title, company) -> [fn, fn2, conf] }. model = data/function-title-model.json. */
export function titleModel(model, tax = null) {
  const fids = [...model.functions], K = fids.length;
  const tot = Float32Array.from(model.totals);
  const smooth = Number(model.smooth ?? 8), hybrid = model.hybrid ?? [0.5, 0.2];
  const tsum = Math.max(npSum32(tot), 1);
  const words = new Map(), bg = new Map();
  for (const [w, pairs] of Object.entries(model.words)) {
    const v = new Float32Array(K);
    for (const [k, c] of pairs) v[k] = c;
    words.set(w, v);
    bg.set(w, npSum32(v) / tsum);
  }
  const s32 = f(smooth), denom = new Float32Array(K), prior = new Float32Array(K);
  const tk = f(npSum32(tot) + K);
  for (let k = 0; k < K; k++) { denom[k] = f(tot[k] + s32); prior[k] = f(Math.log(f(f(tot[k] + 1) / tk))); }
  const live = new Set(fids), retired = tax?.retired ?? {};
  const resolve = (fid) => { for (let i = 0; i < 10; i++) { if (!fid || live.has(fid)) return fid; fid = retired[fid] ?? ''; } return ''; };
  return {
    fids,
    assign(title, company) {
      const LT = new Float32Array(K);
      for (const w of new Set(tokens(title, company))) {
        const v = words.get(w);
        if (!v) continue;
        const b = bg.get(w), sb = f(smooth * b), lb = Math.log(b);
        for (let k = 0; k < K; k++) LT[k] = f(LT[k] + (f(Math.log(f(f(v[k] + sb) / denom[k]))) - lb));
      }
      for (let k = 0; k < K; k++) LT[k] = f(LT[k] + prior[k]);
      let mx = -Infinity;
      for (let k = 0; k < K; k++) if (LT[k] > mx) mx = LT[k];
      const e = new Float32Array(K);
      for (let k = 0; k < K; k++) { LT[k] = f(LT[k] - mx); e[k] = f(Math.exp(LT[k])); }
      const ls = f(Math.log(npSum32(e)));
      for (let k = 0; k < K; k++) LT[k] = Math.max(f(LT[k] - ls), -12);
      mx = -Infinity;
      for (let k = 0; k < K; k++) if (LT[k] > mx) mx = LT[k];
      const P = new Float32Array(K);
      for (let k = 0; k < K; k++) P[k] = f(Math.exp(f(LT[k] - mx)));
      const ps = npSum32(P);
      for (let k = 0; k < K; k++) P[k] = f(P[k] / ps);
      let a = 0;
      for (let k = 1; k < K; k++) if (P[k] > P[a]) a = k;               // ties: the lowest index
      let b = a === 0 ? 1 : 0;
      for (let k = 0; k < K; k++) if (k !== a && P[k] > P[b]) b = k;
      const p1 = P[a], p2 = P[b];
      const conf = Math.min(roundHalfEven(100 * p1), TITLE_ONLY_CAP);
      const f1 = resolve(fids[a]) || fids[a];
      const f2 = p2 >= hybrid[0] * p1 && p2 > hybrid[1] ? resolve(fids[b]) : '';
      return [f1, f2 || '', conf];
    },
  };
}

const readJson = (dir, rel) => JSON.parse(readFileSync(join(dir, rel), 'utf8'));

/** The stage. ctx.packDir: the verified pack folder (the loader passes it). Options: id ('board_function'), minConf (0: a verdict below it is skipped). */
export default function boardFunction(options = {}, { packDir } = {}) {
  if (!packDir) throw new Error('board_function: load it from the atlas pack ({ "pack": "atlas@<version>", "stage": "board_function" })');
  const model = readJson(packDir, 'data/function-title-model.json');
  const tax = readJson(packDir, 'data/functions.json');
  const tm = titleModel(model, tax);
  const minConf = Number.isInteger(options.minConf) ? options.minConf : 0;
  const sha8 = String(model.source_sha256 ?? '').slice(0, 8) || 'unknown';
  return {
    id: options.id ?? 'board_function',
    version: '1',
    description: `the board's display function (${tm.fids.length} functions) from the title words; model ${sha8}`,
    inputs: ['title', 'company'],
    model: `made-fn-title@${sha8}`,
    textOutput: false,
    batch: 500,
    timeoutMs: 30000,
    output: { type: 'object', required: ['fn', 'fn2', 'conf'], properties: { fn: { type: 'string' }, fn2: { type: 'string' }, conf: { type: 'integer' }, family: { type: 'string' } } },
    run(items) {
      return items.map((it) => {
        const title = it.input?.title;
        if (typeof title !== 'string' || !title.trim()) return { skip: 'no title' };
        const [fn, fn2, conf] = tm.assign(title, it.input?.company ?? '');
        if (conf < minConf) return { skip: `confidence ${conf} below ${minConf}` };
        return { v: { fn, fn2, conf, family: fn.split('.')[0] }, conf: conf / 100 };
      });
    },
  };
}
