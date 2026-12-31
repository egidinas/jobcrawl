import { fileURLToPath } from 'node:url';
// Place ladder rungs 1 and 2 (crawler/place-read.mjs, the readers' place fields, crawler/place-backfill.mjs): saved real pages and feeds,
// no network.   Run: node --test crawler/tests/place-read.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { placeList, placeJoin, addressText, pagePlacesOf, workdayPlacesOf, lacksPlace, labelledPlaces } from '../place-read.mjs';
import { pagePlaces, placeReaders, providers } from '../providers.mjs';
import { planPlaces, readPlaces, resolvePlacement } from '../place-backfill.mjs';

const text = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(text(name));

// Run a provider's fetch against a captured answer: the one network call (global fetch) returns it.
async function withFetch(answers, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const hit = answers.find(([re]) => re.test(String(url)));
    if (!hit) throw new Error(`unexpected request ${url}`);
    const body = typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]);
    return new Response(body, { status: 200, headers: { 'content-type': typeof hit[1] === 'string' ? 'text/xml' : 'application/json' } });
  };
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('placeList keeps every raw string once, first place first, empties dropped', () => {
  assert.deepEqual(placeList('Berlin', ['Berlin ', 'München'], null, '', 'MÜNCHEN'), ['Berlin', 'München']);
  assert.equal(placeJoin('Remote', ['Evendale', 'Remote']), 'Remote | Evendale');
  assert.equal(placeJoin(), '');
});

test('addressText: PostalAddress object, list and string', () => {
  assert.equal(addressText({ addressLocality: 'Amsterdam', addressCountry: 'Netherlands' }), 'Amsterdam, Netherlands');
  assert.equal(addressText([{ addressLocality: 'Berlin', addressCountry: 'DE' }, 'Hamburg']), 'Berlin, DE | Hamburg');
  assert.equal(addressText({ addressCountry: { name: 'Germany' } }), 'Germany');
});

test('lacksPlace: the cheap pre-filter for texts that name no place', () => {
  for (const t of ['', '?', 'Location not stated', '3 Locations', 'Multiple Locations', 'Remote', 'unspecified']) assert.equal(lacksPlace(t), true, t);
  for (const t of ['Munich', 'Remote - USA PA', 'Evendale']) assert.equal(lacksPlace(t), false, t);
});

test('page: Softgarden JobPosting JSON-LD jobLocation (captured 2026-12-10, alloheim)', () => {
  const r = pagePlacesOf(text('place-softgarden-jsonld.html'));
  assert.deepEqual(r, { places: ['Rüsselsheim am Main, Hessen, Deutschland'], remote: false, source: 'jsonld' });
});

test('page: Wolt JSON-LD with address as a list and the city in addressCountry', () => {
  assert.deepEqual(pagePlacesOf(text('place-wolt-jsonld.html')).places, ['Warsaw, Poland']);
});

test('page: labelled text "Location: Chennai, TN, 600 117 IN" (Vestas, SuccessFactors RMK page without JSON-LD)', () => {
  const r = pagePlacesOf(text('place-vestas-label.html'));
  assert.equal(r.source, 'text');
  assert.deepEqual(r.places, ['Chennai, TN, 600 117, IN']);
});

test('page: a title "<role> Job in <City> | Company"', () => {
  assert.deepEqual(labelledPlaces(text('place-title-in.html')), ['Bielefeld']);
});

test('page: JobPosting microdata and remote-only JSON-LD', () => {
  const micro = `<div itemscope itemtype="https://schema.org/JobPosting">
    <meta property="job:location" content="Wrong">
    <span itemprop="addressLocality">Unscoped</span>
    <div itemprop="hiringOrganization" itemscope itemtype="https://schema.org/Organization">
      <div itemprop="address" itemscope itemtype="https://schema.org/PostalAddress"><span itemprop="addressLocality">HQ</span></div>
    </div>
    <div itemprop="jobLocation" itemscope itemtype="https://schema.org/Place">
      <div itemprop="address" itemscope itemtype="https://schema.org/PostalAddress">
        <span itemprop="addressLocality">Taufkirchen</span>, <span itemprop="addressRegion">Bavaria</span>
        <meta content="DE" itemprop="addressCountry">
      </div>
    </div>
    <div itemprop="jobLocation" itemscope itemtype="https://schema.org/PostalAddress">
      <span itemprop="addressLocality">Amsterdam</span>
    </div>
    <div itemprop="jobLocation" itemscope itemtype="https://schema.org/PostalAddress">
      <span itemprop="addressLocality">Paris</span><meta itemprop="addressCountry" content="FR">
    </div>
  </div><footer itemscope itemtype="https://schema.org/PostalAddress"><span itemprop="addressLocality">Footer</span></footer>`;
  assert.deepEqual(pagePlacesOf(micro), { places: ['Taufkirchen, Bavaria, DE', 'Amsterdam', 'Paris, FR'], remote: false, source: 'microdata' });
  assert.equal(pagePlacesOf('<div itemscope itemtype="https://schema.org/JobPosting"><span itemprop="addressLocality">Unscoped</span></div>').source, '');
  const remote = '<script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE"}</script>';
  assert.deepEqual(pagePlacesOf(remote), { places: [], remote: true, source: 'jsonld' });
  assert.deepEqual(pagePlacesOf('<html><body>nothing</body></html>').places, []);
});

test('Workday detail record: location, every additional location, the country (captured 2026-12-10, Leidos and Valeo)', () => {
  const leidos = {
    location: '6314 Remote/Teleworker US', additionalLocations: ['7667 Cranberry Township PA Home Office', 'Harrisburg, PA', 'Columbus, OH'],
    country: { descriptor: 'United States of America' },
  };
  assert.deepEqual(workdayPlacesOf(leidos), ['6314 Remote/Teleworker US, United States of America', '7667 Cranberry Township PA Home Office, United States of America',
    'Harrisburg, PA, United States of America', 'Columbus, OH, United States of America']);
  assert.deepEqual(workdayPlacesOf({ location: 'Zebrak', additionalLocations: null, country: { descriptor: 'Czechia' } }), ['Zebrak, Czechia']);
  assert.deepEqual(workdayPlacesOf(null), []);
});

test('the Workday place reader reads the detail endpoint', async () => {
  const detail = { jobPostingInfo: { location: 'Zebrak', additionalLocations: null, country: { descriptor: 'Czechia' } } };
  const r = await withFetch([[/wday\/cxs\/valeo\/valeo_jobs\/job\/Zebrak\//, detail]],
    () => placeReaders.workday({ url: 'https://valeo.wd3.myworkdayjobs.com/valeo_jobs/job/Zebrak/Mechanical-Design-Engineer_REQ2026082887', externalPath: '/job/Zebrak/Mechanical-Design-Engineer_REQ2026082887' }, 'valeo|wd3|valeo_jobs'));
  assert.deepEqual(r, { places: ['Zebrak, Czechia'], source: 'detail' });
});

test('greenhouse: the board place first, then every office (offices were kept only in meta)', async () => {
  const jobs = await withFetch([[/boards-api\.greenhouse\.io/, fixture('place-greenhouse.json')]], () => providers.greenhouse.fetch('grafanalabs'));
  assert.equal(jobs[0].location, 'Germany (Remote) | Ireland (Remote) | Spain (Remote) | Sweden (Remote) | UK (Remote)');
  assert.equal(jobs[1].location.split(' | ')[0], 'Republic of Ireland (Remote)', 'the first place named stays first');
});

test('ashby: location, address and every secondary address (captured 2026-12-10)', async () => {
  const jobs = await withFetch([[/api\.ashbyhq\.com/, fixture('place-ashby.json')]], () => providers.ashby.fetch('ashby'));
  const parts = jobs[0].location.split(' | ');
  assert.equal(parts[0], 'Remote - European Union');
  assert.ok(parts.includes('Amsterdam, Netherlands') && parts.includes('Berlin, Germany'), parts.join(' | '));
  const berlin = parts.indexOf('Berlin, Germany');
  assert.equal(parts[berlin - 1], 'Berlin');
});

test('lever: location then allLocations then country', async () => {
  const jobs = await withFetch([[/api\.lever\.co/, fixture('place-lever.json')]], () => providers.lever.fetch('leverdemo'));
  assert.equal(jobs[0].location, 'Atlanta, Georgia | US');
});

test('personio: the office, then every additional office (XML shape of the workzag feed)', async () => {
  const xml = '<workzag-jobs><position><id>1</id><office>Munich</office><additionalOffices><office>Berlin</office><office>Hamburg</office></additionalOffices>'
    + '<name>Engineer</name><department>R&amp;D</department><createdAt>2026-12-01T10:00:00+00:00</createdAt></position></workzag-jobs>';
  const jobs = await withFetch([[/\.jobs\.personio\.de\/xml/, xml]], () => providers.personio.fetch('acme', {}));
  assert.equal(jobs[0].location, 'Munich | Berlin | Hamburg');
});

test('planPlaces: roles without a place first, newest first, finished and waiting ones skipped', () => {
  const row = (url, location, first_seen, status = 'open') => [url, { url, company: 'X', title: 't', location, first_seen, status }];
  const history = new Map([row('a', 'Munich', '2026-12-01'), row('b', 'Location not stated', '2026-11-01'), row('c', 'Evendale', '2026-12-05'), row('d', '', '2026-12-08'),
    row('e', '3 Locations', '2026-12-02'), row('f', '', '2026-12-09'), row('g', '', '2026-12-09', 'gone'), row('h', '', '2026-12-09')]);
  const now = Date.parse('2026-12-10');
  const state = { f: { ok: true, places: ['Ulm'], t: now - 1000 }, h: { ok: false, next: now + 1e6, t: now - 1000 } };
  // "Evendale" is text the geocoder did not place: the known-places callback says so
  const plan = planPlaces({ history, state, now, placed: (t) => !lacksPlace(t) && t !== 'Evendale' });
  assert.deepEqual(plan.queue.map((q) => q.row.url), ['d', 'e', 'b', 'c']);
  assert.deepEqual(plan.queue.map((q) => q.priority), [0, 0, 0, 1]);
  assert.equal(plan.skipped.done, 1);
  assert.equal(plan.skipped.waiting, 1);
  assert.equal(plan.skipped['has-place'], 1);
  assert.equal(plan.skipped.status, 1);
});

test('readPlaces: the provider detail reader first, the page reader as the fallback', async () => {
  const fake = { workday: async () => ({ places: ['Zebrak, Czechia'], source: 'detail' }) };
  assert.deepEqual(await readPlaces({ url: 'u' }, { provider: 'workday', slug: 's' }, fake), { places: ['Zebrak, Czechia'], source: 'detail' });
  const page = text('place-softgarden-jsonld.html');
  const r = await withFetch([[/8\.8\.8\.8/, page]], () => readPlaces({ url: 'https://8.8.8.8/job/1' }, { provider: 'none', slug: 's' }, fake));
  assert.equal(r.source, 'jsonld');
});

test('place reads require public egress even without an installed guard', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.redirect('http://127.0.0.1/'));
  await assert.rejects(pagePlaces({ url: 'http://127.0.0.1/' }), /non-public address/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(pagePlaces({ url: 'https://8.8.8.8/' }), /non-public address/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'manual');
});

test('planning resolves new location texts before deciding which roles need a page', () => {
  const history = new Map(['Paris', 'Evendale', 'Munich', ''].map((location) => [
    location, { url: location, status: 'open', location },
  ]));
  const placed = resolvePlacement(history, { Munich: { places: [['Munich', 'Bavaria', 'DE']] } });
  assert.deepEqual(planPlaces({ history, placed }).queue.map(({ row }) => row.location), ['', 'Evendale']);
});

test('place-backfill help works without a valid profile', () => {
  const script = new URL('../place-backfill.mjs', import.meta.url);
  const r = spawnSync(process.execPath, [fileURLToPath(script), '--help', '--profile', '/missing-profile'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Usage:.*place-backfill/);
});

test('the EURES lane keeps EURES URLs out of the page queue, including jobs without a board mapping', () => {
  const urls = [
    'https://europa.eu/eures/portal/jv-se/jv-details/example',
    'https://example.com/eures-role',
    'https://example.com/ordinary-role',
  ];
  const history = new Map(urls.map((url, i) => [url, { url, location: '', status: 'open', company: String(i) }]));
  const boards = new Map([['1', { provider: 'eures' }]]);
  assert.deepEqual(planPlaces({ history, boards, euresLane: true }).queue.map(({ row }) => row.url), urls.slice(2));
  assert.equal(planPlaces({ history, boards }).queue.length, 3);
});

test('placeholder labelled locations fall through to metadata, but unknown names remain usable', () => {
  const html = (location) => `<meta name="job:location" content="Munich"><p>Location: ${location}</p>`;
  assert.deepEqual(pagePlacesOf(html('Not stated')).places, ['Munich']);
  assert.deepEqual(pagePlacesOf(html('Evendale')).places, ['Evendale']);
  const r = pagePlacesOf(html('Remote'));
  assert.deepEqual(r.places, ['Munich']);
  assert.equal(r.remote, true, 'the remote label is kept as a signal beside the stated place');
});

test('labelled locations keep break continuations without including the next field', () => {
  const html = '<p>Location:<br>Chennai, TN, 600 117<br>\nIN<br>Department: Engineering</p><p>Location: Munich</p>';
  assert.deepEqual(labelledPlaces(html), ['Chennai, TN, 600 117, IN', 'Munich']);
});

test('SmartRecruiters prefers fullLocation when only a country is supplied separately', async () => {
  const response = { totalFound: 3, content: [
    { id: '1', location: { country: 'de', fullLocation: 'Munich, Bavaria, Germany' } },
    { id: '2', location: { region: 'Bavaria', country: 'de', fullLocation: 'Germany' } },
    { id: '3', location: { country: 'de' } },
  ] };
  const jobs = await withFetch([[/api\.smartrecruiters\.com/, response]], () => providers.smartrecruiters.fetch('Example'));
  assert.deepEqual(jobs.map((j) => j.location), ['Munich, Bavaria, Germany', 'Bavaria, Germany', 'Germany']);
});

test('a remote signal does not hide a later stated place; employer names and head text are not places', () => {
  const ld = '<script type="application/ld+json">{"@type":"JobPosting","jobLocationType":"TELECOMMUTE"}</script>';
  const r = pagePlacesOf(`${ld}<meta name="job:location" content="Berlin, Germany">`);
  assert.deepEqual(r.places, ['Berlin, Germany']);
  assert.equal(r.remote, true);
  assert.deepEqual(pagePlacesOf(ld).places, []);
  assert.equal(pagePlacesOf(ld).remote, true);
  const t = pagePlacesOf('<html><head><title>Engineer Job at Berlin Brands Group | Careers</title><meta name="job:location" content="Munich"></head><body></body></html>');
  assert.deepEqual(t.places, ['Munich']);
  assert.deepEqual(labelledPlaces('<head><title>Engineer</title></head><body><p>Location: Munich</p></body>'), ['Munich']);
});

// ---- text backfill (crawler/text-backfill.mjs): a saved real Workday detail (Airbus, Manching) ----
import { loadGroups, groupOf, excerptOf, planText, readText } from '../text-backfill.mjs';

const AIRBUS_GROUPS = loadGroups({ groups: [{ id: 'airbus', include: ['^airbus\\b', '^acubed\\b'], slugs: [], exclude: ['airbus ventures', 'portfolio'] }] });

test('text backfill: a Workday detail becomes a plain excerpt of about 1,200 characters', async () => {
  const detail = fixture('workday-detail-airbus.json');
  const slug = 'ag|wd3|Airbus';
  const job = { url: 'https://ag.wd3.myworkdayjobs.com/Airbus/job/Manching/Flight-Dynamics-Engineer--d-m-w-_JR10461705' };
  const r = await withFetch([[/wday\/cxs\/ag\/Airbus\/job\/Manching\//, detail]], () => readText(job, { provider: 'workday', slug }));
  assert.equal(r.src, 'workday');
  assert.match(r.text, /Flight Dynamics Engineer/);
  const x = excerptOf(r.text);
  assert.ok(x.length <= 1210 && x.length > 800, String(x.length));
  assert.doesNotMatch(x, /<[a-z]/i);
  assert.ok(x.endsWith('…'));
});

test('text backfill: group membership follows the company-groups patterns', () => {
  assert.equal(groupOf(AIRBUS_GROUPS, 'Airbus (Workday, all sites)'), 'airbus');
  assert.equal(groupOf(AIRBUS_GROUPS, 'Airbus Defence and Space (via EURES)'), 'airbus');
  assert.equal(groupOf(AIRBUS_GROUPS, 'Telexistence (via Airbus Ventures (portfolio job board))'), '');
  assert.equal(groupOf(AIRBUS_GROUPS, 'Rolls-Royce'), '');
});

test('text backfill: group roles at the priority sites first, then the group, then others; text and finished roles are skipped', () => {
  const row = (url, company, location, status, first) => [url, { url, company, location, status, first_seen: first }];
  const history = new Map([
    row('u1', 'Rolls-Royce', 'Derby', 'open', '2026-12-09'),
    row('u2', 'Airbus (Workday, all sites)', 'Toulouse', 'extra', '2026-12-08'),
    row('u3', 'Airbus (Workday, all sites)', 'Manching', 'extra', '2026-12-01'),
    row('u4', 'Airbus (Workday, all sites)', 'Manching', 'open', '2026-12-02'),
    row('u5', 'Airbus (Workday, all sites)', 'Manching', 'extra', '2026-12-03'),
    row('u6', 'Rolls-Royce', 'Derby', 'extra', '2026-12-09'),
    row('u7', 'Airbus (Workday, all sites)', 'Manching', 'gone', '2026-12-03'),
  ]);
  const state = { u5: { ok: true, x: 'text', t: Date.now() } };
  const q = planText({ history, groups: AIRBUS_GROUPS, state, hasText: (u) => u === 'u4' });
  assert.deepEqual(q.queue.map((i) => i.row.url), ['u3', 'u2', 'u1']);
  assert.deepEqual(q.queue.map((i) => i.priority), [0, 1, 2]);
});

test('text backfill: Airbus priority sites include the Workday "area" variants', () => {
  const row = (url, location) => [url, { url, company: 'Airbus (Workday, all sites)', location, status: 'extra', first_seen: '2026-12-01' }];
  const history = new Map([row('a', 'Toulouse'), row('b', 'Hamburg Area'), row('c', 'Donauwörth'), row('d', 'Munich Area'), row('e', 'Augsburg-Area')]);
  const q = planText({ history, groups: AIRBUS_GROUPS });
  assert.deepEqual(q.queue.filter((i) => i.priority === 0).map((i) => i.row.url).sort(), ['b', 'c', 'd', 'e']);
});

test('backfill pacing: Workday hosts get a longer gap, and a refusal is shared through host-cooldown.json', async () => {
  const { delayFor } = await import('../detail-backfill.mjs');
  assert.equal(delayFor('ag.wd3.myworkdayjobs.com', 1500, { 'myworkdayjobs.com': 4000 }), 4000);
  assert.equal(delayFor('jobs.example.com', 1500, { 'myworkdayjobs.com': 4000 }), 1500);
  assert.equal(delayFor('ag.wd3.myworkdayjobs.com', 6000, { 'myworkdayjobs.com': 4000 }), 6000);
  const { mkdtempSync, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { configurePolicy, refuseHost, cooldownLeftMs } = await import('../policy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'cool-'));
  configurePolicy({ dataDir: dir });
  assert.equal(refuseHost('ag.wd3.myworkdayjobs.com', 60), 60);
  assert.equal(refuseHost('ag.wd3.myworkdayjobs.com', 60), 60);   // one burst: no escalation
  assert.ok(JSON.parse(rf(join(dir, 'host-cooldown.json'), 'utf8'))['ag.wd3.myworkdayjobs.com'] > Date.now());
  configurePolicy({ dataDir: dir });                    // the crawl process does not read it
  assert.equal(cooldownLeftMs('ag.wd3.myworkdayjobs.com'), 0);
  configurePolicy({ dataDir: dir, shareCooldown: true });   // a backfill does
  assert.ok(cooldownLeftMs('ag.wd3.myworkdayjobs.com') > 50000);
});

test('text backfill: page failures are failures, the EURES lane is kept, the lock is exclusive, priority hosts go first', async () => {
  const { providers: P } = await import('../providers.mjs');
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('busy', { status: 500 });
  try { await assert.rejects(() => readText({ url: 'https://example.com/job/1' }, null), /HTTP 5\d\d|500/); } finally { globalThis.fetch = real; }
  const history = new Map([['https://europa.eu/eures/portal/jv-se/jv-details/x', { url: 'https://europa.eu/eures/portal/jv-se/jv-details/x', company: 'E', location: '', status: 'open' }]]);
  assert.equal(planText({ history, groups: AIRBUS_GROUPS, euresLane: true }).queue.length, 0);
  assert.equal(planText({ history, groups: AIRBUS_GROUPS }).queue.length, 1);
  const { takeLock } = await import('../text-backfill.mjs');
  const { mkdtempSync, writeFileSync: wf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const f = `${mkdtempSync(`${tmpdir()}/lk-`)}/x.lock`;
  assert.equal(takeLock(f, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })), true);
  assert.equal(takeLock(f, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })), false);
  wf(f, JSON.stringify({ pid: 99999999, started: '2020-01-01T00:00:00Z' }));
  assert.equal(takeLock(f, JSON.stringify({ pid: process.pid, started: new Date().toISOString() })), true);
  const { runQueue } = await import('../detail-backfill.mjs');
  const order = [];
  const q = [{ host: 'L', priority: 2, n: 1 }, { host: 'L', priority: 2, n: 2 }, { host: 'H', priority: 0, n: 3 }];
  await runQueue(q, async (it) => { order.push(it.host); return { ok: true }; }, { hostDelay: 0, concurrency: 1 });
  assert.equal(order[0], 'H');
});
