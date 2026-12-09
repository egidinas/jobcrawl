// Regression tests for findings of an external review of the career-ops port of these providers (egidinas/career-ops PR 8900) that
// also held in the originals here. No network: global fetch is stubbed.   Run: node --test crawler/tests/provider-review-fixes-20261209.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providers, reachmeeRows } from '../providers.mjs';
import { yobberSupabaseFromBundle, verismoParseList } from '../providers-fw-nordic-c.mjs';
import { parseJobylonEmbed } from '../providers-fw-nordic-b.mjs';

const fx = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
async function withFetch(stub, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const html = (body, status = 200, headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html;charset=UTF-8', ...headers } });

test('candidateportal: only the inactive-tenant 403 is an empty board; a WAF or Cloudflare 403 throws', async () => {
  const ok = await withFetch(async () => new Response('{"errors":"Company is not active"}', { status: 403 }), () => providers.candidateportal.fetch('acme', {}));
  assert.deepEqual(ok, []);
  await assert.rejects(withFetch(async () => new Response('<html>Access denied</html>', { status: 403 }), () => providers.candidateportal.fetch('acme', {})), /HTTP 403/);
  await assert.rejects(withFetch(async () => new Response('Company is not active', { status: 403, headers: { 'cf-mitigated': 'challenge' } }), () => providers.candidateportal.fetch('acme', {})), /HTTP 403/);
});

const HOST = 'acme.applicantstack.com';
const as = (rows, total) => `<html><link href="https://${HOST}/links/x.css"><table id="data-table"><tbody>${rows.map(([id, t]) => `<tr><td><a href="https://${HOST}/x/detail/${id}">${t}</a></td><td>X</td></tr>`).join('')}</tbody></table><div class="tablepager">Showing 1 - 2 of ${total}</div></html>`;

test('applicantstack: a repeated intermediate page does not end the walk before the pager total', async () => {
  const pages = [as([['a1', 'A'], ['b2', 'B']], 4), as([['a1', 'A'], ['b2', 'B']], 4), as([['c3', 'C'], ['d4', 'D']], 4)];
  const jobs = await withFetch(async (url) => html(pages[Math.min(Number(new URL(url).searchParams.get('pge') || 1), 3) - 1]), () => providers.applicantstack.fetch('acme', { max_pages: 5 }));
  assert.deepEqual(jobs.map((j) => j.title), ['A', 'B', 'C', 'D']);
});

test('applicantstack: a source that repeats one page forever stops after two duplicate-only pages', async () => {
  let n = 0;
  const jobs = await withFetch(async () => { n++; return html(as([['a1', 'A'], ['b2', 'B']], 99)); }, () => providers.applicantstack.fetch('acme', { max_pages: 30 }));
  assert.equal(jobs.length, 2);
  assert.ok(n <= 3, `requests=${n}`);
});

test('applicantstack: detail links without the data-table is a markup change, not an empty board', async () => {
  await assert.rejects(withFetch(async () => html(`<html><link href="https://${HOST}/links/x.css"><a href="/x/detail/a1">A</a></html>`), () => providers.applicantstack.fetch('acme', {})), /no data-table/);
  const empty = await withFetch(async () => html(`<html><link href="https://${HOST}/links/x.css"><p>No openings</p></html>`), () => providers.applicantstack.fetch('acme', {}));
  assert.deepEqual(empty, []);
});

test('taleobe: one duplicate-only page does not hide the postings after it', async () => {
  const BOARD = 'https://lde.tbe.taleo.net/lde01/ats/careers/v2/searchResults?org=SONACA&cws=38';
  const p1 = fx('taleobe-page1.html'); const p2 = fx('taleobe-page2.html');
  let n = 0;
  const jobs = await withFetch(async (url) => {
    n++;
    const u = String(url);
    if (u.includes('org=SONACA')) return html(p1, 200, { 'set-cookie': 'JSESSIONID=s1; Path=/' });
    if (u.includes('rowFrom=10')) return html(p1);       // overlap: a full page of rows we already hold
    if (u.includes('rowFrom=20')) return html(p2);       // then the rest
    return html(p2);
  }, () => providers.taleobe.fetch(BOARD, {}));
  assert.equal(jobs.length, 12);
  assert.ok(n >= 3);
});

test('reachmee: a job table without <tbody> is read', () => {
  const flat = fx('reachmee-list.html').replace(/<\/?tbody[^>]*>/gi, '');
  assert.ok(reachmeeRows(flat, 'https://web103.reachmee.com').length > 0);
  assert.equal(reachmeeRows(fx('reachmee-list.html'), 'https://web103.reachmee.com').length, reachmeeRows(flat, 'https://web103.reachmee.com').length);
});

test('tenstreet: posting links but no readable card throws; a carrier page without links is empty', async () => {
  const page = (inner) => `<html><span id="carrier_detail_company_name">Acme Freight</span>${inner}</html>`;
  await assert.rejects(withFetch(async () => html(page('<a href="/share_app_show_active_jobs.php?active_job_id=10&company_id=99">OTR</a>')), () => providers.tenstreet.fetch('99', {})), /no card could be read/);
  assert.deepEqual(await withFetch(async () => html(page('<td>Open Jobs</td>')), () => providers.tenstreet.fetch('99', {})), []);
});

test('yobber: the Supabase host must be complete', () => {
  const key = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  assert.equal(yobberSupabaseFromBundle(`"https://abcdefghij.supabase.co.evil.example" "${key}"`), null);
  assert.deepEqual(yobberSupabaseFromBundle(`"https://abcdefghij.supabase.co/rest/v1" "${key}"`), { url: 'https://abcdefghij.supabase.co', key });
});

test('verismo: single-quoted ad hrefs are read', () => {
  const jobs = verismoParseList(`<table><tr><td><a href='/jobs/ad/aaaa1111'>Quoted Role</a></td><td>Sweden</td></tr></table>`, 'https://acme.verismo.hr');
  assert.deepEqual(jobs.map((j) => j.url), ['https://acme.verismo.hr/jobs/ad/aaaa1111']);
});

test('jobylon_embed: a non-array container throws, an empty array is an empty board', () => {
  assert.throws(() => parseJobylonEmbed("<script>JBL.embed_v2['jobs'] = null;</script>"), /not an array assignment/);
  assert.deepEqual(parseJobylonEmbed("<script>\n JBL.embed_v2['jobs'] = [\n];</script>"), []);
});

test('recman: a 200 page without a JobPosting payload marks the board partial', async () => {
  const sitemap = '<urlset><url><loc>https://acme.recman.io/job/2</loc></url><url><loc>https://acme.recman.io/job/1</loc></url></urlset>';
  const good = fx('fw-nordic-c-recman-job.html');
  const jobs = await withFetch(async (url) => {
    const u = String(url);
    if (u.endsWith('/sitemap.xml')) return new Response(sitemap, { status: 200 });
    return html(u.endsWith('/job/1') ? good : '<html><body>no structured data</body></html>');
  }, () => providers.recman.fetch('acme.recman.io', {}));
  assert.equal(jobs.length, 1);
  assert.equal(jobs.partial?.failed, 1);
});

test('taleobe: a source repeating one page forever still ends the walk (copies of the same page count)', async () => {
  const BOARD = 'https://lde.tbe.taleo.net/lde01/ats/careers/v2/searchResults?org=SONACA&cws=38';
  const p1 = fx('taleobe-page1.html'); const p2 = fx('taleobe-page2.html');
  let n = 0;
  const jobs = await withFetch(async (url) => {
    n++;
    const u = String(url);
    if (u.includes('org=SONACA')) return html(p1, 200, { 'set-cookie': 'JSESSIONID=s1; Path=/' });
    return html(p1);                       // the source repeats page 1 forever: copies of one page end the walk
  }, () => providers.taleobe.fetch(BOARD, {}));
  assert.ok(jobs.length > 0 && n <= 4, `n=${n}`);
});

test('jobylon_embed: an unterminated job array throws', () => {
  assert.throws(() => parseJobylonEmbed("<script>JBL.embed_v2['jobs'] = [\n</script>"), /never closed/);
});
