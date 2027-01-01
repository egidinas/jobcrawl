// The Diehl entries share one portal walk: three at once queued behind the host's pace until every request timed out (1 Jan 2027).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providers } from '../providers.mjs';

const card = (n, division) => `<a href="/career/de/jobs/vacancies/role-${n}"><span class="tag blue">${division}</span><h3>Role ${n}</h3></a>`;

test('entries that share the portal read it together and each keeps its division', async () => {
  const urls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (u) => {
    urls.push(String(u));
    const page = Number(new URL(u).searchParams.get('p'));
    return new Response(`<div class="title-block"></div>${page === 1 ? card(1, 'Diehl Defence') + card(2, 'Diehl Aviation') : ''}`);
  };
  try {
    const [a, b] = await Promise.all(['Diehl Defence', 'Diehl Aviation'].map((d) =>
      providers.umantis.fetch('career.diehl.com', { slug: 'career.diehl.com', filter_text: d })));
    assert.deepEqual([a.map((j) => j.title), b.map((j) => j.title)], [['Role 1'], ['Role 2']]);
    assert.equal(urls.length, 2);
    assert.equal(a[0].division, undefined);
    await providers.umantis.fetch('career.diehl.com', { slug: 'career.diehl.com' });   // a later cycle in the same process
    assert.equal(urls.length, 4);
  } finally { globalThis.fetch = orig; }
});
