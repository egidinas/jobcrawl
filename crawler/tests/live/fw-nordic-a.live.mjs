// Live check (not part of the test suite): node crawler/tests/live/fw-nordic-a.live.mjs
import { fwNordicAProviders as P } from '../../providers-fw-nordic-a.mjs';
const cases = [
  ['hrmanager', 'olofsfors_tr'], ['hrmanager', 'stromsholmen_tr'], ['hrmanager', 'alandsbanken'], ['hrmanager', 'ecolog'],
  ['hrmanager', 'oneco'], ['hrmanager', 'oneconetworks'], ['hrmanager', 'flygbra'], ['talentech', 'elcarenordic'],
];
for (const [p, slug] of cases) {
  try {
    const jobs = await P[p].fetch(slug);
    console.log(`${p}:${slug} ${jobs.length} jobs; ${jobs.slice(0, 2).map((j) => j.title).join(' | ')}`);
  } catch (e) { console.log(`${p}:${slug} ERROR ${e.message}`); }
  await new Promise((r) => setTimeout(r, 1100));
}
