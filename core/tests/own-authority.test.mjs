// Output authority "own" (core/legacy/own-route.mjs) in the live crawl: the same two crawl cycles run three ways against a local HTTP
// server: plain legacy, own keys present but not armed, and armed (both boards read by core/run-board.mjs and applied by
// core/legacy/board-processor.mjs). Unarmed must be byte-identical to legacy and log nothing; armed must write the same files.
// No network beyond 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRouting, validateRouting } from '../route/router.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const page = (board, title, city, posted = '2026-10-20') => `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org', '@type': 'JobPosting', title, datePosted: posted,
  description: `<p>${board} is hiring a ${title} in ${city}. Apply at ${board}, reference ${board}-${title.length}. ${'Long text about the role and the team. '.repeat(8)}</p>`,
  jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: city, addressCountry: 'DE' } },
})}</script></head><body>${title}</body></html>`;

// cycle 1: jobs 1-6 on each board; cycle 2: job 2 gone, job 7 new, job 3 retitled (new title fails the filter: a known row turns filtered)
const JOBS1 = { 1: ['Systems Engineer', 'Berlin'], 2: ['Test Engineer', 'Berlin'], 3: ['Senior Propulsion Engineer', 'Munich'], 4: ['Sales Manager', 'Berlin'], 5: ['Test Engineer', 'Paris'], 6: ['AIT Engineer', 'Bremen'] };
const JOBS2 = { 1: JOBS1[1], 3: ['Propulsion Sales Lead', 'Munich'], 4: JOBS1[4], 5: JOBS1[5], 6: JOBS1[6], 7: ['Senior Avionics Engineer', 'Berlin'] };

function serve(state) {
  const server = createServer((req, res) => {
    state.requests++;
    const m = req.url.match(/^\/(alpha|beta)\/(sitemap\.xml|job\/(\d))$/);
    const jobs = state.cycle === 1 ? JOBS1 : JOBS2;
    if (!m) { res.statusCode = 404; return res.end('missing'); }
    const base = `http://127.0.0.1:${server.address().port}`;
    if (m[2] === 'sitemap.xml') {
      res.setHeader('content-type', 'application/xml');
      return res.end(`<?xml version="1.0"?><urlset>${Object.keys(jobs).map((n) => `<url><loc>${base}/${m[1]}/job/${n}</loc><lastmod>2026-10-2${state.cycle}</lastmod></url>`).join('')}</urlset>`);
    }
    const j = jobs[m[3]];
    if (!j) { res.statusCode = 404; return res.end('gone'); }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page(m[1], ...j));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

const crawl = (prof, data, env) => new Promise((done) => {
  const p = spawn(process.execPath, [resolve(ROOT, 'crawler/crawl.mjs'), '--profile', prof, '--data', data, '--jd'], { cwd: ROOT, env: { ...process.env, JOBCRAWL_PROFILE: '', ...env } });
  let stdout = '', stderr = '';
  p.stdout.on('data', (c) => (stdout += c)); p.stderr.on('data', (c) => (stderr += c));
  p.on('close', (status) => done({ status, stdout, stderr }));
});


async function twoCycles(dir, routingObj, extraEnv = {}) {
  const state = { cycle: 1, requests: 0 };
  const server = await serve(state);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const prof = join(dir, 'profile'), data = join(dir, 'data'), live = join(dir, 'live-shadow');
    for (const d of [prof, data]) mkdirSync(d, { recursive: true });
    writeFileSync(join(prof, 'profile.json'), JSON.stringify({ name: 'fixture', crawl: { companies_file: 'companies.json' } }));
    writeFileSync(join(prof, 'companies.json'), JSON.stringify({
      title_filter: { positive: ['Engineer'], negative: ['Sales'], seniority_boost: ['Senior'] },
      location_filter: { allow: ['Berlin', 'Munich', 'Bremen'], block_hard: [], allow_unknown: true },
      tracked_companies: [
        { name: 'Alpha Space', provider: 'sitemap', slug: `${base}/alpha/sitemap.xml`, url_pattern: '/job/' },
        { name: 'Beta Orbital', provider: 'sitemap', slug: `${base}/beta/sitemap.xml`, url_pattern: '/job/' },
      ],
    }));
    const routing = join(dir, 'routing.json');
    writeFileSync(routing, JSON.stringify(routingObj));
    const env = { JOBCRAWL_RAW_DIR: '', MADE_LIFECYCLE: 'shadow', JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routing, JOBCRAWL_SHADOW_DATA: live, ...extraEnv };
    const r1 = await crawl(prof, data, env);
    assert.equal(r1.status, 0, r1.stderr);
    state.cycle = 2;
    const r2 = await crawl(prof, data, env);
    assert.equal(r2.status, 0, r2.stderr);
    return { data, logs: r1.stdout + r2.stdout, base };
  } finally { server.close(); }
}

// the files of a data folder with the run's own host/port and timestamps taken out
function outputs(data, base) {
  const norm = (t) => t.split(base).join('BASE');
  const read = (f) => norm(readFileSync(join(data, f), 'utf8'));
  const o = { history: read('scan-history.tsv'), lastNew: read('last-new.json'), jd: {} };
  for (const f of readdirSync(join(data, 'jd'))) { const t = read(join('jd', f)); o.jd[/\n- URL: (\S+)/.exec(t)?.[1] ?? f] = t; }   // file names hash the url (with the port): keyed by the url line
  o.jdCount = readdirSync(join(data, 'jd')).length;
  const lc = JSON.parse(readFileSync(join(data, 'lifecycle', 'state.json'), 'utf8')).urls;
  o.lifecycle = Object.keys(lc).sort().map((u) => `${norm(u)} ${lc[u].slice(0, 3).join('|')}`);
  const adm = JSON.parse(readFileSync(join(data, 'admit-state.json'), 'utf8'));
  o.admit = Object.keys(adm.urls).sort().map((u) => `${norm(u)} ${adm.urls[u].map(([i]) => adm.boards[i]).sort().join(',')}`);
  o.jobMeta = Object.keys(JSON.parse(readFileSync(join(data, 'job-meta.json'), 'utf8')).jobs).map(norm).sort();
  o.health = read('source-health.json'); o.guard = read('liveness-guard.json');
  return o;
}

const ROUTE = { schema: 'routing/v1', kill_switch: false, allow_new: true, default: 'legacy', providers: {}, boards: { 'Alpha Space': 'new', 'Beta Orbital': 'new' } };

test('routing: the own keys are valid routing/v1 for the deployed validator (older code ignores them)', () => {
  assert.deepEqual(validateRouting({ ...ROUTE, own_boards: ['Alpha Space'], own_armed: true }), []);
});

test('own authority: unarmed is byte-identical to legacy and silent; armed writes the same files from the new path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-own-auth-'));
  try {
    const legacy = await twoCycles(join(dir, 'legacy'), ROUTE);
    const unarmed = await twoCycles(join(dir, 'unarmed'), { ...ROUTE, own_boards: ['Alpha Space', 'Beta Orbital'], own_armed: false });
    const armed = await twoCycles(join(dir, 'armed'), { ...ROUTE, own_boards: ['Alpha Space', 'Beta Orbital', 'Gamma'], own_armed: true });
    const killed = await twoCycles(join(dir, 'killed'), { ...ROUTE, kill_switch: true, own_boards: ['Alpha Space', 'Beta Orbital'], own_armed: true });
    const captured = await twoCycles(join(dir, 'captured'), ROUTE, { JOBCRAWL_RAW_DIR: join(dir, 'raw') });
    const L = outputs(legacy.data, legacy.base);
    assert.ok(L.history.split('\n').length > 10 && L.jdCount >= 8, 'the fixture produced real outputs');
    assert.deepEqual(outputs(unarmed.data, unarmed.base), L, 'unarmed = legacy');
    assert.ok(!/\[own\]/.test(unarmed.logs), 'unarmed logs nothing about own');
    assert.ok(!/\[own\] boards owned/.test(killed.logs), 'the kill switch keeps every board legacy');
    assert.deepEqual(outputs(armed.data, armed.base), L, 'armed: the same files');
    assert.deepEqual(outputs(captured.data, captured.base), L, 'the raw capture (with its lines for 404s and failures) changes no crawl output');
    const idx = readdirSync(join(dir, 'raw', 'index')).map((f) => readFileSync(join(dir, 'raw', 'index', f), 'utf8')).join('');
    assert.match(idx, /"status":404,[^\n]*"nobody":true/, 'the removed job page (404) has an index line without a body');
    assert.match(armed.logs, /\[own\] boards owned 2, applied by the new path 2, closes by the new state \d+/);
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test('ownBoards: "*" owns every board routed new (pins and wide routes as the authority takes them); unarmed, killed or allow_new false own nothing', async () => {
  const { ownBoards } = await import('../legacy/own-route.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-own-route-'));
  try {
    const f = join(dir, 'routing.json');
    const own = (r, extra = {}) => { writeFileSync(f, JSON.stringify(r)); return ownBoards({ env: { JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: f, ...extra }, log: () => {} }); };
    const R = { ...ROUTE, boards: { A: 'new', B: 'new', C: 'legacy' } };
    const E = (name, provider = 'greenhouse') => ({ name, provider, slug: name.toLowerCase() });
    const o1 = own({ ...R, own_boards: ['*'], own_armed: true });
    assert.deepEqual(['A', 'B', 'C', 'D'].filter((n) => o1.has(E(n))), ['A', 'B'], 'pins only while wide_new is off');
    const o2 = own({ ...R, default: 'new', wide_new: 'baseline', own_boards: ['*'], own_armed: true });
    assert.deepEqual(['A', 'B', 'C', 'D'].filter((n) => o2.has(E(n))), ['A', 'B', 'D'], 'wide routes too; a legacy pin stays legacy');
    const o3 = own({ ...R, providers: { lever: 'new' }, wide_new: 'eligible', own_boards: ['*'], own_armed: true });
    assert.equal(o3.has(E('D', 'lever')), true, 'a provider route new');
    assert.equal(o3.has(E('D', 'greenhouse')), false);
    const o4 = own({ ...R, own_boards: ['A', 'C'], own_armed: true });
    assert.equal(o4.has(E('A')), true); assert.equal(o4.has(E('C')), false); assert.equal(o4.has(E('B')), false, 'not listed');
    assert.deepEqual([...o4.refused], ['C']);
    assert.equal(own({ ...R, own_boards: ['*'], own_armed: false }), null);
    assert.equal(own({ ...R, own_boards: ['*'], own_armed: true, kill_switch: true }), null);
    assert.equal(own({ ...R, own_boards: ['*'], own_armed: true }, { JOBCRAWL_ROUTE_KILL: '1' }), null);
    assert.equal(own({ ...R, own_boards: ['*'], own_armed: true, allow_new: false }), null);
    assert.equal(ownBoards({ env: { JOBCRAWL_ROUTING: f }, log: () => {} }), null, 'the shadow switch off: nothing owned');
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});
