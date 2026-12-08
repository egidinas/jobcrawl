// Detector fixes from the [P12] discovery rounds (2026-12-08): shared careers words (Nordic forms), vendor login hosts that are no tenant,
// and the registry wiring of the Nordic / embed-widget providers. No network.   Run: node --test crawler/tests/fw-detectors.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { CAREER_RX, VENDOR_SHELL_LABELS } from '../career-words.mjs';
import { providers } from '../providers.mjs';
import { rmkDomainFromUrl } from '../providers-fw-nordic-c.mjs';

test('careers words: Nordic careers paths are followed', () => {
  for (const p of ['/karriar', '/karriär', '/karri%C3%A4r/', '/om-oss/jobba-hos-oss', '/jobb/', '/lediga-tjanster', '/ledige-stillinger',
    '/tyopaikat', '/ty%C3%B6paikat', '/avoimet-tyopaikat', '/rekrytering', '/arbeta-hos-oss', '/jobbe-hos-oss', '/careers', '/karriere/stellen'])
    assert.ok(CAREER_RX.test(p), p);
});

test('careers words: ordinary pages are not careers pages', () => {
  for (const p of ['/produkter', '/om-oss', '/kontakt', '/nyheter/2026', '/products/jobbing-press', '/about'])
    assert.ok(!CAREER_RX.test(p), p);
});

test('teamtailor: app. and tt. login hosts are no tenant; real tenants still detected', () => {
  const d = providers.teamtailor.detect;
  assert.equal(d('https://app.teamtailor.com/login'), undefined);
  assert.equal(d('https://tt.teamtailor.com/login/sso'), undefined);
  assert.equal(d('https://midsummer.teamtailor.com/jobs'), 'midsummer');
  assert.ok(VENDOR_SHELL_LABELS.has('app') && VENDOR_SHELL_LABELS.has('tt'));
});

test('registry: the Nordic / embed providers are registered and each URL form maps to exactly one provider', () => {
  const cases = {
    'https://candidate.hr-manager.net/vacancies/list.aspx?customer=olofsfors_tr': ['hrmanager', 'olofsfors_tr'],
    'https://jobs.talentech.com/elcarenordic': ['talentech', 'elcarenordic'],
    'https://cdn.jobylon.com/jobs/companies/3156/embed/v2/?target=jobylon-jobs-widget&page_size=10': ['jobylon_embed', 'companies/3156'],
    'https://nya.yobber.se/calix-ab-10124/jobs': ['yobber', 'calix-ab-10124'],
    'https://rmsswe.verismo.hr/jobs': ['verismo', 'rmsswe'],
    'https://mkmanning.recman.io/jobs?sort=newest': ['recman', 'mkmanning.recman.io'],
    'https://jobs.dover.com/avigna': ['dover_slug', 'avigna'],
  };
  for (const [u, [id, slug]] of Object.entries(cases)) {
    const hits = Object.entries(providers).map(([k, p]) => { try { const s = p.detect?.(u); return s ? [k, s] : null; } catch { return null; } }).filter(Boolean);
    assert.deepEqual(hits, [[id, slug]], u);
  }
});

test('successfactors RMK: the jobs2web map iframe names the branded board origin', () => {
  const u = 'https://rmk-map-12.jobs2web.com/map/?esid=x&locale=en_US&jobdomain=www.careerprofile.epiroc.com&parentURL=http%3A%2F%2Fwww.careerprofile.epiroc.com%2F';
  assert.equal(rmkDomainFromUrl(u), 'https://www.careerprofile.epiroc.com');
  assert.equal(rmkDomainFromUrl('https://example.com/careers'), null);
});

test('successfactors RMK: a branded career site is recognised by its j2w scripts from rmkcdn, not by a mere link', async () => {
  const { isRmkPage } = await import('../providers-fw-nordic-c.mjs');
  const page = '<script src="https://rmkcdn.successfactors.com/84a1/j2w.min.js"></script><script>j2w.init({"locale":"en_US"});</script>';
  assert.ok(isRmkPage(page));
  assert.ok(!isRmkPage('<a href="https://career5.successfactors.eu/career?company=x">Jobs</a>'));
  assert.ok(!isRmkPage('<script>j2w.init({})</script>'));   // no rmkcdn script: not enough
});
