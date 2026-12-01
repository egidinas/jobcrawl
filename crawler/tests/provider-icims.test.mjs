// iCIMS provider (1 Dec 2026: the breaker opened on icims, "unexpected answer (no iCIMS page markup)" [PARSE]). Cause: not a markup change
// and no bot wall: three tenants (Expleo, SYSTRA, the Viasat employee portal) now answer 200 with only a script that forwards the browser
// to the employer's own careers site, for a browser user agent too. Such a tenant is a stale entry (CONFIG, which the breaker ignores),
// named with its target; the other tenants read as before. Fixture: SYSTRA's real answer of that day. No network: fetch is stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providers } from '../providers.mjs';
import { classifyError } from '../resilience.mjs';

const FORWARD = readFileSync(new URL('./fixtures/icims-forward-portal.html', import.meta.url), 'utf8');
const card = (id, title, loc) => `<li class="iCIMS_JobCardItem"><div class="col-xs-12 title"><a href="https://careers-x.icims.com/jobs/${id}/${title.toLowerCase().replace(/\W+/g, '-')}/job?in_iframe=1" class="iCIMS_Anchor"><h3>${title}</h3></a></div>
<div class="col-xs-6 header left"><span class="sr-only field-label">Job Locations</span> <span>${loc}</span></div></li>`;
const listing = (cards) => `<html><head><link href="https://cdn.icims.com/x.css"></head><body><div class="iCIMS_JobsTable">Page 1 of 1
<ul>${cards.join('\n')}</ul></div></body></html>`;

async function withAnswer(body, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html;charset=UTF-8' } });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('icims: a portal that only forwards to another site is a stale entry (CONFIG, names the target), never PARSE', async () => {
  await withAnswer(FORWARD, async () => {
    const err = await providers.icims.fetch('careers-systra.icims.com').then(() => null, (e) => e);
    assert.ok(err, 'a forwarding portal is a failure, never "0 jobs"');
    assert.match(err.message, /forwards to https:\/\/www\.systra\.com\/en\/join-us\//);
    assert.equal(classifyError(err).cls, 'CONFIG', 'the breaker ignores CONFIG: one moved tenant does not switch off iCIMS');
  });
});

test('icims: a normal listing reads as before (title, url without in_iframe, place)', async () => {
  await withAnswer(listing([card(85335, 'Sr Finance Manager', 'IN-Mumbai'), card(5245, 'Systems Engineer', 'US-VA-McLean')]), async () => {
    const jobs = await providers.icims.fetch('careers-x.icims.com');
    assert.deepEqual(jobs.map((j) => j.title), ['Sr Finance Manager', 'Systems Engineer']);
    assert.equal(jobs[0].url, 'https://careers-x.icims.com/jobs/85335/sr-finance-manager/job');
    assert.equal(jobs[1].location, 'VA, McLean');
  });
});

test('icims: an answer with neither the markup nor a forward is still PARSE', async () => {
  await withAnswer('<html><body>Service temporarily unavailable</body></html>', async () => {
    const err = await providers.icims.fetch('careers-x.icims.com').then(() => null, (e) => e);
    assert.match(err.message, /no iCIMS page markup/);
    assert.equal(classifyError(err).cls, 'PARSE');
  });
});
