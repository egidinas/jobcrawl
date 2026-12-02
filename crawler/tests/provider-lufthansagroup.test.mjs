// Lufthansa Group provider: paging of the search API, company/country filters from the board entry, JSON-LD descriptions.
// Recorded 2026-12-02 (organisation data only: 4 postings over 2 pages, 2 detail pages). No network: fetch is stubbed.
// Run: node --test crawler/tests/provider-lufthansagroup.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providers } from '../providers.mjs';

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const pages = fx('lufthansagroup-search.json');
const details = fx('lufthansagroup-detail.json');

async function withApi(fn) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    asked.push(String(url));
    if (u.hostname === 'api-apply.lufthansagroup.careers') {
      const q = JSON.parse(u.searchParams.get('data'));
      assert.equal(q.SearchParameters.CountItem, 100);
      const first = q.SearchParameters.FirstItem;
      const page = first === 1 ? pages[0] : first === 3 ? pages[1] : { SearchResult: { SearchResultCount: 0, SearchResultCountAll: 4, SearchResultItems: [] } };
      return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const html = details[String(url)];
    return html ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('nope', { status: 404 });
  };
  try { return await fn(asked); } finally { globalThis.fetch = real; }
}

test('lufthansagroup: pages by the items read (FirstItem 1, 3) and maps the fields', async () => {
  await withApi(async (asked) => {
    const jobs = await providers.lufthansagroup.fetch('lh', {});
    assert.equal(jobs.length, 4);
    assert.equal(asked.filter((u) => u.includes('api-apply')).length, 2);
    const j = jobs[0];
    assert.match(j.id, /^J\d+$/);
    assert.match(j.url, /^https:\/\/apply\.lufthansagroup\.careers\/index\.php\?ac=jobad&id=\d+$/);
    assert.equal(j.company, 'Lufthansa Technik AG');
    assert.match(j.postedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(j.title && j.location);
    assert.equal(jobs.incomplete, undefined);
  });
});

test('lufthansagroup: org_ids, org_filter and countries select the entry\'s postings', async () => {
  await withApi(async () => {
    const technik = await providers.lufthansagroup.fetch('lh', { org_ids: [772] });
    assert.equal(technik.length, 2);
    assert.ok(technik.every((j) => j.company === 'Lufthansa Technik AG'));
    const training = await providers.lufthansagroup.fetch('lh', { org_filter: 'Aviation Training' });
    assert.equal(training.length, 1);
    assert.match(training[0].company, /Aviation Training/);
    assert.equal((await providers.lufthansagroup.fetch('lh', { org_ids: '772,5909' })).length, 3);
    const de = await providers.lufthansagroup.fetch('lh', { countries: ['de'] });
    assert.ok(de.length >= 2 && de.every((j) => /, DE/.test(j.location)));
    assert.equal((await providers.lufthansagroup.fetch('lh', { org_ids: [1] })).length, 0);
  });
});

test('lufthansagroup: a truncated listing is marked incomplete; a changed API shape throws', async () => {
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ SearchResult: { SearchResultCountAll: 9, SearchResultItems: pages[0].SearchResult.SearchResultItems } }), { status: 200 });
    // the stub answers the same 2 items for every FirstItem; the loop's dedupe by URL keeps 2 and the missing 7 are reported
    const jobs = await providers.lufthansagroup.fetch('lh', {});
    assert.equal(jobs.length, 2);
    assert.ok(jobs.incomplete && jobs.incomplete.left > 0);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x' }), { status: 200 });
    await assert.rejects(() => providers.lufthansagroup.fetch('lh', {}), /no SearchResult/);
  } finally { globalThis.fetch = real; }
});

test('lufthansagroup: description comes from the detail page JSON-LD (escaped HTML to text)', async () => {
  await withApi(async () => {
    const [job] = await providers.lufthansagroup.fetch('lh', { org_ids: [772] });
    const text = await providers.lufthansagroup.fetchDescription(job);
    assert.ok(text.length > 500);
    assert.doesNotMatch(text, /&lt;|<p>|<strong>/);
  });
});

test('lufthansagroup: detect', () => {
  assert.equal(providers.lufthansagroup.detect('https://www.lufthansagroup.careers/de/'), 'lh');
  assert.equal(providers.lufthansagroup.detect('https://example.com/'), null);
});
