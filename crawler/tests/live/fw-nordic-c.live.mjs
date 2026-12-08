// Live check (not in the suite): node crawler/tests/live/fw-nordic-c.live.mjs [recman|yobber|verismo|ripplehire|epiroc]
import { fwNordicCProviders as P, rmkDomainFromUrl } from '../../providers-fw-nordic-c.mjs';
import { providers } from '../../providers.mjs';

const only = process.argv[2];
const show = (name, jobs) => console.log(`${name}: ${jobs.length} jobs${jobs.partial ? ' (partial ' + JSON.stringify(jobs.partial) + ')' : ''}`,
  jobs.slice(0, 2).map((j) => `\n   - ${j.title} | ${j.location} | ${j.postedAt || j.validThrough || ''} | ${j.url}`).join(''));

const cases = {
  recman: () => P.recman.fetch(P.recman.detect('https://mkmanning.recman.io/jobs?sort=newest'), { max_jobs: 8 }),
  yobber: () => P.yobber.fetch(P.yobber.detect('https://nya.yobber.se/calix-ab-10124/jobs')),
  yobber2: () => P.yobber.fetch(P.yobber.detect('https://nya.yobber.se/ica-maxi-stormarknad-lulea/jobs')),
  verismo: () => P.verismo.fetch(P.verismo.detect('https://rmsswe.verismo.hr/jobs')),
  ripplehire: () => P.ripplehire.fetch(P.ripplehire.detect('https://ltimindtree.ripplehire.com/candidate/?token=xviyQvbnyYZdGtozXoNm&lang=en&source=CAREERSITE#list'), { max_pages: 2 }),
};

for (const [name, run] of Object.entries(cases)) {
  if (only && only !== name && !(only === 'yobber' && name === 'yobber2')) continue;
  try { show(name, await run()); } catch (e) { console.log(`${name}: FAILED ${e.message}`); }
}

if (!only || only === 'epiroc') {
  const iframe = 'https://rmk-map-12.jobs2web.com/map/?esid=abc&jobdomain=www.careerprofile.epiroc.com&locale=en_US';
  const origin = rmkDomainFromUrl(iframe);
  console.log('rmkDomainFromUrl ->', origin);
  const sf = providers.successfactors;
  console.log('successfactors.detect(origin) ->', sf.detect(origin), '| detect(host) ->', sf.detect('careerprofile.epiroc.com'));
  for (const [label, slug, entry] of [['slug=origin', origin, {}], ['slug=host', new URL(origin).hostname, {}], ['entry.api', 'careerprofile.epiroc.com', { api: origin }]]) {
    try { show(`successfactors(${label})`, await sf.fetch(slug, { ...entry, max_pages: 1 })); } catch (e) { console.log(`successfactors(${label}): FAILED ${e.message}`); }
  }
}
