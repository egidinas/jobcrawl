// Provider quick wins (2026-12-11): oraclecloud pagination past the old 600-row cap + description
// extraction, ashby includeCompensation, successfactors *.jobs.hr.cloud.sap detection, and the
// smartrecruiters empty-page stop. No network: fetch is stubbed, all names fictional.
// Run: node --test crawler/tests/provider-quick-wins.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providers } from '../providers.mjs';

async function withFetch(fn, handler) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return handler(new URL(String(url)));
  };
  try { return await fn(asked); } finally { globalThis.fetch = real; }
}
const jsonRes = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('oraclecloud: defined once, walks past the old offset-400 cap to the stated total', async () => {
  const src = readFileSync(new URL('../providers.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal([...src.matchAll(/^ {2}oraclecloud: \{/gm)].length, 1);
  const total = 650;
  await withFetch(async (asked) => {
    const jobs = await providers.oraclecloud.fetch('https://tenant-x.fa.ocs.oraclecloud.com|Aerospace', {});
    assert.equal(jobs.length, total);
    const offsets = asked.map((u) => Number(new URL(u).searchParams.get('finder')?.match(/offset=(\d+)/)?.[1] ?? -1));
    assert.deepEqual(offsets, [0, 200, 400, 600]);
    assert.ok(jobs.every((j) => j.title && j.url.includes('/requisitions/preview/')));
  }, (u) => {
    const offset = Number(u.searchParams.get('finder')?.match(/offset=(\d+)/)?.[1] ?? 0);
    const n = Math.max(0, Math.min(200, total - offset));
    const requisitionList = Array.from({ length: n }, (_, i) => ({
      Id: String(offset + i), Title: `Role ${offset + i}`, PrimaryLocation: 'Brno', PostedDate: '2026-12-01',
    }));
    return jsonRes({ items: [{ TotalJobsCount: total, requisitionList }] });
  });
});

test('oraclecloud: description comes from the details resource', async () => {
  const job = { url: 'https://tenant-x.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/Aerospace/requisitions/preview/42/' };
  await withFetch(async () => {
    const text = await providers.oraclecloud.fetchDescription(job, 'https://tenant-x.fa.ocs.oraclecloud.com|Aerospace');
    assert.equal(text, 'Build things');
  }, (u) => {
    assert.ok(u.pathname.includes('recruitingCEJobRequisitionDetails'), u.pathname);
    return jsonRes({ items: [{ ExternalDescriptionStr: '<p>Build things</p>' }] });
  });
});

test('ashby: asks for compensation and preserves it; absent compensation stays empty', async () => {
  const payload = { jobs: [
    { title: 'Eng', jobUrl: 'https://jobs.ashbyhq.com/acme/1', location: 'Berlin', publishedAt: '2026-12-01', descriptionPlain: 'd1', compensation: { compensationTierSummary: '$100k-$120k' } },
    { title: 'Sci', jobUrl: 'https://jobs.ashbyhq.com/acme/2', location: 'Paris', publishedAt: '2026-12-01', descriptionPlain: 'd2', compensation: { scrapeableCompensationSalarySummary: 'EUR 50k' } },
    { title: 'Ops', jobUrl: 'https://jobs.ashbyhq.com/acme/3', location: 'Rome', publishedAt: '2026-12-01', descriptionPlain: 'd3' },
  ] };
  await withFetch(async (asked) => {
    const jobs = await providers.ashby.fetch('acme');
    assert.equal(new URL(asked[0]).searchParams.get('includeCompensation'), 'true');
    assert.equal(jobs[0].compensation, '$100k-$120k');
    assert.equal(jobs[1].compensation, 'EUR 50k');
    assert.equal(jobs[2].compensation, '');
  }, () => jsonRes(payload));
});

test('successfactors: detects anchored *.jobs.hr.cloud.sap tenants only', () => {
  const d = providers.successfactors.detect;
  assert.equal(d('https://acme.jobs.hr.cloud.sap/careers'), 'acme.jobs.hr.cloud.sap');
  assert.equal(d('https://acme.jobs.hr.cloud.sap/jobs'), 'acme.jobs.hr.cloud.sap');
  assert.equal(d('https://acme.jobs.hr.cloud.sap/job/Engineer-Remote/1234567'), 'acme.jobs.hr.cloud.sap');
  assert.equal(d('https://jobs.hr.cloud.sap/'), null);
  assert.equal(d('https://evil-jobs.hr.cloud.sap.example.com/'), null);
});

test('smartrecruiters: empty page stops the walk (regression guard for the lifted cap)', async () => {
  await withFetch(async (asked) => {
    const jobs = await providers.smartrecruiters.fetch('acme');
    assert.equal(jobs.length, 100);
    assert.equal(asked.length, 2);
  }, (u) => {
    const offset = Number(u.searchParams.get('offset') ?? 0);
    const content = offset === 0
      ? Array.from({ length: 100 }, (_, i) => ({ id: String(i), name: `Role ${i}`, location: { city: 'Stuttgart', country: 'de' } }))
      : [];
    return jsonRes({ totalFound: 10000, content });
  });
});
