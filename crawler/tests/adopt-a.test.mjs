// Batch "adopt-a" (Homerun, Hireology, isolved Hire, ClearCompany, Keka) and the shared helpers of crawler/adopt-util.mjs. No network.
// Run: node --test crawler/tests/adopt-a.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adoptAProviders as P, parseHomerunFeed, mapHireologyJob, mapIsolvedJobs, isolvedDomainId, mapClearCompanyRows, mapKekaJobs, kekaSlug } from '../providers-adopt-a.mjs';
import { stripTags, walkPages, isoDay, monDayYear } from '../adopt-util.mjs';
import { providers } from '../providers.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

// fetch stub: answers by URL substring, in order of the table
function withFetch(table, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    for (const [needle, make] of table) {
      if (String(url).includes(needle)) {
        const r = typeof make === 'function' ? make(String(url)) : make;
        return new Response(r.body, { status: r.status ?? 200, headers: r.headers ?? {} });
      }
    }
    return new Response('not found', { status: 404 });
  };
  return fn().finally(() => { globalThis.fetch = real; });
}

test('helpers: stripTags is linear and keeps an unterminated "<"', () => {
  assert.equal(stripTags('<p>Hello <b>world</b> &amp; co</p>'), 'Hello world & co');
  assert.equal(stripTags('a < b and c'), 'a < b and c');
  const evil = '<'.repeat(200000);
  const t0 = Date.now();
  assert.equal(stripTags(evil).length, 200000);
  assert.ok(Date.now() - t0 < 1000, 'quadratic tag stripping');
});

test('helpers: dates', () => {
  assert.equal(isoDay('2026-03-10T15:14:41Z'), '2026-03-10');
  assert.equal(isoDay(''), '');
  assert.equal(monDayYear('Aug 04, 2026'), '2026-08-04');
  assert.equal(monDayYear('soon'), '');
});

test('walkPages: ends on the count, never on a page of repeats before it', async () => {
  const pages = { 1: [{ id: 'a' }, { id: 'b' }], 2: [{ id: 'c' }] };
  assert.equal((await walkPages('t', async (n) => ({ rows: pages[n], total: 3 }))).length, 3);
  await assert.rejects(walkPages('t', async () => ({ rows: [{ id: 'a' }, { id: 'b' }], total: 3 })), /repeats rows already read \(2 of 3\)/);
  await assert.rejects(walkPages('t', async (n) => ({ rows: n === 1 ? [{ id: 'a' }] : [], total: 3 })), /empty after 1 of 3/);
  assert.deepEqual(await walkPages('t', async () => ({ rows: [], total: 0 })), []);
  await assert.rejects(walkPages('t', async (n) => ({ rows: [{ id: `r${n}` }], total: 99 }), { maxPages: 3 }), /more than 3 pages/);
});

test('homerun detect', () => {
  const d = P.homerun.detect;
  assert.equal(d('https://dopper.homerun.co/'), 'dopper');
  assert.equal(d('https://feed.homerun.co/afix'), 'afix');
  assert.equal(d('https://feed.homerun.co/afix_atom_5408cf9d.xml'), null);
  assert.equal(d('https://www.homerun.co/'), null);
  assert.equal(d('https://404.homerun.co/feeds/x'), null);
  assert.equal(d('https://feed.homerun.co/'), null);
  assert.equal(d('https://evil.example/dopper.homerun.co'), null);
  assert.equal(d('nope'), null);
});

test('homerun feed: open applications are left out, fields mapped', () => {
  const jobs = parseHomerunFeed(fx('adopt-a-homerun-feed.xml'));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Medior/Senior Social Specialist');
  assert.equal(jobs[0].url, 'https://jobs.afix.nl/medior-senior-social-specialist');
  assert.equal(jobs[0].location, 'Alkmaar');
  assert.equal(jobs[0].department, 'Marketing');
  assert.equal(jobs[0].postedAt, '2026-03-10');
  assert.match(jobs[0].id, /^job_/);
});

test('homerun feed: not Atom throws; entries that cannot be read throw; an empty feed is []', () => {
  assert.throws(() => parseHomerunFeed('<html><body>Maintenance</body></html>'), /not an Atom feed/);
  const head = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>X</title>';
  assert.throws(() => parseHomerunFeed(`${head}<entry><title>Chef</title><id>garbage</id></entry></feed>`), /unreadable job row/);
  assert.deepEqual(parseHomerunFeed(`${head}</feed>`), []);
});

test('homerun fetch: a company that does not exist is an error', async () => {
  await withFetch([['feed.homerun.co', { status: 404, body: 'gone' }]], async () => {
    await assert.rejects(P.homerun.fetch('nosuchcompany'), /homerun: nosuchcompany: HTTP 404/);
  });
  await assert.rejects(P.homerun.fetch('feed'), /bad company/);
});

test('hireology detect + mapping', () => {
  const d = P.hireology.detect;
  assert.equal(d('https://careers.hireology.com/1sthonda/'), '1sthonda');
  assert.equal(d('https://careers.hireology.com/1sthonda/170046/description'), '1sthonda');
  assert.equal(d('https://api.hireology.com/v2/public/careers/1sthonda'), '1sthonda');
  assert.equal(d('https://www.hireology.com/'), null);
  const j = JSON.parse(fx('adopt-a-hireology.json'));
  const jobs = j.data.map((r) => mapHireologyJob(r, '1sthonda')).filter(Boolean);
  assert.equal(jobs.length, j.data.length);
  assert.equal(jobs[0].title, 'Honda Writer/Advisor');
  assert.equal(jobs[0].location, 'Simi Valley, CA');
  assert.equal(jobs[0].url, 'https://careers.hireology.com/1sthonda/170046/description');
  assert.equal(jobs[0].postedAt, '2018-01-15');
  assert.equal(mapHireologyJob({ id: 1, name: 'Closed', status: 'Closed' }, 'x'), null);
});

test('hireology fetch: pages to the count; a repeated page before the count throws; markup change throws', async () => {
  const row = (id) => ({ id, name: `Job ${id}`, status: 'Open', locations: [] });
  const page = (n) => ({ data: n === 1 ? [row(1), row(2)] : [row(3)], count: 3, page: n, page_size: 2 });
  await withFetch([['careers/x', (u) => ({ body: JSON.stringify(page(Number(/page=(\d+)/.exec(u)[1]))) })]], async () => {
    assert.equal((await P.hireology.fetch('x')).length, 3);
  });
  await withFetch([['careers/x', () => ({ body: JSON.stringify({ data: [row(1)], count: 3, page: 1 }) })]], async () => {
    await assert.rejects(P.hireology.fetch('x'), /asked page 2, got 1|repeats rows/);
  });
  await withFetch([['careers/x', () => ({ body: '<html>maintenance</html>' })]], async () => {
    await assert.rejects(P.hireology.fetch('x'), /did not answer JSON/);
  });
  await withFetch([['careers/x', () => ({ body: JSON.stringify({ jobs: [] }) })]], async () => {
    await assert.rejects(P.hireology.fetch('x'), /unexpected answer/);
  });
});

test('isolvedhire detect + mapping', () => {
  const d = P.isolvedhire.detect;
  assert.equal(d('https://andpizza.isolvedhire.com/jobs/'), 'andpizza');
  assert.equal(d('https://andpizza.applicantpro.com/jobs/'), null);
  assert.equal(d('https://www.isolvedhire.com/'), null);
  assert.equal(isolvedDomainId('x domainId : 11249 y'), '11249');
  assert.equal(isolvedDomainId('no id here'), '');
  const jobs = mapIsolvedJobs(JSON.parse(fx('adopt-a-isolvedhire.json')), 'andpizza');
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0].title, 'Shift Leader');
  assert.match(jobs[0].url, /^https:\/\/andpizza\.isolvedhire\.com\/jobs\/\d+$/);
  assert.equal(jobs[0].postedAt, '2026-08-04');
  assert.throws(() => mapIsolvedJobs({ success: false, message: 'x' }, 't'), /isolvedhire: t answered/);
  assert.throws(() => mapIsolvedJobs({ success: true, data: { jobs: [{ id: 1 }] } }, 't'), /isolvedhire: unreadable job row/);
  assert.deepEqual(mapIsolvedJobs({ success: true, data: { jobs: [] } }, 't'), []);
});

test('isolvedhire fetch: a page without a domain id throws', async () => {
  await withFetch([['isolvedhire.com/jobs/', { body: '<html>Maintenance</html>' }]], async () => {
    await assert.rejects(P.isolvedhire.fetch('t'), /no domain id/);
  });
});

test('clearcompany detect + mapping + paging', async () => {
  const d = P.clearcompany.detect;
  assert.equal(d('https://apply.clearcompany.com/1aautoinc'), '1aautoinc');
  assert.equal(d('https://apply.clearcompany.com/'), null);
  assert.equal(d('https://www.clearcompany.com/'), null);
  const data = JSON.parse(fx('adopt-a-clearcompany.json'));
  const jobs = mapClearCompanyRows(data.results);
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0].title, 'Sr. Operations Manager-Warehouse');
  assert.match(jobs[0].url, /^https:\/\/1aautoinc\.clearcompany\.com\/careers\/jobs\//);
  const site = '7151b077-1391-0e6a-2403-c805baaecee8';
  await withFetch([
    ['apply.clearcompany.com', { body: `<script data-site-id="${site}"></script>` }],
    ['careers-api.clearcompany.com', () => ({ body: JSON.stringify({ results: data.results, totalCount: 3, currentPageIndex: 0 }) })],
  ], async () => { assert.equal((await P.clearcompany.fetch('1aautoinc')).length, 3); });
  await withFetch([
    ['apply.clearcompany.com', { body: `<script data-site-id="${site}"></script>` }],
    ['careers-api.clearcompany.com', () => ({ body: JSON.stringify({ results: data.results, totalCount: 9 }) })],
  ], async () => { await assert.rejects(P.clearcompany.fetch('1aautoinc'), /repeats rows already read \(3 of 9\)/); });
  await withFetch([['apply.clearcompany.com', { body: '<html>Maintenance</html>' }]], async () => {
    await assert.rejects(P.clearcompany.fetch('1aautoinc'), /no data-site-id/);
  });
});

test('keka detect + mapping', async () => {
  assert.equal(kekaSlug('https://7edge.keka.com/careers'), '7edge.keka.com');
  assert.equal(kekaSlug('https://7edge.keka.com/careers/jobdetails/122266'), null);
  assert.equal(kekaSlug('https://abans.keka.com/careers/portal2'), 'abans.keka.com/portal2');
  assert.equal(kekaSlug('https://www.keka.com/careers'), null);
  assert.equal(kekaSlug('https://app.keka.com/careers'), null);
  assert.equal(kekaSlug('http://7edge.keka.com/careers'), null);
  assert.equal(kekaSlug('https://evil.example/careers'), null);
  const jobs = mapKekaJobs(JSON.parse(fx('adopt-a-keka.json')), 'https://7edge.keka.com/careers');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Inside Sales Representative II');
  assert.equal(jobs[0].url, 'https://7edge.keka.com/careers/jobdetails/122266');
  assert.equal(jobs[0].location, 'Bengaluru, KA, India');
  assert.equal(jobs[0].postedAt, '2026-09-16');
  assert.throws(() => mapKekaJobs({ not: 'a list' }, 'x'), /not a list/);
  assert.throws(() => mapKekaJobs([{ id: 'x' }], 'x'), /keka: unreadable job row/);
  assert.deepEqual(mapKekaJobs([], 'x'), []);
  const ident = '47717352-59ee-46c3-9b43-ac709b076550';
  await withFetch([
    ['/careers/api/embedjobs/default/active/', { body: fx('adopt-a-keka.json') }],
    ['7edge.keka.com/careers', { body: `<a href="/ats/documents/${ident}/careerportal/x.png">` }],
  ], async () => { assert.equal((await P.keka.fetch('7edge.keka.com')).length, 1); });
  await withFetch([['7edge.keka.com/careers', { body: '<html>Maintenance</html>' }]], async () => {
    await assert.rejects(P.keka.fetch('7edge.keka.com'), /omitted its portal identifier/);
  });
});

test('registry: the adopt-a providers are registered, each URL form maps to exactly one provider', () => {
  const cases = {
    'https://dopper.homerun.co/': ['homerun', 'dopper'],
    'https://careers.hireology.com/1sthonda/': ['hireology', '1sthonda'],
    'https://andpizza.isolvedhire.com/jobs/': ['isolvedhire', 'andpizza'],
    'https://apply.clearcompany.com/1aautoinc': ['clearcompany', '1aautoinc'],
    'https://7edge.keka.com/careers': ['keka', '7edge.keka.com'],
  };
  for (const [u, [id, slug]] of Object.entries(cases)) {
    const hits = Object.entries(providers).map(([k, p]) => { try { const s = p.detect?.(u); return s ? [k, s] : null; } catch { return null; } }).filter(Boolean);
    assert.deepEqual(hits, [[id, slug]], u);
  }
});

// ---- review round (CodeRabbit on PR 24): entry markup, malformed rows, totals, descriptions ----

const ATOM = (inner, prefix = '') => `<?xml version="1.0"?><${prefix}feed xmlns${prefix ? `:${prefix.slice(0, -1)}` : ''}="http://www.w3.org/2005/Atom">${inner}</${prefix}feed>`;
const entry = (id, title, { tag = 'entry', attrs = '', pfx = '' } = {}) =>
  `<${pfx}${tag}${attrs}><${pfx}title type="text">${title}</${pfx}title><${pfx}link rel="alternate" href="https://jobs.example.nl/${id}"></${pfx}link><${pfx}id>job_${id}</${pfx}id>`
  + `<${pfx}description type="html"><![CDATA[<p>Real <b>text</b> of ${id}</p>]]></${pfx}description><${pfx}updated>2026-03-10 15:14:41</${pfx}updated></${pfx}${tag}>`;

test('homerun feed: entries with attributes, a namespace prefix, mixed and CDATA-contained entries', () => {
  const attributed = parseHomerunFeed(ATOM(entry('a1', 'Chef', { attrs: ' xml:lang="nl"' })));
  assert.equal(attributed.length, 1);
  assert.equal(attributed[0].description, 'Real text of a1');
  const prefixed = parseHomerunFeed(ATOM(entry('b1', 'Cook', { pfx: 'atom:' }), 'atom:'));
  assert.equal(prefixed.length, 1);
  assert.equal(prefixed[0].title, 'Cook');
  const mixed = parseHomerunFeed(ATOM(entry('c1', 'One') + entry('c2', 'Two', { attrs: ' xml:lang="en"' }) + entry('c3', 'Three', { attrs: '\n  xml:lang="de"' })));
  assert.deepEqual(mixed.map((j) => j.title), ['One', 'Two', 'Three']);
  // an "<entry>" inside a CDATA section is text, not an entry
  const cdata = `<entry><title>Real</title><link rel="alternate" href="https://x.example/r"></link><id>job_r1</id><description><![CDATA[<entry><title>Fake</title></entry>]]></description></entry>`;
  const jobs = parseHomerunFeed(ATOM(cdata));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Real');
  assert.deepEqual(parseHomerunFeed(ATOM('')), []);
});

test('homerun feed: entry markup that is not understood throws, never an empty list', () => {
  assert.throws(() => parseHomerunFeed(ATOM('<entry-v2><title>X</title></entry-v2>')), /unrecognized entry markup|unreadable/);
  assert.throws(() => parseHomerunFeed(ATOM('<entry/>')), /unreadable job row|unrecognized entry markup/);
  assert.throws(() => parseHomerunFeed(ATOM(entry('d1', 'Fine') + '<entry><title>Broken</title></entry>')), /homerun: unreadable job row/);
  assert.throws(() => parseHomerunFeed(ATOM(entry('d2', 'Plain').replace('https://', 'http://'))), /unreadable job row/);
});

test('homerun feed: open applications are skipped on purpose, before the malformed check', () => {
  const open = '<entry><title>Open sollicitatie</title></entry>';
  assert.equal(parseHomerunFeed(ATOM(open + entry('e1', 'Chef'))).length, 1);
});

test('one valid and one malformed row per reader: the malformed row throws', () => {
  const j = JSON.parse(fx('adopt-a-hireology.json'));
  assert.throws(() => [j.data[0], { id: 9 }].map((r) => mapHireologyJob(r, 't')), /hireology: unreadable job row/);
  assert.equal(mapHireologyJob({ id: 9, name: 'x', status: 'Closed' }, 't'), null);   // closed on purpose
  const iso = JSON.parse(fx('adopt-a-isolvedhire.json'));
  assert.throws(() => mapIsolvedJobs({ success: true, data: { jobs: [iso.data.jobs[0], { id: 5 }] } }, 't'), /isolvedhire: unreadable job row/);
  const cc = JSON.parse(fx('adopt-a-clearcompany.json'));
  assert.throws(() => mapClearCompanyRows([cc.results[0], { id: 'x', positionTitle: 'T', applyLink: 'http://insecure.example/x' }]), /clearcompany: unreadable job row/);
  assert.throws(() => mapClearCompanyRows([cc.results[0], { id: 'x' }]), /clearcompany: unreadable job row/);
  const keka = JSON.parse(fx('adopt-a-keka.json'));
  assert.throws(() => mapKekaJobs([keka[0], { id: 'abc', title: 'T' }], 'https://t.keka.com/careers'), /keka: unreadable job row/);
});

test('descriptions: real text survives in every reader that has one', () => {
  const home = parseHomerunFeed(fx('adopt-a-homerun-feed.xml'));
  assert.ok(home[0].description.length > 20 && !/[<>]/.test(home[0].description));
  const hy = JSON.parse(fx('adopt-a-hireology.json'));
  const hj = mapHireologyJob(hy.data[0], 't');
  assert.ok(hj.description.length > 20 && !/<[a-z]/i.test(hj.description));
  const ccj = mapClearCompanyRows(JSON.parse(fx('adopt-a-clearcompany.json')).results);
  assert.ok(ccj[0].description.length > 20 && !/<[a-z]/i.test(ccj[0].description));
  const kj = mapKekaJobs(JSON.parse(fx('adopt-a-keka.json')), 'https://t.keka.com/careers');
  assert.ok(kj[0].description.length > 10 && !/<[a-z]/i.test(kj[0].description));
});

test('walkPages: invalid, contradictory and shrinking totals throw; only seen === total returns', async () => {
  const one = { rows: [{ id: 'a' }] };
  await assert.rejects(walkPages('t', async () => ({ ...one, total: 0 })), /has 1 rows but the total is 0/);
  await assert.rejects(walkPages('t', async () => ({ ...one, total: -1 })), /invalid total/);
  await assert.rejects(walkPages('t', async () => ({ ...one, total: 1.5 })), /invalid total/);
  await assert.rejects(walkPages('t', async (n) => (n === 1 ? { rows: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], total: 5 } : { rows: [{ id: 'd' }], total: 2 })), /but the total is 2/);
  assert.equal((await walkPages('t', async () => ({ ...one, total: 1 }))).length, 1);
  assert.deepEqual(await walkPages('t', async () => ({ rows: [], total: 0 })), []);
});

test('detection: a homerun URL resolves to the homerun provider (no provider-null duplicate row)', async () => {
  const { detectOffline } = await import('../../core/detect/index.mjs');
  const d = detectOffline({ url: 'https://acme.homerun.co/' });
  const best = d.best ?? d.candidates?.[0] ?? d;
  assert.equal(best.provider, 'homerun');
  assert.equal(best.slug, 'acme');
});

// ---- second review round: scanner cost, truncated documents, name lookups inside their own element ----

test('homerun feed: repeated unterminated "<entry " fragments are rejected in linear time', () => {
  const evil = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' + '<entry '.repeat(30000);   // about 210 KB, no ">" after the feed tag
  const t0 = Date.now();
  assert.throws(() => parseHomerunFeed(evil), /homerun:/);
  assert.ok(Date.now() - t0 < 1500, `quadratic tag scan: ${Date.now() - t0} ms`);
});

test('homerun feed: a truncated document throws; a valid empty feed and a complete feed are fine', () => {
  const two = entry('t1', 'One') + entry('t2', 'Two');
  const full = ATOM(two);
  assert.equal(parseHomerunFeed(full).length, 2);
  assert.throws(() => parseHomerunFeed(full.slice(0, full.indexOf('</entry>') + 8)), /truncated/);          // cut after the first entry, no </feed>
  assert.throws(() => parseHomerunFeed(full.slice(0, full.lastIndexOf('</entry>'))), /truncated/);            // second entry unclosed
  assert.throws(() => parseHomerunFeed(ATOM(entry('t3', 'One').replace('</entry>', '')) ), /truncated/);     // entry never closed, feed closed
  assert.deepEqual(parseHomerunFeed(ATOM('')), []);
  assert.equal(parseHomerunFeed(ATOM(entry('t4', 'P', { pfx: 'a:' }), 'a:')).length, 1);
});

test('homerun feed: a name lookup stays inside its own element', () => {
  const e = `<entry><title>Chef</title><link rel="alternate" href="https://x.example/1"/><id>job_n1</id><department/><location><name>Alkmaar</name></location><type></type></entry>`;
  const [j] = parseHomerunFeed(ATOM(e));
  assert.equal(j.department, '');
  assert.equal(j.location, 'Alkmaar');
  assert.equal(j.employmentType, '');
  const e2 = e.replace('<department/>', '<department><name>Kitchen</name></department>').replace('<type></type>', '<type><name>Full-time</name></type>');
  const [k] = parseHomerunFeed(ATOM(e2));
  assert.deepEqual([k.department, k.location, k.employmentType], ['Kitchen', 'Alkmaar', 'Full-time']);
});
