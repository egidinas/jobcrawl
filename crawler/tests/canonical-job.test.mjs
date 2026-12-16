// CanonicalJob v1 (crawler/canonical.mjs): identity, location, compensation, classification,
// deadline/website/description/raw rules, backward compatibility, and an offline smoke run of
// normalizeJob across every recorded provider fixture. No network: fetch is stubbed or taped.
// Run: node --test crawler/tests/canonical-job.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeJob, computeGlobalId, parseSalaryRange, sanitizeCompanyWebsite } from '../canonical.mjs';
import { providers } from '../providers.mjs';
import { readFromTape } from '../provider-tape.mjs';
import { hasFixture, loadFixture, FIXTURE_ENV } from '../provider-fixtures.mjs';

const ctx = (over = {}) => ({ atsType: 'example', company: 'Example GmbH', boardUrl: 'https://example.com/careers', fetchedAt: '2026-12-11T00:00:00.000Z', ...over });
const base = (over = {}) => ({ title: 'Embedded Systems Engineer', url: 'https://example.com/jobs/1', location: 'Munich', postedAt: '2026-12-01', ...over });

test('global_id: standard format preserves ats_id case, colons are opaque', () => {
  const a = normalizeJob(base({ id: 'R0136150' }), ctx({ atsType: 'workday' }));
  assert.equal(a.canonical.global_id, 'workday:R0136150');
  const b = normalizeJob(base({ id: 'r0136150' }), ctx({ atsType: 'workday' }));
  assert.notEqual(a.canonical.global_id, b.canonical.global_id);
  const c = normalizeJob(base({ id: 'a:b:c' }), ctx({ atsType: 'workday' }));
  assert.equal(c.canonical.global_id, 'workday:a:b:c');
  assert.equal(c.canonical.ats_id, 'a:b:c');
});

test('global_id: board-scoped providers embed the board host (taleo org, jobvite company)', () => {
  const icims = normalizeJob(base({ id: '123', url: 'https://acme.icims.com/jobs/123/Engineer/job' }), ctx({ atsType: 'icims' }));
  assert.equal(icims.canonical.global_id, 'icims:acme.icims.com:123');
  const taleo = normalizeJob(base({ id: 'X1', url: 'https://phe01.tbe.taleo.net/phe01/ats/careers/v2/viewRequisition?org=UH9&cws=41' }), ctx({ atsType: 'taleo' }));
  assert.equal(taleo.canonical.global_id, 'taleo:phe01.tbe.taleo.net/UH9:X1');
  const jobvite = normalizeJob(base({ id: '123', url: 'https://jobs.jobvite.com/acme/careers/123' }), ctx({ atsType: 'jobvite' }));
  assert.equal(jobvite.canonical.global_id, 'jobvite:jobs.jobvite.com/acme:123');
  assert.equal(computeGlobalId('workday', 'R1', {}), 'workday:R1');
});

test('global_id: invalid ats_id falls back to a UUID and logs, never throws', () => {
  const errs = [];
  const logger = { error: (x) => errs.push(x) };
  for (const bad of ['', '   ', 'bad\nid', 'bad\0id', null]) {
    const j = normalizeJob(base({ id: bad }), ctx({ atsType: 'workday', logger }));
    assert.match(j.canonical.global_id, /^workday:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(j.canonical.ats_id, null);
  }
  assert.equal(errs.length, 5);
  assert.equal(errs[0].event, 'canonical.ats_id.invalid');
});

test('is_remote tri-state and workplace_type enum', () => {
  assert.equal(normalizeJob(base(), ctx()).canonical.is_remote, null);                       // never false without a flag
  assert.equal(normalizeJob(base({ title: 'Remote Embedded Systems Engineer' }), ctx()).canonical.is_remote, true);
  assert.equal(normalizeJob(base({ meta: { remote: false } }), ctx()).canonical.is_remote, false);  // explicit false preserved
  assert.equal(normalizeJob(base({ meta: { workplace: 'Hybrid' } }), ctx()).canonical.workplace_type, 'hybrid');
  assert.equal(normalizeJob(base({ meta: { hybrid: true } }), ctx()).canonical.workplace_type, 'hybrid');
  assert.equal(normalizeJob(base({ workplaceType: 'Remote' }), ctx()).canonical.workplace_type, 'remote');
  assert.equal(normalizeJob(base({ meta: { workplace: 'onsite_or_remote' } }), ctx()).canonical.workplace_type, 'onsite_or_remote');
  assert.equal(normalizeJob(base({ orgMeta: { work_mode: 'onsite' } }), ctx()).canonical.workplace_type, 'onsite');
  assert.equal(normalizeJob(base(), ctx()).canonical.workplace_type, null);
});

test('employment_type normalization keeps the verbatim commitment; workload parsing', () => {
  const a = normalizeJob(base({ meta: { employment: 'Vollzeit, 38 h/Woche' } }), ctx());
  assert.equal(a.canonical.employment_type, 'FULL_TIME');
  assert.equal(a.canonical.commitment, 'Vollzeit, 38 h/Woche');
  assert.equal(normalizeJob(base({ employmentType: 'Werkstudent' }), ctx()).canonical.employment_type, 'INTERN');
  assert.equal(normalizeJob(base({ meta: { contract: 'CDI' } }), ctx()).canonical.employment_type, 'FULL_TIME');
  assert.equal(normalizeJob(base({ meta: { employment: 'Teilzeit' } }), ctx()).canonical.employment_type, 'PART_TIME');
  assert.equal(normalizeJob(base({ meta: { employment: 'Freelance' } }), ctx()).canonical.employment_type, 'CONTRACT');
  assert.equal(normalizeJob(base({ meta: { employment: 'Befristet' } }), ctx()).canonical.employment_type, 'TEMPORARY');
  assert.deepEqual(normalizeJob(base({ meta: { workloadPercentages: { values: [80, 100] } } }), ctx()).canonical.workload_percentages, { values: [80, 100] });
  assert.deepEqual(normalizeJob(base({ meta: { employment: '80-100%' } }), ctx()).canonical.workload_percentages, { minimum: 80, maximum: 100 });
  assert.deepEqual(normalizeJob(base({ meta: { employment: '80%' } }), ctx()).canonical.workload_percentages, { values: [80] });
});

test('salary parsing: European formats, k-suffix, up-to, untyped text, explicit zero preserved', () => {
  const a = normalizeJob(base({ compensation: '45.000 € / Jahr' }), ctx()).canonical;
  assert.equal(a.salary_currency, 'EUR'); assert.equal(a.salary_period, 'YEAR');
  assert.equal(a.salary_min, 45000); assert.equal(a.salary_max, 45000); assert.equal(a.salary_summary, '45.000 € / Jahr');
  const b = normalizeJob(base({ compensation: '$120K – $160K' }), ctx()).canonical;
  assert.equal(b.salary_currency, 'USD'); assert.equal(b.salary_period, 'YEAR');
  assert.equal(b.salary_min, 120000); assert.equal(b.salary_max, 160000);
  const c = normalizeJob(base({ compensation: 'up to £80k' }), ctx()).canonical;
  assert.equal(c.salary_currency, 'GBP'); assert.equal(c.salary_min, null); assert.equal(c.salary_max, 80000);
  const d = normalizeJob(base({ compensation: 'Competitive salary' }), ctx()).canonical;
  assert.equal(d.salary_currency, null); assert.equal(d.salary_min, null); assert.equal(d.salary_summary, 'Competitive salary');
  const e = normalizeJob(base({ meta: { pay_min: 0, pay_max: 90000, pay_interval: 'Per Year' } }), ctx()).canonical;
  assert.equal(e.salary_min, 0);
  assert.equal(e.compensation_components[0].minimum, 0);
  assert.equal(e.compensation_components[0].maximum, 90000);
  assert.equal(parseSalaryRange('30.000 € / Monat').period, 'MONTH');
});

test('application_deadline: preserved formats, never inferred from posted_at', () => {
  assert.equal(normalizeJob(base({ validThrough: '2026-12-31' }), ctx()).canonical.application_deadline, '2026-12-31');
  assert.equal(normalizeJob(base({ validThrough: '2026-12-31T10:00:00+01:00' }), ctx()).canonical.application_deadline, '2026-12-31T09:00:00.000Z');
  const none = normalizeJob(base({ postedAt: '2026-01-01' }), ctx()).canonical;
  assert.equal(none.application_deadline, null);
  assert.equal(none.posted_at, '2026-01-01T00:00:00.000Z');
});

test('is_stale + country_iso: 365-day rule against the snapshot reference, UK reads GB', () => {
  const ref = { snapshotAt: '2026-12-14T00:00:00.000Z' };
  assert.equal(normalizeJob(base({ postedAt: '2025-01-01' }), ctx(ref)).canonical.is_stale, true);
  assert.equal(normalizeJob(base({ postedAt: '2026-06-01' }), ctx(ref)).canonical.is_stale, false);
  assert.equal(normalizeJob(base({ postedAt: '2025-12-14' }), ctx(ref)).canonical.is_stale, false, 'exactly 365 days is not more than 365');
  assert.equal(normalizeJob(base({ postedAt: undefined }), ctx(ref)).canonical.is_stale, null, 'no posted_at, no verdict');
  assert.equal(normalizeJob(base({ postedAt: '2020-01-01' }), ctx({ fetchedAt: undefined })).canonical.is_stale, null, 'no reference, no verdict (never guessed)');
  const uk = normalizeJob(base({ meta: { country: 'UK' } }), ctx()).canonical;
  assert.equal(uk.country_iso, 'GB');
  assert.equal(uk.region, 'Europe');
  const loc = normalizeJob(base({ locations: [{ label: 'London', city: 'London', country_iso: 'UK' }] }), ctx()).canonical;
  assert.equal(loc.locations[0].country_iso, 'GB');
  assert.equal(loc.country_iso, 'GB');
});

test('enrichment.clearance: a source-stated clearance hint rides through, unstated stays null', () => {
  for (const [hint, expected] of [
    [' SÜ2 ', ['SÜ2']], ['Secret', ['Secret']], [[' SÜ2 ', '', null, 'Secret'], ['SÜ2', 'Secret']],
    [{ stated: true, level: ' SÜ3 ', basis: 'fallback' }, ['SÜ3']], [{ basis: 'Secret' }, ['Secret']],
    [{ stated: true }, ['clearance_stated']], [{ stated: false, level: 'Secret' }, null],
    [[], null], [[' ', null, {}], null], [' ', null], [{}, null], [null, null],
  ]) {
    const job = normalizeJob(base({ meta: { clearance: hint } }), ctx());
    assert.deepEqual(job.canonical.enrichment.clearance, expected);
    assert.deepEqual(job.meta.clearance, hint);
  }
  const c = normalizeJob(base({ meta: { clearance: 'SÜ2' } }), ctx()).canonical;
  assert.equal(c.raw?.clearance, undefined, 'consumed into enrichment, not duplicated in raw');
  assert.equal(normalizeJob(base(), ctx()).canonical.enrichment.clearance, null);
});

test('company_website sanitizer: fragment/scheme handled, ATS/social/shortener/IP dropped', () => {
  assert.equal(sanitizeCompanyWebsite('example.com/jobs#apply'), 'https://example.com/jobs');
  assert.equal(sanitizeCompanyWebsite('https://www.linkedin.com/company/x'), null);
  assert.equal(sanitizeCompanyWebsite('https://acme.greenhouse.io/jobs'), null);
  assert.equal(sanitizeCompanyWebsite('http://1.2.3.4/x'), null);
  assert.equal(sanitizeCompanyWebsite('https://bit.ly/abc'), null);
  assert.equal(normalizeJob(base({ companyWebsite: 'https://example.com/about#team' }), ctx()).canonical.company_website, 'https://example.com/about');
});

test('description 10 kB cap, raw 5 kB cap, backward compatibility, enrichment defaults', () => {
  const raw = base({
    title: 'T', department: 'Eng', compensation: 'EUR 60k',
    description: `<p>${'x'.repeat(20000)}</p>`,
    meta: { employment: 'Full-time', custom_keep: 'v', huge: 'y'.repeat(9000), description: '<p>meta desc</p>' },
  });
  const j = normalizeJob(raw, ctx());
  assert.ok(Buffer.byteLength(j.canonical.description, 'utf8') <= 10240);
  assert.ok(Buffer.byteLength(JSON.stringify(j.canonical.raw), 'utf8') <= 5120);
  assert.equal(j.canonical.raw.custom_keep, 'v');
  assert.equal(j.title, raw.title);                       // originals verbatim
  assert.equal(j.compensation, raw.compensation);
  assert.deepEqual(j.meta, raw.meta);
  assert.equal(j.canonical.employment_type, 'FULL_TIME');
  assert.deepEqual(j.canonical.enrichment, {
    employer_scope: null, posting_scope: null, board: null, fn: null, f2: null, lv: null,
    isco_08: null, nace_rev21: null, sen_band: null, clearance: null, skill_grounding: null, rejected_candidates: null,
  });
});

async function withEnv(id, fn) {
  const env = FIXTURE_ENV[id] ?? {}, old = {};
  for (const [k, v] of Object.entries(env)) { old[k] = process.env[k]; process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('smoke: every recorded provider fixture normalizes without exception with valid identity fields', async () => {
  let providersChecked = 0, itemsChecked = 0;
  for (const id of Object.keys(providers)) {
    if (!hasFixture(id)) continue;
    const tape = loadFixture(id);
    const run = await withEnv(id, () => readFromTape(tape));
    assert.equal(run.ok, true, `${id}: tape read ok (${run.error?.detail ?? ''})`);
    assert.ok(run.items.length >= 1, `${id}: at least one item`);
    for (const item of run.items) {
      itemsChecked++;
      // PR A is additive: readBoard does not attach canonical yet, so normalize here (wiring is a separate PR).
      const c = normalizeJob(item, { atsType: id, company: tape.entry?.name, boardUrl: tape.entry?.careers_url, fetchedAt: '2026-12-11T00:00:00.000Z' }).canonical;
      assert.ok(c, `${id}: canonical built`);
      assert.equal(typeof c.global_id, 'string'); assert.ok(c.global_id.length > 0);
      assert.ok(c.global_id.startsWith(`${id}:`) || c.global_id.startsWith('successfactors:') || c.global_id.includes(':'), `${id}: ${c.global_id}`);
      assert.equal(c.ats_type, id);
      assert.ok(c.url && c.url === String(item.url).trim(), `${id}: url`);
      assert.ok(c.title && c.title === item.title, `${id}: title`);
      assert.ok(typeof c.company === 'string' && c.company.length > 0, `${id}: company from entry context`);
      assert.equal(c.enrichment.employer_scope, null);
      assert.equal(c.enrichment.fn, null);
      assert.equal(c.uuid, null);
      assert.doesNotThrow(() => normalizeJob(item, { atsType: id, company: tape.entry?.name, boardUrl: tape.entry?.careers_url, fetchedAt: '2026-12-11T00:00:00.000Z' }));
    }
    providersChecked++;
  }
  assert.ok(providersChecked >= 80, `providers checked ${providersChecked}`);
  assert.ok(itemsChecked >= 100, `items checked ${itemsChecked}`);
});
