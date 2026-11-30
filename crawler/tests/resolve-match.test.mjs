// resolve-match.mjs: the rules from the board-discovery benchmark v1 (2026-11-30). No network.
// Run: node --test crawler/tests/resolve-match.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { recKey, verify, trackedIndex, trackedAs, boardKey, websiteCandidates, titleMatches, siteOf } from '../resolve-match.mjs';

const rec = (name, ...domains) => ({ name, domains: new Set(domains) });

test('recKey folds dotted and parenthesised legal forms', () => {
  assert.equal(recKey('Zaitra s.r.o.'), recKey('Zaitra'));
  assert.equal(recKey('TECHNO SYSTEM DEV. S.p.A.'), recKey('Techno System Dev'));
  assert.equal(recKey('Aparkado UG (haftungsbeschränkt)'), 'aparkado');
  assert.equal(recKey('Scanway sp. z o.o.'), 'scanway');
  assert.equal(recKey('Lunar Outpost EU'), 'lunaroutposteu');   // a real "EU" is not a legal form
  assert.notEqual(recKey('ABC Systems'), recKey('Systems'));
});

test('generic-slug rule: a guessed slug without a board name is not verified by the slug in its own posting URLs', () => {
  // ashby/gamma (a San Francisco software company) for Gamma Earth: the stem "gamma" only occurs in the posting URLs
  const ashby = { board_name: '', text: 'Software Engineer, Backend https://jobs.ashbyhq.com/gamma/a546c0a8 We build the future of presentations' };
  assert.notEqual(verify(rec('Gamma Earth', 'gamma.earth'), ashby, 'gamma', 1), 'verified');
  // lever/zeiss for Carl Zeiss Industrial Metrology
  const lever = { board_name: '', text: 'Account Executive https://jobs.lever.co/zeiss/123 San Francisco' };
  assert.notEqual(verify(rec('Carl Zeiss Industrial Metrology GmbH', 'zeiss.com'), lever, 'zeiss', 1), 'verified');
  // stellar, sanctuary: one-word names with the slug only in URLs
  assert.notEqual(verify(rec('Stellar Telecommunications', 'stellar-telecom.eu'), { board_name: '', text: 'Staff Software Engineer https://jobs.ashbyhq.com/stellar/1' }, 'stellar', 1), 'verified');
  // the full domain in the postings' own text still verifies
  const own = { board_name: '', text: 'Join Gamma Earth: apply at careers@gamma.earth or visit gamma.earth https://jobs.ashbyhq.com/gamma/1' };
  assert.equal(verify(rec('Gamma Earth', 'gamma.earth'), own, 'gamma', 1), 'verified');
});

test('board-name verification is unchanged', () => {
  assert.equal(verify(rec('Indra Avitech AG', 'indra-avitech.aero'), { board_name: 'Indra Avitech GmbH', text: 'Software Engineer' }, 'indra-avitech', 1), 'verified');
  assert.equal(verify(rec('Toray Advanced Composites GmbH'), { board_name: 'Toray Advanced Composites', text: '' }, 'torayadvancedcomposites', 1), 'verified');
  assert.equal(verify(rec('IMT Srl'), { board_name: 'Team Rubicon - Field Leadership', text: '' }, 'imt', 1), 'name-mismatch');
  assert.notEqual(verify(rec('Red Arrow Technologies UG'), { board_name: 'MEC Consulting Group', text: '' }, 'redarrow', 1), 'verified');
});

test('tracked by identity: name variant, careers site, board key; shared ATS hosts are no careers site', () => {
  const resolveEntry = (c) => (c.provider && c.slug ? { provider: c.provider, slug: c.slug } : null);
  const idx = trackedIndex([
    { name: 'Zaitra s.r.o.', provider: 'paginated_list', slug: 'profiled-zaitra-io', careers_url: 'https://zaitra.io/career/' },
    { name: 'Involve Space S.r.l.', provider: 'paginated_list', slug: 'profiled-involvespace', careers_url: 'https://www.involvespace.eu/company/careers' },
    { name: 'GomSpace', provider: 'gomspace', slug: 'gomspace', careers_url: 'https://gomspace.com/careers' },
    { name: 'Hr-On Tenant', provider: 'hron', slug: 'x', careers_url: 'https://x.hr-on.com/' },
    { name: 'KONUX', provider: 'greenhouse', slug: 'konux', careers_url: 'https://boards.greenhouse.io/konux' },
  ], resolveEntry);
  assert.equal(trackedAs(idx, 'Zaitra', ['zaitra.io'])?.name, 'Zaitra s.r.o.');
  assert.equal(trackedAs(idx, 'INVOLVE Group S.r.l.', ['https://involvespace.eu'])?.name, 'Involve Space S.r.l.');
  assert.match(trackedAs(idx, 'INVOLVE Group S.r.l.', ['involvespace.eu']).by, /careers site/);
  assert.equal(trackedAs(idx, 'GomSpace Luxembourg', ['https://gomspace.com'])?.name, 'GomSpace', 'a subsidiary on the parent site');
  assert.equal(trackedAs(idx, 'Other Co', ['other.hr-on.com']), null, 'an ATS host (hr-on.com) is no careers site');
  assert.equal(trackedAs(idx, 'Some Other', ['greenhouse.io']), null, 'a shared ATS host never matches');
  assert.ok(idx.boards.has(boardKey('greenhouse', 'KONUX')));
  assert.equal(boardKey('lever-eu', 'X'), 'lever:x');
  assert.equal(siteOf('jobs.foo.co.uk'), 'foo.co.uk');
});

test('website finder: candidates (country TLD first) and title confirmation', () => {
  assert.deepEqual(websiteCandidates('Bright Ascension Ltd', 'United Kingdom').slice(0, 2), ['brightascension.co.uk', 'bright-ascension.co.uk']);
  assert.equal(websiteCandidates('NSILITION', '')[0], 'nsilition.com');
  assert.deepEqual(websiteCandidates('Space Srl'), [], 'generic one-word names get no guess');
  assert.deepEqual(websiteCandidates('IDS'), [], 'short one-word names get no guess');
  assert.ok(websiteCandidates('Deltatec SA', 'Belgium')[0].endsWith('.be'));
  assert.equal(titleMatches('Bright Ascension Ltd', '<html><head><title>Bright Ascension | Spacecraft software</title>'), true);
  assert.equal(titleMatches('Bright Ascension Ltd', '<title>Brightside Ascent Partners</title>'), false);
  assert.equal(titleMatches('NSILITION', '<meta property="og:site_name" content="Nsilition"><title>Home</title>'), true);
  assert.equal(titleMatches('Deltatec SA', '<title>Domain for sale</title>'), false);
});

test('tracked careers sites must be the employer\'s own: unrelated hosts (youtube, microsoft) are no identity', () => {
  const idx = trackedIndex([
    { name: 'ROMA KG', provider: 'jsonld_direct', slug: 'https://www.youtube.com/watch?v=x', careers_url: 'https://www.youtube.com/watch?v=x' },
    { name: 'Microsoft Sweden 1172 AB', provider: 'eightfold', slug: 'x', careers_url: 'https://careers.microsoft.com/' },
    { name: 'Capgemini Engineering Sverige AB', provider: 'workday', slug: 'c', careers_url: 'https://www.capgemini.com/se-en/careers/' },
  ], null);
  assert.equal(trackedAs(idx, '3Bee Srl', ['3bee.com']), null);
  assert.equal(trackedAs(idx, 'Ipazia Space', ['ipaziaspace.com', 'youtube.com']), null, 'an own-domain list never holds youtube, but even then it is no careers site');
  assert.equal(trackedAs(idx, 'Fibryx GmbH', ['behtec.de']), null);
  assert.equal(trackedAs(idx, 'Capgemini Consulting Österreich AG', ['at.capgemini.com'])?.name, 'Capgemini Engineering Sverige AB', 'a group careers site');
});
