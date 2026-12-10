// Place ladder rungs 1 and 2 (crawler/place-read.mjs, the readers' place fields, crawler/place-backfill.mjs): saved real pages and feeds,
// no network.   Run: node --test crawler/tests/place-read.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { placeList, placeJoin, addressText, pagePlacesOf, workdayPlacesOf, lacksPlace, labelledPlaces } from '../place-read.mjs';
import { providers } from '../providers.mjs';
import { planPlaces, readPlaces } from '../place-backfill.mjs';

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
  assert.match(r.places[0], /^Chennai, TN, 600 117/);
});

test('page: a title "<role> Job in <City> | Company"', () => {
  assert.deepEqual(labelledPlaces(text('place-title-in.html')), ['Bielefeld']);
});

test('page: JobPosting microdata and remote-only JSON-LD', () => {
  const micro = '<div itemscope itemtype="https://schema.org/JobPosting"><span itemprop="addressLocality">Taufkirchen</span>, <span itemprop="addressRegion">Bavaria</span> <meta itemprop="addressCountry" content="DE"></div>';
  assert.deepEqual(pagePlacesOf(micro), { places: ['Taufkirchen, Bavaria, DE'], remote: false, source: 'microdata' });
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

test('workday.fetchPlaces reads the detail endpoint', async () => {
  const detail = { jobPostingInfo: { location: 'Zebrak', additionalLocations: null, country: { descriptor: 'Czechia' } } };
  const r = await withFetch([[/wday\/cxs\/valeo\/valeo_jobs\/job\/Zebrak\//, detail]],
    () => providers.workday.fetchPlaces({ url: 'https://valeo.wd3.myworkdayjobs.com/valeo_jobs/job/Zebrak/Mechanical-Design-Engineer_REQ2026082887', externalPath: '/job/Zebrak/Mechanical-Design-Engineer_REQ2026082887' }, 'valeo|wd3|valeo_jobs'));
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
  const fake = { workday: { fetchPlaces: async () => ({ places: ['Zebrak, Czechia'], source: 'detail' }) }, none: {} };
  assert.deepEqual(await readPlaces({ url: 'u' }, { provider: 'workday', slug: 's' }, fake), { places: ['Zebrak, Czechia'], source: 'detail' });
  const page = text('place-softgarden-jsonld.html');
  const r = await withFetch([[/softgarden/, page]], () => readPlaces({ url: 'https://alloheim.softgarden.io/job/1' }, { provider: 'none', slug: 's' }, fake));
  assert.equal(r.source, 'jsonld');
});
