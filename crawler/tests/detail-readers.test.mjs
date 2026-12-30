import test from 'node:test';
import assert from 'node:assert/strict';
import { providers, pageDescription, workdaySiteDetailUrl } from '../providers.mjs';
import { PostingClosedError } from '../resilience.mjs';

const long = 'Develop radio modules. '.repeat(20);
async function answered(body, status, fn) {
  const real = globalThis.fetch, seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return { ok: status < 400, status, url: String(u), headers: new Headers(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body }; };
  try { return [await fn(), seen]; } finally { globalThis.fetch = real; }
}

test('bamboohr: the whole description, not the opening sentence', async () => {
  const [t, seen] = await answered({ result: { jobOpening: { description: `<p>${long}</p>` } } }, 200, () => providers.bamboohr.fetchDescription({ url: 'https://x.bamboohr.com/careers/427' }));
  assert.ok(t.length > 400); assert.equal(seen[0], 'https://x.bamboohr.com/careers/427/detail');
});
test('onlyfy: the longest description tag', async () => {
  const [t] = await answered(`<meta name="description" content="Short"/><meta property="og:description" content="R&amp;D ${long}"/>`, 200, () => providers.onlyfy.fetchDescription({ url: 'https://x.onlyfy.jobs/job/1' }));
  assert.ok(t.startsWith('R&D') && t.length > 400);
});
test('avature: the fields without the recruiter; a gone page is closed', async () => {
  const f = (l, v) => `<div class="article__content__view__field a"><div class="article__content__view__field__label">${l}</div><div class="article__content__view__field__value">${v}</div></div>`;
  const [t] = await answered(`<main><article>${f('Career level', 'Professionals')}${f('Lead Recruiter', 'Doe, Jo')}${f('Your tasks', `<ul><li>${long}</li></ul>`)}</article></main><footer>Imprint</footer>`, 200, () => providers.avature.fetchDescription({ url: 'https://jobs.rohde-schwarz.com/en_US/careers/JobDetail/a/1' }));
  assert.ok(t.includes('Career level: Professionals') && t.includes('Develop radio') && !t.includes('Doe') && !t.includes('Imprint'), t.slice(0, 200));
  await assert.rejects(answered('', 404, () => providers.avature.fetchDescription({ url: 'https://jobs.rohde-schwarz.com/x' })), PostingClosedError);
});
test('workday on its shared host', async () => {
  const u = 'https://wd3.myworkdaysite.com/recruiting/magna/Magna/job/Graz/Engineer_R00274158';
  assert.equal(workdaySiteDetailUrl(u), 'https://wd3.myworkdaysite.com/wday/cxs/magna/Magna/job/Graz/Engineer_R00274158'); assert.equal(workdaySiteDetailUrl('https://example.org/job/1'), '');
  const [t] = await answered({ jobPostingInfo: { jobDescription: `<p>${long}</p>` } }, 200, () => pageDescription({ url: u })); assert.ok(t.length > 400);
});
