// Descriptions that the list call of a source does not carry: the Oracle Recruiting Cloud detail call, the UKG Pro (UltiPro) detail
// page, and the helpers that write a fetched text into the description store (crawler/jdclean.mjs). Invented texts only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { oracleDetailUrl, oracleDescriptionOf, ultiproDescriptionOf, pageDescriptionOf, zohoDescriptionOf, resetAdpItemIdCache, providers } from '../providers.mjs';
import { taleoDescriptionOf } from '../providers-extra.mjs';
import { jdBody, jdHeader, jdDocument, clipDescription, stripContactSection } from '../jdclean.mjs';

test('oraclecloud: the detail call of a posting is built from its URL and the board slug', () => {
  const api = 'https://acme.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22300001%22,siteNumber=CX_1';
  assert.equal(oracleDetailUrl('https://acme.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/requisitions/preview/300001/'), api);
  assert.equal(oracleDetailUrl('https://acme.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/300001/?utm=x'), api);
  // the slug of the board (origin|site) wins over what the URL says
  assert.equal(oracleDetailUrl('https://careers.acme.example/hcmUI/CandidateExperience/de/sites/Other/job/300001', 'https://acme.fa.us2.oraclecloud.com|CX_1'), api);
  assert.equal(oracleDetailUrl('https://acme.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/requisitions'), '', 'a list page has no posting id');
  assert.equal(oracleDetailUrl(''), '');
  assert.equal(typeof providers.oraclecloud.fetchDescription, 'function', 'the crawl and the backfill use the detail call');
});

test('oraclecloud: the answer gives the posting text, then responsibilities and qualifications', () => {
  const json = { items: [{ Id: '300001', Title: 'Thermal Engineer',
    ShortDescriptionStr: 'Thermal design of satellite structures.',
    ExternalDescriptionStr: '<p>You own the thermal design of a satellite platform &amp; its payload.</p><ul><li>Analysis</li><li>Test</li></ul>',
    ExternalResponsibilitiesStr: '<p>Run the thermal balance test campaign.</p>',
    ExternalQualificationsStr: '<p>Degree in aerospace engineering.</p>',
    CorporateDescriptionStr: '<p>About the company.</p>' }] };
  const t = oracleDescriptionOf(json);
  assert.match(t, /^You own the thermal design of a satellite platform & its payload\./);
  assert.match(t, /Analysis[\s\S]*Test/);
  assert.match(t, /\n\nResponsibilities\nRun the thermal balance test campaign\.\n\nQualifications\nDegree in aerospace engineering\.$/);
  assert.ok(!t.includes('<') && !t.includes('About the company'));
  // only the short description is filled
  assert.equal(oracleDescriptionOf({ items: [{ ShortDescriptionStr: '<b>Short</b> text.' }] }), 'Short text.');
  // not found, an error answer, nothing
  assert.equal(oracleDescriptionOf({ items: [] }), '');
  assert.equal(oracleDescriptionOf({}), '');
  assert.equal(oracleDescriptionOf(null), '');
});

test('ultipro: the posting text is read from the script object of the detail page', () => {
  const posting = '<p>You integrate the avionics of a launch vehicle upper stage.</p><p>Requirements: five years in "space" hardware; C/C++.</p>';
  const detail = { Id: 'a1b2', Title: 'Avionics Engineer', Locations: [{ Id: 'x', Description: 'Plant 2' }], Description: posting, JobCategoryName: 'Engineering' };
  // the page writes the object as JSON with < and > as \u003c and \u003e
  const literal = JSON.stringify(detail).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const html = `<html><head><script>var x = {"Description":"not the posting, it stands before the object"};</script></head><body><div id="Opportunity"></div>`
    + `<script>var opportunity = new US.Opportunity.CandidateOpportunityDetail(${literal});</script></body></html>`;
  assert.ok(!html.includes('<p>You integrate'), 'the fixture carries the text only as an escaped string, like the real page');
  const t = ultiproDescriptionOf(html);
  assert.match(t, /^You integrate the avionics of a launch vehicle upper stage\./);
  assert.match(t, /five years in "space" hardware; C\/C\+\+\.$/);
  assert.ok(!t.includes('<') && !t.includes('Plant 2') && !t.includes('not the posting'));
  assert.equal(pageDescriptionOf(html), '', 'the generic page reader finds nothing on such a page: that is why the provider reads it');
  assert.equal(ultiproDescriptionOf('<html><body>Sign in</body></html>'), '');
  assert.equal(ultiproDescriptionOf(''), '');
  assert.equal(typeof providers.ultipro.fetchDescription, 'function');
});

test('description files: body, header, document layout and the long-text cut', () => {
  const r = { url: 'https://acme.example/jobs/1', company: 'Acme GmbH', title: 'Engineer', location: '', first_seen: '2026-11-02', posted: '' };
  const doc = jdDocument(r, '  The role text.  ');
  assert.equal(doc, '# Engineer\n\n- Company: Acme GmbH\n- Location: ?\n- URL: https://acme.example/jobs/1\n- First seen: 2026-11-02\n\nThe role text.\n');
  assert.equal(jdBody(doc), 'The role text.');
  assert.equal(jdHeader(doc), '# Engineer\n\n- Company: Acme GmbH\n- Location: ?\n- URL: https://acme.example/jobs/1\n- First seen: 2026-11-02');
  assert.equal(jdBody('- a list item first\nand text'), '- a list item first\nand text', 'a text without the header is its own body');
  assert.equal(jdHeader('no header here'), '');
  assert.equal(jdBody('# Engineer\n\n- Company: Acme GmbH\n\n'), '', 'a file with a header only has no text');
  assert.equal(clipDescription('x'.repeat(9000)).length, 9000);
  const cut = clipDescription('a'.repeat(8000) + 'b'.repeat(4000));
  assert.equal(cut.length, 8999);
  assert.ok(cut.startsWith('a'.repeat(7492) + '\n[...]\n') && cut.endsWith('b'.repeat(1500)));
});

test('stripContactSection: the appended contact section and "Contact:" lines go, the role text stays (invented contact data)', () => {
  const role = 'Aufgaben: Auslegung der Nutzlast.\nProfil: Studium der Raumfahrttechnik.';
  const section = 'Application and contact\nApply by e-mail.\nContact: Erika Beispiel, Recruiting, erika.beispiel@example.org, +49 89 000000\nApplication deadline: 2026-12-01';
  assert.equal(stripContactSection(`${role}\n\n${section}`), role);
  assert.equal(stripContactSection(section), '');
  assert.equal(stripContactSection(`${role}\n\nContact: Max Muster, max.muster@example.org`), role);
  assert.equal(stripContactSection(`${role}\n  Application and contact  \nmore`), role);
  const sentence = 'Details on application and contact persons follow.\nContact with customers is part of the role.';
  assert.equal(stripContactSection(sentence), sentence, 'the words inside a sentence are not the heading');
  assert.equal(stripContactSection(null), '');
});

test('pageDescriptionOf: CSOD PascalCase JSON-LD Description strips embedded <style>/<script>', () => {
  const body = 'For permanent employment our spacecraft engineering team in Bremen is looking for a PMO Manager (m/f/d). '.repeat(8);
  const ld = JSON.stringify({
    '@context': 'http://schema.org',
    '@type': 'JobPosting',
    Title: 'PMO Manager (m/f/d)',
    Description: `<!DOCTYPE html><html><head><style>.wrapper { display: flex; color: red; }</style><script>window.x=1;</script></head><body><p>${body}</p></body></html>`,
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const html = `<html><head><script type="application/ld+json">${ld}</script></head><body><div id="root"></div></body></html>`;
  const text = pageDescriptionOf(html);
  assert.ok(text.length >= 600);
  assert.match(text, /PMO Manager \(m\/f\/d\)/);
  assert.ok(!text.includes('display: flex') && !text.includes('window.x'), 'style/script must be stripped');
});

test('pageDescriptionOf: bare itemprop="description" works without itemtype="JobPosting" (SuccessFactors RMK / NUS)', () => {
  const body = 'Support laboratory operations, maintenance, and cleanroom equipment calibration across photonics and MEMS lines. '.repeat(7);
  const html = `<html><body><div class="joblayouttoken"><span xml:lang="en-GB" itemprop="description" class="rtltextaligneligible"><div><h2>Job Description</h2><p>${body}</p></div></span></div></body></html>`;
  const text = pageDescriptionOf(html);
  assert.ok(text.length >= 600);
  assert.match(text, /Job Description/);
  assert.match(text, /cleanroom equipment calibration/);
});

test('pageDescriptionOf: JobPosting JSON-LD with raw control chars falls back to content__main when JSON-LD description is a teaser (ipaxx)', () => {
  const mainBody = '9382 | Data Architect (m/w/x) Aufgaben: Analyse der Datenmodelle, ETL-Architektur, MS-Azure, Beratung zu IT-Security und DSGVO. '.repeat(8);
  const ld = `\n{\n  "@context": "http://schema.org/",\n  "@type": "JobPosting",\n  "description": "Short teaser only",\n  "skills": "- Analyse\n- Datenarchitektur\n- MS-Azure"\n}`;
  const html = `<html><head><script type="application/ld+json">${ld}</script></head><body><div class="page"><div class="content__main"><p>${mainBody}</p></div><footer>metrics</footer></div></body></html>`;
  const text = pageDescriptionOf(html);
  assert.ok(text.length >= 600 && text.length < 1500, `expected 600..1500 chars, got ${text.length}`);
  assert.match(text, /Data Architect/);
  assert.ok(!text.includes('metrics'), 'must stop at content__main boundary');
});

test('zohoDescriptionOf: decodes escaped var jobs JSON literal and picks the matching posting id', () => {
  const desc = '<span id="spandesc"><p>Lead ground test integration from phase G2 to service entry (G10) for aerospace systems.</p><ul><li>Test planning</li><li>Verification</li></ul></span>';
  const jobs = [
    { id: '100', Posting_Title: 'Other Role', Job_Description: '<p>Wrong role</p>' },
    { id: '200', Posting_Title: 'Ground Test Designer', Job_Description: desc },
  ];
  const literal = JSON.stringify(jobs).replace(/\\/g, '\\\\').replace(/"/g, '\\x22').replace(/\//g, '\\/').replace(/-/g, '\\-').replace(/'/g, "\\'");
  const html = `<html><script>var jobs = JSON.parse('${literal}');</script><body>JS shell</body></html>`;
  const text = zohoDescriptionOf(html, 'https://acme.zohorecruit.ca/jobs/Careers/200/Ground-Test-Designer');
  assert.match(text, /Lead ground test integration/);
  assert.match(text, /Verification/);
  assert.ok(!text.includes('Wrong role') && !text.includes('<'));
  assert.equal(zohoDescriptionOf('<html><body>No jobs var</body></html>'), '');
  assert.equal(typeof providers.zohorecruit.fetchDescription, 'function');
});

test('taleoDescriptionOf: extracts and deduplicates URL-encoded sections from initialHistory', () => {
  const desc = '<p style="margin-bottom\\:3.0pt;">Lead AI governance across aviation safety programmes and engineering teams in Luton.</p>';
  const qual = '<p style="color\\:#FF6600;">Experience in cyber security, platform engineering, and safety-critical systems governance.</p>';
  const enc = (s) => encodeURIComponent(s);
  const history = [
    'ftlx0!|!header!|!17543',
    enc(desc),
    enc(desc),
    `${enc(qual)}!|!`,
    `${enc(qual)}!|!Legal!|!United Kingdom`,
  ].join('!*!');
  const html = `<html><body><input type="hidden" name="initialHistory" id="initialHistory" value="${history}" /></body></html>`;
  const text = taleoDescriptionOf(html);
  assert.match(text, /Lead AI governance across aviation safety programmes/);
  assert.match(text, /Experience in cyber security/);
  assert.equal(text.split('Lead AI governance').length - 1, 1, 'duplicate description copy must be removed');
  assert.equal(text.split('Experience in cyber security').length - 1, 1, 'duplicate qualifications copy must be removed');
  assert.ok(!text.includes('Legal') && !text.includes('margin-bottom'));
  assert.equal(taleoDescriptionOf('<html><body>Empty shell</body></html>'), '');
  assert.equal(typeof providers.taleo.fetchDescription, 'function');
});

test('adp.fetchDescription: resolves revised itemID via list cache without changing role URLs', async () => {
  resetAdpItemIdCache();
  const cid = '3987fb90-a359-4b6a-9764-583faaebaa9a';
  const ccId = '19000101_000001';
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    calls.push(s);
    if (s.includes('job-requisitions?')) {
      return new Response(JSON.stringify({
        jobRequisitions: [
          { itemID: '9206090583722_51', requisitionTitle: 'Process Engineer', requisitionLocations: [{ nameCode: { shortName: 'Genas' } }], postDate: '2026-12-01' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (s.includes('/job-requisitions/9206090583722_51?')) {
      return new Response(JSON.stringify({
        requisitionDescription: '<p>Own injection molding process engineering and tooling qualification.</p>',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ postingInstructions: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const jobUrl = `https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=${cid}&ccId=${ccId}&lang=en_US&jobId=9206090583722`;
    const text = await providers.adp.fetchDescription({ url: jobUrl });
    assert.match(text, /injection molding process engineering/);
    assert.equal(calls.length, 2, 'one list lookup + one detail fetch using exact _51 itemID');
    assert.ok(calls[1].includes('/9206090583722_51?'));
    // Second call reuses the cached itemID without re-fetching the list
    const text2 = await providers.adp.fetchDescription({ url: jobUrl });
    assert.match(text2, /injection molding/);
    assert.equal(calls.length, 3, 'list lookup cached across detail reads');
  } finally {
    globalThis.fetch = origFetch;
    resetAdpItemIdCache();
  }
});

test('ADP continues past a full page containing a placeholder', async t => {
  const page = Array.from({ length: 99 }, (_, i) => ({ itemID: `${i}_1`, requisitionTitle: `Role ${i}` }));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async url => Response.json({
    jobRequisitions: new URL(url).searchParams.get('$skip') === '0'
      ? [...page, null] : [{ itemID: '101_1', requisitionTitle: 'Next page' }],
  }));
  const jobs = await providers.adp.fetch('3987fb90-a359-4b6a-9764-583faaebaa9b|19000101_000001');
  assert.equal(jobs.length, 100);
  assert.equal(jobs.at(-1).title, 'Next page');
});

test('ADP rejects broken pages and missing IDs but accepts an explicit empty list', async t => {
  const slug = '3987fb90-a359-4b6a-9764-583faaebaa9a|19000101_000001';
  let body = {};
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  await assert.rejects(providers.adp.fetch(slug), /malformed/);
  body = { jobRequisitions: [{ requisitionTitle: 'Engineer' }] };
  await assert.rejects(providers.adp.fetch(slug), /malformed/);
  const warning = t.mock.method(console, 'warn', () => {});
  body = { jobRequisitions: [{ itemID: ' ' }, { itemID: '123_1', requisitionTitle: 'Engineer' }] };
  assert.deepEqual((await providers.adp.fetch(slug)).map(j => j.title), ['Engineer']);
  assert.match(warning.mock.calls.at(-1).arguments[0], /skipped 1/);
  body = { jobRequisitions: [] };
  assert.deepEqual(await providers.adp.fetch(slug), []);
});

test('text backfill defaults only for absent files', async () => {
  const { readJson } = await import('../text-backfill.mjs');
  assert.throws(() => readJson(new URL(import.meta.url), {}), SyntaxError);
  assert.deepEqual(readJson(new URL('./absent-state.fixture', import.meta.url), {}), {});
});
