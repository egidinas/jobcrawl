import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  fwNordicCProviders as P, rmkDomainFromUrl, recmanSitemapJobIds, recmanJobPosting, recmanItemToJob,
  yobberItemToJob, yobberSupabaseFromBundle, verismoParseList, ripplehireItemToJob,
} from '../providers-fw-nordic-c.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

test('recman detect', () => {
  assert.equal(P.recman.detect('https://mkmanning.recman.io/jobs?sort=newest'), 'mkmanning.recman.io');
  assert.equal(P.recman.detect('https://Acme.recman.no/job/123'), 'acme.recman.no');
  assert.equal(P.recman.detect('https://acme.recman.page/jobs'), 'acme.recman.page');
  assert.equal(P.recman.detect('https://acme.recman.se/jobs'), 'acme.recman.se');
  assert.equal(P.recman.detect('https://acme.recman.se/register.php'), null);
  assert.equal(P.recman.detect('https://acme.recman.io/sign-up'), null);
  assert.equal(P.recman.detect('https://www.recman.io/'), null);
  assert.equal(P.recman.detect('https://recman.io/jobs'), null);
  assert.equal(P.recman.detect('https://www.mkmanning.se/'), null);
  assert.equal(P.recman.detect('https://evil.com/x.recman.io/jobs'), null);
});

test('recman sitemap + JSON-LD mapping', () => {
  assert.deepEqual(recmanSitemapJobIds(fx('fw-nordic-c-recman-sitemap.xml')), ['493138', '487742']);
  const job = recmanItemToJob(recmanJobPosting(fx('fw-nordic-c-recman-job.html')), 'https://mkmanning.recman.io', '493138');
  assert.equal(job.title, 'MMA-svetsare (111) sökes omgående');
  assert.equal(job.url, 'https://mkmanning.recman.io/job/493138');
  assert.equal(job.postedAt, '2026-11-13');
  assert.equal(job.location, '780 69');
  assert.equal(job.company, 'MK Manning AB');
  assert.equal(recmanItemToJob(null, 'x', '1'), null);
  assert.equal(recmanJobPosting('<html>no ld</html>'), null);
});

test('yobber detect', () => {
  assert.equal(P.yobber.detect('https://nya.yobber.se/calix-ab-10124/jobs'), 'calix-ab-10124');
  assert.equal(P.yobber.detect('https://yobber.se/ica-maxi-stormarknad-lulea'), 'ica-maxi-stormarknad-lulea');
  assert.equal(P.yobber.detect('https://nya.yobber.se/assets/main.js'), null);
  assert.equal(P.yobber.detect('https://nya.yobber.se/'), null);
  assert.equal(P.yobber.detect('https://example.com/calix-ab-10124/jobs'), null);
});

test('yobber mapping + bundle config', () => {
  const row = JSON.parse(fx('fw-nordic-c-yobber-rows.json'))[0];
  const j = yobberItemToJob(row, 'ica-x');
  assert.equal(j.title, 'Deli-medarbetare');
  assert.equal(j.url, 'https://nya.yobber.se/ica-x/jobs/5796caf2-22d2-4eda-b324-698649ab85ac');
  assert.equal(j.location, 'Luleå');
  assert.equal(j.postedAt, '2026-12-04');
  assert.equal(j.department, 'Butikssäljare, dagligvaror');
  assert.equal(j.description, 'Vi söker dig');
  assert.equal(j.validThrough, '2026-12-27');
  const fake = 'x="https://abcdefgh.supabase.co",k="eyJaaaaaaaaaaaa.eyJbbbbbbbbbbbb.cccccccccccc"';
  assert.deepEqual(yobberSupabaseFromBundle(fake), { url: 'https://abcdefgh.supabase.co', key: 'eyJaaaaaaaaaaaa.eyJbbbbbbbbbbbb.cccccccccccc' });
  assert.equal(yobberSupabaseFromBundle('nothing'), null);
});

test('verismo detect + list', () => {
  assert.equal(P.verismo.detect('https://rmsswe.verismo.hr/jobs'), 'rmsswe');
  assert.equal(P.verismo.detect('https://rmsswe.verismo.hr/jobs/ad/88d601a8ace04dc7'), 'rmsswe');
  assert.equal(P.verismo.detect('https://www.verismo.hr/'), null);
  assert.equal(P.verismo.detect('https://verismo.hr/'), null);
  assert.equal(P.verismo.detect('https://example.com/rmsswe.verismo.hr'), null);
  const jobs = verismoParseList(fx('fw-nordic-c-verismo-list.html'), 'https://rmsswe.verismo.hr');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Gårdsansvarig Xervon Göteborg');
  assert.equal(jobs[0].url, 'https://rmsswe.verismo.hr/jobs/ad/88d601a8ace04dc7');
  assert.equal(jobs[0].location, 'Göteborg, Xervon, Sverige');
  assert.equal(jobs[0].validThrough, '2026-12-20');
  assert.deepEqual(verismoParseList('<table></table>', 'https://x.verismo.hr'), []);
});

test('ripplehire detect + mapping', () => {
  const url = 'https://ltimindtree.ripplehire.com/candidate/?token=xviyQvbnyYZdGtozXoNm&lang=en&source=CAREERSITE#list';
  assert.equal(P.ripplehire.detect(url), 'ltimindtree:xviyQvbnyYZdGtozXoNm');
  assert.equal(P.ripplehire.detect('https://ltimindtree.ripplehire.com/candidate/'), null);
  assert.equal(P.ripplehire.detect('https://www.ripplehire.com/?token=abcdefghij'), null);
  assert.equal(P.ripplehire.detect('https://example.com/?token=abcdefghijkl'), null);
  const data = JSON.parse(fx('fw-nordic-c-ripplehire-search.json'));
  assert.equal(data.jobVoList.length, 2);
  const j = ripplehireItemToJob(data.jobVoList[0], 'ltimindtree', 'TOK');
  assert.equal(j.title, 'Kofax Application Support Specialist');
  assert.equal(j.location, 'Atlanta - Georgia - USA');
  assert.equal(j.url, 'https://ltimindtree.ripplehire.com/candidate/?token=TOK&lang=en&source=CAREERSITE#detail/job/913295');
  assert.equal(ripplehireItemToJob({}, 't', 'k'), null);
});

test('rmkDomainFromUrl', () => {
  assert.equal(rmkDomainFromUrl('https://rmk-map-12.jobs2web.com/map/?esid=abc&jobdomain=www.careerprofile.epiroc.com&locale=en_US'), 'https://www.careerprofile.epiroc.com');
  assert.equal(rmkDomainFromUrl('https://rmk-map-3.jobs2web.com/map/?parentURL=https%3A%2F%2Fcareers.example.com%2Fsearch%2F%3Fq%3D'), 'https://careers.example.com');
  assert.equal(rmkDomainFromUrl('https://rmk-map-3.jobs2web.com/map/?jobdomain=jobs.a.com&parentURL=https://b.com/x'), 'https://jobs.a.com');
  assert.equal(rmkDomainFromUrl('https://rmk-map-12.jobs2web.com/map/?esid=abc'), null);
  assert.equal(rmkDomainFromUrl('https://rmk-map-12.jobs2web.com/map/?jobdomain=x.jobs2web.com'), null);
  assert.equal(rmkDomainFromUrl('https://example.com/map/?jobdomain=www.careerprofile.epiroc.com'), null);
  assert.equal(rmkDomainFromUrl('not a url'), null);
  assert.equal(rmkDomainFromUrl(''), null);
});
