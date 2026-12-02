// Readers added 2 Dec 2026 for boards the crawl could not read: paginated_list over a Next.js page (json_from_html), over a WordPress
// REST list, and over a server-rendered HTML list; Dayforce's anonymous CSRF endpoint is not a login. Recorded organisation data only.
// No network.   Run: node --test crawler/tests/provider-readers-20261202.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { noFetchReason } from '../policy.mjs';
import { itemsOf, fieldsOf, jsonFromHtml } from '../providers-generic.mjs';

const text = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

test('policy: the Dayforce anonymous CSRF token endpoint is not a login, other auth paths still are', () => {
  assert.equal(noFetchReason('https://jobs.dayforcehcm.com/api/auth/csrf'), null);
  assert.match(noFetchReason('https://jobs.dayforcehcm.com/api/auth/signin'), /login/);
  assert.match(noFetchReason('https://example.org/api/auth/csrf'), /login/);
});

test('paginated_list json_from_html next_data: the careers page embeds the whole job list', () => {
  const list = { kind: 'json', json_from_html: 'next_data', url_base: 'https://www.ectro.space/careers/', items: 'props.pageProps.data.jobs',
    fields: { title: 'name', url: 'slug', location: 'where', department: 'department' } };
  const { items } = itemsOf(text('readers-ectro-careers.html'), list);
  assert.equal(items.length, 3);
  const jobs = items.map((it) => fieldsOf(it, list));
  assert.equal(jobs[0].title, '5G NTN RAN Software Architect');
  assert.equal(jobs[0].url, 'https://www.ectro.space/careers/5g-ntn-ran-software-architect-406');
  assert.equal(jobs[2].location, 'Louvain-la-Neuve, Lausanne, Toulouse, Remote');
  assert.equal(jobs[1].department, 'Telecommunications');
});

test('json_from_html: a regex capture group, and a page without the data says so', () => {
  assert.equal(jsonFromHtml('x window.__D__={"a":1}; y', 'window\.__D__=(\{.*?\});'), '{"a":1}');
  assert.throws(() => jsonFromHtml('<html></html>', 'next_data'), /no embedded JSON/);
});

test('paginated_list over a WordPress REST job list (title.rendered, link, date, content.rendered)', () => {
  const list = { kind: 'json', url_base: 'https://www.satlantis.com/', fields: { title: 'title.rendered', url: 'link', postedAt: 'date', description: 'content.rendered' } };
  const { items } = itemsOf(text('readers-wp-job-listings.json'), list);
  assert.equal(items.length, 2);
  const jobs = items.map((it) => fieldsOf(it, list));
  assert.equal(jobs[0].title, 'INSTRUMENT ELECTRONICS LEAD (SPACE SYSTEMS)');
  assert.equal(jobs[0].url, 'https://www.satlantis.com/job/instrument-electronics-lead-space-systems/');
  assert.match(jobs[0].postedAt, /^2026-/);
  assert.match(jobs[1].title, /^PROPOSAL & PROJECT MANAGER/);
  assert.ok(jobs[0].description.length > 20 && !/<div/.test(jobs[0].description));
});

test('paginated_list html over a server-rendered openings list', () => {
  const list = { kind: 'html', url_base: 'https://www.fortiss.org/en/career/job-openings', items: '<div class="ce-bodytext"><p><span[^>]*>[^<]*</span></p><h5><a [^]*?</h5>',
    fields: { title: '<h5><a[^>]*>(?:<span[^>]*>)?([^<]+)' } };
  const { items } = itemsOf(text('readers-fortiss-openings.html'), list);
  assert.ok(items.length >= 2);
  const jobs = items.map((it) => fieldsOf(it, list));
  assert.ok(jobs.every((j) => j.title.length > 10 && /^https:\/\/www\.fortiss\.org\/en\/career\//.test(j.url)), JSON.stringify(jobs));
});
