// Regenerates fixtures/canonical_parity_e7279f9.json from THIS checkout's canonical.mjs over the recorded provider fixtures.
// Usage: node crawler/tests/regen-canonical-parity-golden.mjs [--write]   (no flag: print the diff against the checked-in golden)
// The golden was first cut from e7279f9's own canonical.mjs; since the zone-less-datetime change (read as UTC) it is cut
// from this file, and canonical-parity.test.mjs holds it to identity/uuid/hash stability from here on.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { normalizeJob } from '../canonical.mjs';
import { providers } from '../providers.mjs';
import { readFromTape } from '../provider-tape.mjs';
import { hasFixture, loadFixture, FIXTURE_ENV } from '../provider-fixtures.mjs';

const path = new URL('./fixtures/canonical_parity_e7279f9.json', import.meta.url);
const golden = JSON.parse(readFileSync(path, 'utf8'));
const stable = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v);

const items = {};
for (const id of Object.keys(providers)) {
  if (!hasFixture(id)) continue;
  const tape = loadFixture(id), env = FIXTURE_ENV[id] ?? {}, old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
  let run; try { run = await readFromTape(tape); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  for (const [i, it] of run.items.entries()) {
    const key = `${id}#${i}`;
    const c = normalizeJob(it, { atsType: id, company: tape.entry?.name, boardUrl: tape.entry?.careers_url, fetchedAt: golden.fetchedAt }).canonical;
    const g = golden.items[key];
    if (c.ats_id == null) { items[key] = g ?? { global_id: c.global_id, uuid: c.uuid, ats_id: c.ats_id, sha: null }; continue; }   // random per-run id: only the shape is comparable
    const levels = c.enrichment.clearance;
    const legacy = { ...c, enrichment: { ...c.enrichment, clearance: levels === null ? null : levels[0] } };   // e7279f9 stored one scalar
    items[key] = { global_id: c.global_id, uuid: c.uuid, ats_id: c.ats_id, sha: createHash('sha256').update(stable(legacy)).digest('hex').slice(0, 16) };
  }
}
const changed = Object.keys(items).filter((k) => golden.items[k]?.sha !== items[k].sha || golden.items[k]?.global_id !== items[k].global_id);
const missing = Object.keys(golden.items).filter((k) => !(k in items));
console.log(`items: ${Object.keys(items).length} (golden ${Object.keys(golden.items).length}); changed: ${changed.length}; missing: ${missing.length}`);
for (const k of changed) console.log(`  ${k}: sha ${golden.items[k]?.sha} -> ${items[k].sha}`);
if (process.argv.includes('--write')) {
  writeFileSync(path, JSON.stringify({ ...golden, source: 'crawler/canonical.mjs (zone-less datetimes read as UTC); regenerated with crawler/tests/regen-canonical-parity-golden.mjs', items }));
  console.log('written');
}
