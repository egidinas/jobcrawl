import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fwNordicAProviders as P, parseHrManager, mapTalentechItem, talentechFeed, wcfDate } from '../providers-fw-nordic-a.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

test('hrmanager detect: positives', () => {
  const d = P.hrmanager.detect;
  assert.equal(d('https://candidate.hr-manager.net/vacancies/list.aspx?customer=olofsfors_tr&nocookies=true'), 'olofsfors_tr');
  assert.equal(d('https://candidate.hr-manager.net/Vacancies/List.aspx?customer=alandsbanken&departmentid=4416&MediaId=3130'), 'alandsbanken');
  assert.equal(d('https://api.hr-manager.net/JobPortal.svc/stromsholmen_tr/PositionList/json/'), 'stromsholmen_tr');
  assert.equal(d('https://recruiter-api.hr-manager.net/JobPortal.svc/ecolog/PositionList/rss/?incads=true'), 'ecolog');
});

test('hrmanager detect: negatives', () => {
  const d = P.hrmanager.detect;
  assert.equal(d('https://candidate.hr-manager.net/ApplicationInit.aspx?cid=58&ProjectId=1'), null);
  assert.equal(d('https://cdn-recruiter.hr-manager.net/Scripts/iframeResizer.min.js'), null);
  assert.equal(d('https://candidate.hr-manager.net/'), null);
  assert.equal(d('https://api.hr-manager.net/JobPortal.svc/'), null);
  assert.equal(d('https://www.oneco.se/karriar'), null);
  assert.equal(d('https://evil.example/vacancies/list.aspx?customer=x1'), null);
  assert.equal(d('not a url'), null);
});

test('hrmanager mapping', () => {
  const jobs = parseHrManager(JSON.parse(fx('fw-nordic-a-hrmanager.json')));
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0].title, 'Intresseanmälan Examensarbete');
  assert.match(jobs[0].url, /^https:\/\/candidate\.hr-manager\.net\/ApplicationInit\.aspx\?cid=2954&ProjectId=143586/);
  assert.equal(jobs[0].department, 'Olofsfors AB');
  assert.equal(jobs[0].kind, 'OpenApplication');
  assert.match(jobs[0].postedAt, /^20\d\d-\d\d-\d\dT/);
  assert.equal(jobs[0].id, '143586');
});

test('hrmanager API error status throws, empty board is []', () => {
  assert.throws(() => parseHrManager({ TransactionStatus: { StatusCode: 1, Description: 'Value cannot be null.\r\nParameter name: connectionString' }, Items: [] }), /hrmanager: API error 1/);
  assert.deepEqual(parseHrManager({ TransactionStatus: { StatusCode: 0 }, Items: [] }), []);
});

test('wcfDate', () => {
  assert.equal(wcfDate('/Date(-62135596800000)/'), null);
  assert.equal(wcfDate('/Date(1722941325000+0200)/'), '2024-08-06T10:48:45.000Z');
  assert.equal(wcfDate(undefined), null);
});

test('talentech detect', () => {
  const d = P.talentech.detect;
  assert.equal(d('https://jobs.talentech.com/elcarenordic'), 'elcarenordic');
  assert.equal(d('https://jobs.talentech.com/elcarenordic/job/54aa87fca3c64468a1af169843b6aa00'), 'elcarenordic');
  assert.equal(d('https://careersites-api.talentech.io/feed/d617b846-125b-40c4-9748-f22944d4137b?domain_id=061afca7-b532-48be-be74-b39200878798'),
    'feed:d617b846-125b-40c4-9748-f22944d4137b:061afca7-b532-48be-be74-b39200878798');
  assert.equal(d('https://jobs.talentech.com/'), null);
  assert.equal(d('https://careersites.talentech.io/assets/images/marker.png'), null);
  assert.equal(d('https://careersites-media.talentech.io/media/x.jpg'), null);
  assert.equal(d('https://www.talentech.com/'), null);
});

test('talentech feed discovery from page and mapping', () => {
  const f = talentechFeed(fx('fw-nordic-a-talentech-page.html'));
  assert.deepEqual(f, { tenant: 'd617b846-125b-40c4-9748-f22944d4137b', domain: '061afca7-b532-48be-be74-b39200878798' });
  const arr = JSON.parse(fx('fw-nordic-a-talentech-feed.json'));
  const jobs = arr.map(mapTalentechItem);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].location, 'Linköping');
  assert.equal(jobs[0].url, 'https://jobs.talentech.com/elcarenordic/job/54aa87fca3c64468a1af169843b6aa00');
  assert.match(jobs[0].title, /Teamledare/);
  assert.equal(mapTalentechItem({ title: '' }), null);
});
