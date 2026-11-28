// Multi-signal board identification (crawler/profiler/platforms.mjs + fingerprints.json) on recorded and synthetic pages. No network.
// Run: node --test crawler/tests/profiler-platforms.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { identifyPlatforms, isVendorHost, pageRefs, PLATFORMS } from '../profiler/platforms.mjs';
import { providers } from '../providers.mjs';

const fx = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');

test('fingerprints.json: every row compiles, ids are unique, every named provider exists', () => {
  const ids = new Set();
  for (const p of PLATFORMS) {
    assert.ok(!ids.has(p.id), `duplicate id ${p.id}`); ids.add(p.id);
    if (p.provider) assert.ok(providers[p.provider], `${p.id}: provider ${p.provider} is not registered`);
    assert.ok([null, 'origin', 'host', 'url', 'page'].includes(p.slug), `${p.id}: slug rule`);
  }
});

test('rexx on the employer domain: markup names the platform, the careers host is the slug', () => {
  const [top] = identifyPlatforms({ pages: [{ url: 'https://karriere.n3eos.com/stellenangebote.html', html: fx('rexx-table-listing.html') }] });
  assert.equal(top.id, 'rexx');
  assert.equal(top.slug, 'karriere.n3eos.com');
  assert.ok(top.confidence >= 0.5);
});

test('a page on the vendor host and a redirect from the employer host are the strongest signal', () => {
  const [top] = identifyPlatforms({ pages: [{ requested: 'https://jobs.acme.de/', url: 'https://acme.jobs.personio.de/', html: '<html></html>' }] });
  assert.equal(top.id, 'personio');
  assert.equal(top.slug, 'acme');
  assert.ok(top.confidence >= 0.95);
});

test('an iframe embed outranks a bare link; the slug comes from the provider detect() on the embed URL', () => {
  const html = '<iframe src="https://acme.recruitee.com/embed"></iframe><a href="https://boards.greenhouse.io/other">x</a>';
  const out = identifyPlatforms({ pages: [{ url: 'https://www.acme.com/careers', html }] });
  assert.equal(out[0].id, 'recruitee');
  assert.equal(out[0].signals[0].kind, 'embed_host');
  assert.ok(out[0].confidence > out.find((x) => x.id === 'greenhouse').confidence);
});

test('CNAME to the vendor identifies a branded careers host with no markup at all', () => {
  const [top] = identifyPlatforms({ pages: [{ url: 'https://careers.acme.com/', html: '<html><body>Jobs</body></html>' }], cnames: { 'careers.acme.com': 'acme.teamtailor.com' } });
  assert.equal(top.id, 'teamtailor');
  assert.equal(top.slug, 'https://careers.acme.com');
});

test('unsupported platforms are named without a provider or slug', () => {
  const [top] = identifyPlatforms({ pages: [{ url: 'https://www.acme.se/jobb', html: '<script src="https://cdn.homerun.co/embed.js"></script><a href="https://acme.homerun.co/">jobs</a>' }] });
  assert.equal(top.id, 'homerun');
  assert.equal(top.provider, null);
  assert.equal(top.slug, null);
});

test('Jobylon: the careers page that links emp.jobylon.com postings is the board', () => {
  const [top] = identifyPlatforms({ pages: [{ url: 'https://www.acme.se/karriar/lediga-jobb', html: '<link href="/gce-jobylon.min.css"><a href="https://emp.jobylon.com/jobs/391777-acme-engineer/">Engineer</a>' }] });
  assert.equal(top.id, 'jobylon');
  assert.equal(top.provider, 'jobylon');
  assert.equal(top.slug, 'https://www.acme.se/karriar/lediga-jobb');
});

test('plain company page: nothing found; vendor hosts recognised', () => {
  assert.deepEqual(identifyPlatforms({ pages: [{ url: 'https://www.acme.de/karriere', html: '<a href="/karriere/ingenieur">Ingenieur (m/w/d)</a>' }] }), []);
  assert.equal(isVendorHost('acme-portal.rexx-systems.com'), true);
  assert.equal(isVendorHost('www.acme.de'), false);
  const r = pageRefs('<script src="//cdn.x.com/a.js"></script><a href="/jobs">j</a>', 'https://acme.de/');
  assert.deepEqual(r.embeds, ['https://cdn.x.com/a.js']);
  assert.ok(r.links.includes('https://acme.de/jobs'));
});

test('WP Job Manager markup is named (the cascade then tries its ?feed=job_feed RSS)', () => {
  const [top] = identifyPlatforms({ pages: [{ url: 'https://www.acme.de/jobs/', html: '<ul class="job_listings"><li class="job_listing"><a href="/job/engineer/">Engineer</a></li></ul><script src="/wp-content/plugins/wp-job-manager/assets/js/x.js"></script>' }] });
  assert.equal(top.id, 'wp-job-manager');
  assert.equal(top.provider, null);
});

test('detectHits: the CLI hit shape, with the CNAME of the requested host', async () => {
  const { detectHits } = await import('../profiler/platforms.mjs');
  const [h] = detectHits({ url: 'https://careers.acme.com/', html: '<p>jobs</p>', cname: 'acme.teamtailor.com' });
  assert.deepEqual({ provider: h.provider, slug: h.slug, platform: h.platform }, { provider: 'teamtailor', slug: 'https://careers.acme.com', platform: 'teamtailor' });
  assert.equal(h.evidence[0].type, 'platform');
  assert.equal(h.evidence[0].kind, 'cname');
});

test('SuccessFactors classic link: named with the link as slug, not as an RMK host', () => {
  const out = identifyPlatforms({ pages: [{ url: 'https://www.salzgitter-ag.com/de/jobs-karriere/stellenangebote.html', html: '<a href="https://career5.successfactors.eu/careers?company=gesisgesel&amp;navBarLevel=MY_PROFILE">Jobs</a>' }] });
  const c = out.find((x) => x.id === 'successfactors-classic');
  assert.equal(c.provider, 'successfactors_classic');
  assert.match(c.slug, /company=gesisgesel/);
  assert.ok(!out.some((x) => x.id === 'successfactors'));
});
