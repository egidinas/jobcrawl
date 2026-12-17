// Emits the JS<->Python contract fixture from the SAME checkout's crawler/canonical.mjs.
// Usage: node tests/hydration/gen_js_contract.mjs [out.json]   (no out.json = stdout). Run from anywhere; path is relative to this file.
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { writeFileSync } from 'node:fs';
const [,, outPath] = process.argv;
const here = dirname(fileURLToPath(import.meta.url));
const modPath = resolve(here, '../../crawler/canonical.mjs');
const { normalizeJob, computeGlobalId } = await import(pathToFileURL(modPath).href);
const idCases = [
  ['greenhouse', '4012345', 'https://boards.greenhouse.io/acme/jobs/4012345', 'https://boards.greenhouse.io/acme'],
  ['lever', 'ab12-CD34', 'https://jobs.lever.co/acme/ab12-CD34', ''],
  ['personio', '879512', 'https://acme.jobs.personio.com/job/879512', ''],
  ['personio', '1', 'https://WWW.Acme.jobs.personio.com/job/1', ''],
  ['personio', '2', '', 'https://acme.jobs.personio.de'],
  ['taleo', 'REQ-7', 'https://tbe.taleo.net/CH10/ats/careers/requisition.jsp?org=ACME&cws=1&rid=7', ''],
  ['jobvite', 'o5X1', 'https://jobs.jobvite.com/acme-corp/job/o5X1', ''],
  ['icims', '999', 'https://careers-acme.icims.com/jobs/999/job', ''],
  ['workday', 'R-100', 'https://ag.wd3.myworkdayjobs.com/Airbus/job/R-100', ''],
  ['Greenhouse', ' 77 ', '', ''],
];
const idOut = idCases.map(([t, id, url, boardUrl]) => ({ ats_type: t, ats_id: id, url, board_url: boardUrl, global_id: computeGlobalId(t, id, { url, boardUrl }) }));
const randomCases = [['greenhouse', null, ''], ['personio', '', 'https://a.jobs.personio.com/job/x'], ['lever', 'bad\tid', '']]
  .map(([t, id, url]) => ({ ats_type: t, ats_id: id, url, shape: computeGlobalId(t, id, { url, logger: { error() {} } }).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, '<uuid4>') }));
const empty = normalizeJob({}, { atsType: 'greenhouse', logger: { error() {} } }).canonical;
empty.global_id = String(empty.global_id).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, '<uuid4>');   // random fallback id: keep the shape only, so the fixture is deterministic
const clearanceInputs = ['SÜ2', ['Secret', ' NATO ', ''], { stated: true, level: 'Ü3' }, { stated: false }, { stated: true }, '', null, 7];
const clearance = clearanceInputs.map((c) => ({ input: c, expected: normalizeJob({ id: '1', title: 't', url: 'https://x.test/1', meta: { clearance: c } }, { atsType: 'greenhouse' }).canonical.enrichment.clearance }));
const out = { generated_by: 'tests/hydration/gen_js_contract.mjs', canonical_keys: Object.keys(empty), enrichment_keys: Object.keys(empty.enrichment),
  empty_defaults: empty, global_id_cases: idOut, global_id_random_shape_cases: randomCases, clearance_cases: clearance };
const text = JSON.stringify(out, null, 1) + '\n';
if (outPath) writeFileSync(outPath, text); else process.stdout.write(text);
