// The provider count in the docs comes from one place: the registry (crawler/providers.mjs). A doc that states it must match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providers } from '../../crawler/providers.mjs';

const N = Object.keys(providers).length;
const doc = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const fp = JSON.parse(doc('core/detect/fingerprints.json')).providers;
const rows = Array.isArray(fp) ? fp : Object.values(fp);

test('docs state the registry size (README, ROADMAP, DETECT)', () => {
  for (const [f, re] of [['README.md', /(\d+) providers (?:\(\[table|in \d+ modules)/g], ['docs/ROADMAP.md', /each of the (\d+) providers/g],
    ['docs/DETECT.md', /(\d+) sources in the registry/g], ['docs/DETECT.md', /covers all (\d+) registry providers/g]]) {
    const hits = [...doc(f).matchAll(re)];
    assert.ok(hits.length > 0, `${f}: ${re} not found`);
    for (const h of hits) assert.equal(Number(h[1]), N, `${f}: "${h[0]}"`);
  }
});

test('fingerprints cover every registry provider; the DETECT.md count of reader-less platforms matches', () => {
  assert.equal(rows.filter((r) => r.provider !== null).length, N);
  const m = /plus (\d+) platforms that have no reader yet/.exec(doc('docs/DETECT.md'));
  assert.ok(m);
  assert.equal(Number(m[1]), rows.filter((r) => r.provider === null).length);
});
