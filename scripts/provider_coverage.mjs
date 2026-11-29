#!/usr/bin/env node
// Fixture coverage of the provider registry: which providers have a recorded tape (crawler/tests/fixtures/providers/<id>.json), which have
// an explicit exemption, which lack one. Exit 1 when any provider lacks a fixture.   node scripts/provider_coverage.mjs [--json]
import { providers } from '../crawler/providers.mjs';
import { hasFixture, loadFixture, API_KEY_EXEMPT } from '../crawler/provider-fixtures.mjs';

const ids = Object.keys(providers);
const rows = ids.map((id) => {
  if (!hasFixture(id)) return { id, fixture: false, exempt: API_KEY_EXEMPT[id] ?? null };
  const t = loadFixture(id);
  return { id, fixture: true, synthetic: t.synthetic === true, recorded: t.recorded, requests: t.requests.length, exempt: API_KEY_EXEMPT[id] ?? null };
});
const lacking = rows.filter((r) => !r.fixture).map((r) => r.id);
if (process.argv.includes('--json')) console.log(JSON.stringify({ providers: ids.length, with_fixture: ids.length - lacking.length, lacking, rows }, null, 1));
else {
  console.log(`providers ${ids.length}, with a fixture ${ids.length - lacking.length}, exempt ${rows.filter((r) => r.exempt).length}, lacking ${lacking.length}`);
  if (lacking.length) console.log(`lacking: ${lacking.join(' ')}`);
}
process.exit(lacking.length ? 1 : 0);
