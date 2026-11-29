#!/usr/bin/env node
// Every host named in the detector's development material (fingerprints, detector code, tests and fixtures, docs, earlier splits, page
// logs, results): the input of the round-6 split excludes their registrable domains (an employer named while the detector was built
// or tuned is not a fresh hold-out row).   node bench/detect/burn-hosts.mjs > burn-hosts.txt
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { regDomain } from '../../crawler/profiler/detect.mjs';
const ROOTS = ['core/detect', 'core/tests', 'crawler/profiler', 'crawler/tests', 'docs', 'bench/detect', 'scripts/eval-detect.mjs', 'README.md', 'CHANGELOG.md'];
const EXT = new Set(['.mjs', '.json', '.jsonl', '.md', '.html', '.txt', '.log', '.tsv', '.csv']);
const hosts = new Set();
const SKIP = new Set(['bench/detect/split-v1.jsonl']);   // v1 rows are burned by the builder's own rule (hold-out or cached page only)
const scan = (p) => {
  if (SKIP.has(p.split('\\').join('/'))) return;
  const st = statSync(p);
  if (st.isDirectory()) { for (const f of readdirSync(p)) scan(join(p, f)); return; }
  if (!EXT.has(extname(p)) || st.size > 20_000_000) return;
  const t = readFileSync(p, 'utf8');
  for (const m of t.matchAll(/(?:https?:\?\/\?\/|\/\/|www\.)((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) hosts.add(m[1].toLowerCase());
  for (const m of t.matchAll(/\b((?:[a-z0-9-]+\.)+(?:com|de|io|se|no|fi|nl|fr|ch|at|org|net|co|eu|uk|ai|dev|app|space|jobs|careers))\b/gi)) hosts.add(m[1].toLowerCase());
};
for (const r of ROOTS) { try { scan(r); } catch { /* absent */ } }
console.log([...hosts].filter((h) => !/^\d/.test(h)).sort().join('\n'));
console.error(`hosts=${hosts.size} domains=${new Set([...hosts].map(regDomain)).size}`);
