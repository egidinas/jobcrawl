import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fwNordicBProviders, talentlinkDetect, doverSlugDetect, jobylonEmbedDetect, mapTalentlinkJob, parseTalentlinkCriteria, parseTalentlinkPage,
  mapDoverJob, parseJobylonEmbed, parseJobylonDate,
} from '../providers-fw-nordic-b.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/fw-nordic-b-${n}`, import.meta.url), 'utf8');
const SITE = 'Q4GFK026203F3VBQB7VV4F6SL';

test('registry shape', () => {
  assert.deepEqual(Object.keys(fwNordicBProviders).sort(), ['dover_slug', 'jobylon_embed', 'talentlink']);
  for (const p of Object.values(fwNordicBProviders)) { assert.equal(typeof p.detect, 'function'); assert.equal(typeof p.fetch, 'function'); }
});

test('talentlink detect', () => {
  assert.equal(talentlinkDetect(`https://emea3.recruitmentplatform.com/syndicated/private/syd_apply.cfm?id=${SITE}&nPostingTargetID=25`), `emea3.recruitmentplatform.com|${SITE}`);
  assert.equal(talentlinkDetect(`https://emea3.recruitmentplatform.com/apply-app/pages/application-form?jobId=${SITE}-12843&langCode=en_GB`), `emea3.recruitmentplatform.com|${SITE}`);
  assert.equal(talentlinkDetect('https://acme.recruitmentplatform.com/FO/index.html'), 'https://acme.recruitmentplatform.com/FO/index.html');
  assert.equal(talentlinkDetect('https://emea3.recruitmentplatform.com/'), null);
  assert.equal(talentlinkDetect('https://emea3.recruitmentplatform.com/syndicated/lay/jsoutputinitrapido.cfm'), null);
  assert.equal(talentlinkDetect('https://emea3.recruitmentplatform.com/fo/rest/config'), null);
  assert.equal(talentlinkDetect('https://evilrecruitmentplatform.com/FO/index.html'), null);
  assert.equal(talentlinkDetect('https://www.coesia.com/en/careers'), null);
  assert.equal(talentlinkDetect('not a url'), null);
});

test('talentlink page parsing', () => {
  const html = '<div data-lumesse-fo-host="emea3.recruitmentplatform.com" data-lumesse-site-tech-id="ABCDE0123456789ABCDEFGHIJ"></div>';
  assert.deepEqual(parseTalentlinkPage(html), { foHost: 'emea3.recruitmentplatform.com', siteId: 'ABCDE0123456789ABCDEFGHIJ' });
  const wcag = '<x data-talentlink-fo-host="https://emea3.recruitmentplatform.com" data-talentlink-fo-site-tech-id="ABCDE0123456789ABCDEFGHIJ">';
  assert.equal(parseTalentlinkPage(wcag).foHost, 'emea3.recruitmentplatform.com');
  assert.throws(() => parseTalentlinkPage('<html></html>'), /no FO widget/);
  assert.throws(() => parseTalentlinkPage('<x data-lumesse-fo-host="evil.example.com" data-lumesse-site-tech-id="ABCDE0123456789ABCDEFGHIJ">'), /unexpected/);
});

test('talentlink job mapping', () => {
  const crit = parseTalentlinkCriteria(JSON.parse(fx('talentlink-criteria.json')));
  assert.ok(crit.department.size >= 1 && crit.company.size >= 1);
  const rows = JSON.parse(fx('talentlink-jobs.json')).jobs;
  const j = mapTalentlinkJob(rows[0], { foHost: 'emea3.recruitmentplatform.com', siteId: SITE, fields: crit });
  assert.equal(j.title, 'Finance Manager');
  assert.equal(j.externalId, '12843');
  assert.equal(j.requisitionId, 'CGS13629');
  assert.match(j.location, /Maple Grove/);
  assert.match(j.location, /United States/);
  assert.match(j.url, /^https:\/\/emea3\.recruitmentplatform\.com\/apply-app\/.*jobId=Q4GFK/);
  assert.equal(j.department, 'FINANCE');
  assert.equal(j.company, 'MGS');
  const d = mapTalentlinkJob(rows[0], { foHost: 'emea3.recruitmentplatform.com', siteId: SITE, detailBase: 'https://x.recruitmentplatform.com/FO/details.html' });
  assert.equal(d.url, 'https://x.recruitmentplatform.com/FO/details.html?jobId=12843');
  assert.equal(mapTalentlinkJob({ id: 1, jobFields: {} }, { foHost: 'a', siteId: 'b' }), null);
});

test('dover_slug detect', () => {
  assert.equal(doverSlugDetect('https://jobs.dover.com/avigna'), 'avigna');
  assert.equal(doverSlugDetect('https://jobs.dover.com/Avigna/'), 'avigna');
  assert.equal(doverSlugDetect('https://app.dover.com/jobs/avigna'), 'avigna');
  assert.equal(doverSlugDetect('https://jobs.dover.com/'), null);
  assert.equal(doverSlugDetect('https://jobs.dover.com/sitemap.xml'), null);
  assert.equal(doverSlugDetect('https://jobs.dover.com/api/v1/x'), null);
  assert.equal(doverSlugDetect('https://app.dover.com/Acme/careers/0e1a2b3c-0000-4000-8000-000000000000'), null); // the existing `dover` provider's form
  assert.equal(doverSlugDetect('https://example.com/avigna'), null);
});

test('dover job mapping', () => {
  const rows = JSON.parse(fx('dover-jobs.json')).results;
  const jobs = rows.map((r) => mapDoverJob(r, { company: 'Avigna' })).filter(Boolean);
  assert.equal(jobs.length, 2); // the sample row is dropped
  assert.equal(jobs[0].title, 'SAP VIM Consultant');
  assert.equal(jobs[0].location, 'Stockholm, Sweden');
  assert.equal(jobs[0].url, 'https://app.dover.com/apply/Avigna/acdb2952-7b81-416c-9674-7eff73bc4595');
  assert.equal(jobs[1].location, 'Remote (International)');
});

test('jobylon_embed detect', () => {
  assert.equal(jobylonEmbedDetect('https://cdn.jobylon.com/jobs/companies/3156/embed/v2/?target=jobylon-jobs-widget&page_size=10'), 'companies/3156');
  assert.equal(jobylonEmbedDetect('https://cdn.jobylon.com/jobs/company-groups/301/embed/v2/'), 'company-groups/301');
  assert.equal(jobylonEmbedDetect('//cdn.jobylon.com/jobs/company-groups/304/embed/v2/'), null); // scheme-less: the caller resolves first
  assert.equal(jobylonEmbedDetect('https://emp.jobylon.com/companies/3156/'), 'companies/3156');
  assert.equal(jobylonEmbedDetect('https://emp.jobylon.com/jobs/401166-swede-ship-vikarie/'), null);
  assert.equal(jobylonEmbedDetect('https://cdn.jobylon.com/js/embed.js'), null);
  assert.equal(jobylonEmbedDetect('https://example.com/jobs/companies/3156/embed/v2/'), null);
});

test('jobylon_embed parsing', () => {
  const jobs = parseJobylonEmbed(fx('jobylon-embed.html'));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Vikarie till Lokalvård & Trivsel');
  assert.equal(jobs[0].url, 'https://emp.jobylon.com/jobs/401166-swede-ship-vikarie-till-lokalvard-trivsel/');
  assert.equal(jobs[0].location, 'Fagerfjäll');
  assert.equal(jobs[0].department, 'Swede Ship Marine');
  assert.equal(jobs[0].postedAt, '2026-12-02');
  assert.equal(jobs[0].externalId, '401166');
  assert.equal(jobs[1].title, 'Rör- och Maskinmontör till vår fartygsproduktion');
  assert.deepEqual(parseJobylonEmbed(fx('jobylon-empty.html')), []);
  assert.throws(() => parseJobylonEmbed('<html>no widget</html>'), /no job list/);
  assert.equal(parseJobylonDate('3 juni 2025'), '2025-06-03');
  assert.equal(parseJobylonDate(''), '');
});
