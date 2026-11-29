#!/usr/bin/env node
// Per-provider summary of the live parity ledger (read-only input: ledger-v3.json of the NUC; schema ledger/v1, boards[name].provider and .parity[]),
// written to docs/provider-ledger.json for the provider table. Board names are not kept, only counts.
//   node scripts/ledger_snapshot.mjs <ledger-v3.json> [--out docs/provider-ledger.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [src] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!src) { console.error('usage: ledger_snapshot.mjs <ledger-v3.json> [--out file]'); process.exit(2); }
const oi = process.argv.indexOf('--out');
const out = oi >= 0 ? process.argv[oi + 1] : fileURLToPath(new URL('../docs/provider-ledger.json', import.meta.url));
const led = JSON.parse(readFileSync(src, 'utf8'));
const per = {};
for (const b of Object.values(led.boards ?? {})) {
  const p = (per[b.provider] ??= { boards: 0, pass: 0, notpass: 0, eligible: 0 });
  const vs = (b.parity ?? []).map((x) => x.verdict);
  p.boards++;
  if (vs.includes('pass')) p.pass++;
  if (vs.some((v) => v !== 'pass')) p.notpass++;
  if (b.eligible) p.eligible++;
}
const sorted = Object.fromEntries(Object.entries(per).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(out, JSON.stringify({ schema: 'jobcrawl-provider-ledger-v1', source: 'NUC ~/atlas/jcx/ledger-v3.json (read-only)', ledger_updated: led.updated, providers: sorted }, null, 1) + '\n');
console.log(`${Object.keys(sorted).length} providers, ${Object.values(sorted).reduce((a, p) => a + p.boards, 0)} boards -> ${out}`);
