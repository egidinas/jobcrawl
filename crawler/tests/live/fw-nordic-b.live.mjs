// Live check (not part of the suite): node crawler/tests/live/fw-nordic-b.live.mjs
// ~1 request/second per host; read-only GETs (and the TalentLink FO list POST) against public endpoints.
import { fwNordicBProviders as P, talentlinkDetect, doverSlugDetect, jobylonEmbedDetect } from '../../providers-fw-nordic-b.mjs';

const cases = [
  ['talentlink Coesia (flexlink.com / nordenmachinery.se career links)', 'talentlink', talentlinkDetect('https://emea3.recruitmentplatform.com/syndicated/private/syd_apply.cfm?id=Q4GFK026203F3VBQB7VV4F6SL&nPostingTargetID=25')],
  ['dover_slug avigna (jobs.dover.com/avigna)', 'dover_slug', doverSlugDetect('https://app.dover.com/jobs/avigna')],
  ['dover_slug dover (jobs.dover.com/dover)', 'dover_slug', doverSlugDetect('https://jobs.dover.com/dover')],
  ['jobylon_embed swedeship companies/3156', 'jobylon_embed', jobylonEmbedDetect('https://cdn.jobylon.com/jobs/companies/3156/embed/v2/?target=jobylon-jobs-widget&page_size=10')],
  ['jobylon_embed lesjoforsab company-groups/301', 'jobylon_embed', jobylonEmbedDetect('https://cdn.jobylon.com/jobs/company-groups/301/embed/v2/')],
  ['jobylon_embed lesjoforsab company-groups/304', 'jobylon_embed', jobylonEmbedDetect('https://cdn.jobylon.com/jobs/company-groups/304/embed/v2/')],
];
for (const [label, id, slug] of cases) {
  try {
    if (!slug) throw new Error('detect returned null');
    const jobs = await P[id].fetch(slug);
    console.log(`${label}: slug=${slug} count=${jobs.length}${jobs.incomplete ? ' (incomplete)' : ''} | ${jobs.slice(0, 2).map((j) => `${j.title} @ ${j.location}`).join(' ; ')}`);
  } catch (e) { console.log(`${label}: FAILED ${e.message}`); }
  await new Promise((r) => setTimeout(r, 1000));
}
