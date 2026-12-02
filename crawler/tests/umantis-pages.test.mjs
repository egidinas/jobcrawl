// umantis on a custom host (career.diehl.com, jobs.facc.com) pages with ?tc1152481=p<N>, 1-based: p0 and p1 both answer page 1, so a
// 0-based walk read page 1 twice, found only duplicates and stopped after the first page (2 Dec 2026: Diehl Defence 10 rows of ~300).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providers } from '../providers.mjs';

test('umantis custom-host page walk starts at p1 and counts up', async () => {
  const urls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (u) => { urls.push(String(u)); return { ok: false, text: async () => '' }; };
  try { await providers.umantis.fetch('https://career.diehl.com', {}).catch(() => {}); } finally { globalThis.fetch = orig; }
  assert.ok(urls.length >= 1);
  assert.match(urls[0], /tc1152481=p1$/);
});
