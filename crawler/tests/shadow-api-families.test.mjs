// Shadow routing for the API provider families beyond Greenhouse (JOBCRAWLX batch 2: Ashby, Lever, Personio, Teamtailor; Greenhouse as the
// reference). Three crawl cycles on a frozen input through the real crawler/crawl.mjs + catalog.mjs, once unrouted and once with every
// family routed "shadow" by PROVIDER (routing.json providers map, the form used live), the posting lifecycle in shadow mode in both runs:
//   1 every file the board build reads is byte-identical, and the shadow writes nothing into the data folder;
//   2 the employer requests are the same multiset (the shadow is a tee of the cycle's own answers: no extra request);
//   3 jobcrawl ledger-shadow over that run's own lifecycle state and shadow store records a same-fetch pass per board and cycle, with the
//     board's provider and route, and three passes make every board eligible.
// Fixture edge cases: a title-filtered posting per board, an Ashby posting with isListed:false, a Teamtailor posting only in the RSS feed,
// a Personio tenant without the XML feed (HTML list fallback). Child processes, no network.
//   Run: node --test crawler/tests/shadow-api-families.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BOARD_INPUTS = ['scan-history.tsv', 'catalog.json', 'job-meta.json', 'title-released.tsv'];
const FAMILIES = { Gh: 'greenhouse', Ash: 'ashby', Lev: 'lever', Pers: 'personio', PersHtml: 'personio', Tt: 'teamtailor' };

function profileDir() {
  const d = mkdtempSync(join(tmpdir(), 'saf-prof-'));
  writeFileSync(join(d, 'profile.json'), JSON.stringify({ name: 'saf', crawl: { companies_file: 'companies.json', robots: 'advisory' } }));
  writeFileSync(join(d, 'companies.json'), JSON.stringify({
    title_filter: { positive: ['Engineer'], negative: ['Intern'] },
    location_filter: { allow_unknown: true, block_hard: [], allow: ['Germany'] },
    tracked_companies: [
      { name: 'Gh', careers_url: 'https://boards.greenhouse.io/gh', provider: 'greenhouse', slug: 'gh', enabled: true },
      { name: 'Ash', careers_url: 'https://jobs.ashbyhq.com/ash', provider: 'ashby', slug: 'ash', enabled: true },
      { name: 'Lev', careers_url: 'https://jobs.lever.co/lev', provider: 'lever', slug: 'lev', enabled: true },
      { name: 'Pers', careers_url: 'https://pers.jobs.personio.de', provider: 'personio', slug: 'pers', enabled: true },
      { name: 'PersHtml', careers_url: 'https://pershtml.jobs.personio.de', provider: 'personio', slug: 'pershtml', enabled: true },
      { name: 'Tt', careers_url: 'https://tt.teamtailor.com', provider: 'teamtailor', slug: 'tt', enabled: true },
      { name: 'Other', careers_url: 'https://jobs.smartrecruiters.com/other', provider: 'smartrecruiters', slug: 'other', enabled: true },
    ],
  }));
  return d;
}

// fetch stub (--import): answers per provider from the cycle number SAF_CYCLE; every requested URL is appended to SAF_REQ_LOG.
// Cycle 2 drops the third posting of every board, cycle 3 adds a fourth. Anything else (robots.txt, detail pages) is a 404.
function stubFile() {
  const f = join(mkdtempSync(join(tmpdir(), 'saf-stub-')), 'stub.mjs');
  writeFileSync(f, `
import { appendFileSync } from 'node:fs';
const cyc = Number(process.env.SAF_CYCLE || 1);
const titles = () => { let t = ['Systems Engineer', 'Test Engineer', 'Optics Engineer', 'Intern Engineering']; if (cyc >= 2) t = t.filter((x) => x !== 'Optics Engineer'); if (cyc >= 3) t = [...t, 'Thermal Engineer']; return t; };
const ids = (t) => 1000 + ['Systems Engineer', 'Test Engineer', 'Optics Engineer', 'Intern Engineering', 'Thermal Engineer'].indexOf(t);
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const text = (s, type) => new Response(s, { status: 200, headers: { 'content-type': type } });
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
globalThis.fetch = async (url, init) => {
  const u = String(url?.url ?? url);
  if (process.env.SAF_REQ_LOG) appendFileSync(process.env.SAF_REQ_LOG, (init?.method || 'GET') + ' ' + u + '\\n');
  let m;
  if ((m = u.match(/boards-api\\.greenhouse\\.io\\/v1\\/boards\\/(\\w+)\\/jobs/))) {
    const jobs = titles().map((t) => ({ id: ids(t), title: t, absolute_url: 'https://boards.greenhouse.io/' + m[1] + '/jobs/' + ids(t), location: { name: 'Munich, Germany' },
      updated_at: '2026-11-20T10:00:00Z', first_published: '2026-11-01T10:00:00Z', content: 'About ' + t }));
    return json({ jobs, meta: { total: jobs.length } });
  }
  if ((m = u.match(/api\\.ashbyhq\\.com\\/posting-api\\/job-board\\/(\\w+)/))) {
    const jobs = titles().map((t) => ({ id: 'a' + ids(t), title: t, jobUrl: 'https://jobs.ashbyhq.com/' + m[1] + '/a' + ids(t), location: 'Munich, Germany', secondaryLocations: [],
      department: 'Eng', publishedAt: '2026-11-01T10:00:00Z', descriptionPlain: 'About ' + t, isListed: true }));
    jobs.push({ id: 'hidden', title: 'Hidden Engineer', jobUrl: 'https://jobs.ashbyhq.com/' + m[1] + '/hidden', location: 'Munich, Germany', isListed: false, descriptionPlain: 'x' });
    return json({ jobs });
  }
  if ((m = u.match(/api(?:\\.eu)?\\.lever\\.co\\/v0\\/postings\\/(\\w+)/))) {
    return json(titles().map((t) => ({ id: 'l' + ids(t), text: t, hostedUrl: 'https://jobs.lever.co/' + m[1] + '/l' + ids(t), categories: { location: 'Munich, Germany', team: 'Eng' },
      createdAt: Date.UTC(2026, 10, 1), descriptionPlain: 'About ' + t, lists: [] })));
  }
  if ((m = u.match(/^https:\\/\\/(\\w+)\\.jobs\\.personio\\.de\\/(xml)?$/))) {
    if (m[1] === 'pershtml') {
      if (m[2]) return new Response('feed disabled', { status: 404 });
      return text('<html><body>' + titles().map((t) => '<a href="/job/' + ids(t) + '"><div class="jb-title">' + esc(t) + ' | Munich, Germany</div></a>').join('') + '</body></html>', 'text/html');
    }
    if (!m[2]) return new Response('not found', { status: 404 });
    return text('<?xml version="1.0"?><workzag-jobs>' + titles().map((t) => '<position><id>' + ids(t) + '</id><name>' + esc(t) + '</name><office>Munich, Germany</office><department>Eng</department><createdAt>2026-11-01T10:00:00+00:00</createdAt>'
      + '<jobDescriptions><jobDescription><name>Role</name><value>About ' + esc(t) + '</value></jobDescription></jobDescriptions></position>').join('') + '</workzag-jobs>', 'application/xml');
  }
  if ((m = u.match(/^https:\\/\\/(\\w+)\\.teamtailor\\.com\\/jobs\\.(json|rss)$/))) {
    const link = (t) => 'https://' + m[1] + '.teamtailor.com/jobs/' + (7000000 + ids(t)) + '-' + t.toLowerCase().replace(/\\W+/g, '-');
    if (m[2] === 'json') return text(JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', items: titles().map((t) => ({ id: link(t), url: link(t), title: t, content_html: '<p>About ' + esc(t) + '</p>',
      date_published: '2026-11-01T10:00:00Z', _jobposting: { identifier: { value: String(7000000 + ids(t)) }, jobLocation: { address: { addressLocality: 'Munich', addressCountry: 'Germany' } } } })) }), 'application/feed+json');
    const rssOnly = 'Feed Engineer';   // only in the RSS: the JSON feed decides the posting set (teamtailorMerge), so the shadow must not see it either
    const items = [...titles(), rssOnly].map((t) => '<item><title>' + esc(t) + '</title><link>' + (t === rssOnly ? 'https://' + m[1] + '.teamtailor.com/jobs/7009999-feed-engineer' : link(t)) + '</link>'
      + '<pubDate>Sat, 01 Nov 2026 10:00:00 +0000</pubDate><description>About</description><department>Eng</department><city>Munich</city><country>Germany</country></item>').join('');
    return text('<?xml version="1.0"?><rss><channel>' + items + '</channel></rss>', 'application/rss+xml');
  }
  if ((m = u.match(/api\\.smartrecruiters\\.com\\/v1\\/companies\\/(\\w+)\\/postings\\?/))) {
    const content = titles().map((t) => ({ id: 's' + ids(t), name: t, location: { city: 'Munich', country: 'de' }, releasedDate: '2026-11-01T10:00:00Z' }));
    return json({ totalFound: content.length, content });
  }
  return new Response('not found', { status: 404 });
};
`);
  return f;
}

const files = (d) => readdirSync(d, { recursive: true }).map(String).filter((f) => statSync(join(d, f)).isFile());

// one crawler script under the fetch stub; the shadow and routing variables are cleared unless the run sets them
function script(name, args, data, prof, stub, cyc, env) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(stub).href, resolve(ROOT, 'crawler', name), '--profile', prof, '--data', data, ...args], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, JOBCRAWL_PROFILE: '', JOBCRAWL_RAW_DIR: '', JOBCRAWL_SHADOW: '', JOBCRAWL_ROUTING: '', JOBCRAWL_SHADOW_DATA: '', JOBCRAWL_ROUTE_KILL: '', MADE_LIFECYCLE: 'shadow', SAF_CYCLE: String(cyc), ...env } });
  assert.equal(r.status, 0, `cycle ${cyc} ${name}: ${r.stderr}\n${r.stdout.slice(-800)}`);
  return r;
}
const crawlCycle = (data, prof, stub, cyc, env) => script('crawl.mjs', ['--force-due'], data, prof, stub, cyc, env);
const catalog = (data, prof, stub, cyc, env) => script('catalog.mjs', [], data, prof, stub, cyc, env);

const NO_NET = join(mkdtempSync(join(tmpdir(), 'saf-nonet-')), 'nonet.mjs');
writeFileSync(NO_NET, "globalThis.fetch = () => { process.exit(99); };\nimport dns from 'node:dns'; dns.lookup = () => { process.exit(99); };\n");
const ledgerShadow = (args) => spawnSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(NO_NET).href, join(ROOT, 'cli', 'jobcrawl.mjs'), 'ledger-shadow', ...args, '--json'],
  { encoding: 'utf8', env: { ...process.env, JOBCRAWL_ROUTING: '' }, input: '' });

test('shadow by provider for ashby/lever/personio/teamtailor (+greenhouse): outputs byte-identical, same employer requests, same-fetch ledger passes', () => {
  const prof = profileDir(), stub = stubFile();
  const dir = mkdtempSync(join(tmpdir(), 'saf-run-'));
  const routing = join(dir, 'routing.json');
  writeFileSync(routing, JSON.stringify({ schema: 'routing/v1', kill_switch: false, allow_new: false, default: 'legacy',
    providers: { greenhouse: 'shadow', ashby: 'shadow', lever: 'shadow', personio: 'shadow', teamtailor: 'shadow' } }));
  const store = join(dir, 'shadow-store'), ledger = join(dir, 'ledger.json');
  const run = { off: { data: mkdtempSync(join(tmpdir(), 'saf-off-')), log: join(dir, 'req-off.log') }, shadow: { data: mkdtempSync(join(tmpdir(), 'saf-sh-')), log: join(dir, 'req-shadow.log') } };
  const ledgerRuns = [];
  for (const cyc of [1, 2, 3]) {
    crawlCycle(run.off.data, prof, stub, cyc, { SAF_REQ_LOG: run.off.log });
    catalog(run.off.data, prof, stub, cyc, {});
    const r = crawlCycle(run.shadow.data, prof, stub, cyc, { SAF_REQ_LOG: run.shadow.log, JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routing, JOBCRAWL_SHADOW_DATA: store });
    assert.match(r.stdout + r.stderr, /\[shadow\] boards shadowed 6, legacy 1, skipped 0, slow \d+, over budget 0, low memory 0, failed 0/, `cycle ${cyc} hook line`);
    catalog(run.shadow.data, prof, stub, cyc, {});
    const l = ledgerShadow(['--shadow', store, '--lifecycle', join(run.shadow.data, 'lifecycle', 'state.json'), '--ledger', ledger, '--routing', routing, '--companies', join(prof, 'companies.json')]);
    assert.equal(l.status, 0, l.stderr);
    ledgerRuns.push(JSON.parse(l.stdout));
  }

  // 1 byte identity of what the board build reads; nothing written by the shadow into the data folder
  const hist = readFileSync(join(run.off.data, 'scan-history.tsv'), 'utf8');
  for (const b of ['ashbyhq.com/ash/a1002', 'lever.co/lev/l1002', 'pers.jobs.personio.de/job/1002', 'pershtml.jobs.personio.de/job/1002', 'teamtailor.com/jobs/7001002']) {
    assert.match(hist, new RegExp(`${b.replace(/[.]/g, '\\.')}[^\\n]*\\tgone\\t`), `the fixture exercises the gone logic (${b})`);
  }
  for (const f of BOARD_INPUTS) {
    if (!existsSync(join(run.off.data, f)) && !existsSync(join(run.shadow.data, f))) continue;
    if (f === 'job-meta.json') {
      const j = (d) => JSON.parse(readFileSync(join(d, f), 'utf8')).jobs;
      assert.deepEqual(j(run.shadow.data), j(run.off.data), `${f} jobs differ between unrouted and shadow`);
      continue;
    }
    assert.ok(readFileSync(join(run.off.data, f)).equals(readFileSync(join(run.shadow.data, f))), `${f} differs between unrouted and shadow`);
  }
  const jd = (d) => (existsSync(join(d, 'jd')) ? files(join(d, 'jd')).sort() : []);
  assert.deepEqual(jd(run.shadow.data), jd(run.off.data));
  for (const f of jd(run.off.data)) assert.ok(readFileSync(join(run.off.data, 'jd', f)).equals(readFileSync(join(run.shadow.data, 'jd', f))), `jd/${f} differs`);
  // lifecycle event files are named by their write second (two cycles may share one): compared as a set of names
  const fileSet = (d) => [...new Set(files(d).map((f) => f.replace(/ev-\d{8}T\d{6}/, 'ev-<time>')))].sort();
  assert.deepEqual(fileSet(run.shadow.data), fileSet(run.off.data), 'the same file set: the shadow adds nothing to the data folder');

  // 2 no extra employer requests: the same requests, same counts
  const reqs = (f) => readFileSync(f, 'utf8').trim().split('\n').sort();
  assert.deepEqual(reqs(run.shadow.log), reqs(run.off.log), 'employer requests differ with the shadow armed');
  assert.ok(reqs(run.off.log).some((l) => l.includes('/jobs.rss')) && reqs(run.off.log).some((l) => l.includes('pershtml.jobs.personio.de/xml')), 'fixture reached the feeds');

  // the shadow store holds the five routed families' boards, not the smartrecruiters one, with the legacy answer's posting set
  for (const [board, provider] of Object.entries(FAMILIES)) {
    const st = JSON.parse(readFileSync(join(store, 'boards', readdirSync(join(store, 'boards')).find((k) => k.startsWith(board.toLowerCase() + '-')), 'state.json'), 'utf8'));
    const open = Object.values(st.postings).filter((p) => p.status === 'open').map((p) => p.title).sort();
    assert.deepEqual(open, ['Intern Engineering', 'Systems Engineer', 'Test Engineer', 'Thermal Engineer'], `${board} (${provider}) open postings in the shadow`);
    assert.ok(!Object.values(st.postings).some((p) => /Hidden|Feed Engineer/.test(p.title)), `${board}: unlisted / RSS-only postings stay out`);
  }
  assert.ok(!readdirSync(join(store, 'boards')).some((k) => k.startsWith('other-')), 'an unrouted provider is not shadowed');

  // 3 same-fetch parity per cycle: one pass per board and cycle, provider and route recorded, eligible after three
  for (const [i, l] of ledgerRuns.entries()) {
    assert.deepEqual(l.verdicts, { pass: 6 }, `cycle ${i + 1} verdicts ${JSON.stringify(l)}`);
    assert.deepEqual(l.failing, []);
  }
  assert.equal(ledgerRuns[1].ledger.eligible, 0, 'two passes are not enough');
  assert.equal(ledgerRuns[2].ledger.eligible, 6, 'three consecutive same-fetch passes make every board eligible');
  const L = JSON.parse(readFileSync(ledger, 'utf8'));
  for (const [board, provider] of Object.entries(FAMILIES)) {
    assert.equal(L.boards[board].provider, provider, `${board} provider`);
    assert.equal(L.boards[board].route, 'shadow', `${board} route by provider`);
    assert.equal(L.boards[board].parity.length, 3);
  }
  // a rerun over the same fetch records nothing (each legacy fetch counts once)
  const again = ledgerShadow(['--shadow', store, '--lifecycle', join(run.shadow.data, 'lifecycle', 'state.json'), '--ledger', ledger, '--routing', routing, '--companies', join(prof, 'companies.json')]);
  assert.equal(JSON.parse(again.stdout).recorded, 0);
});
