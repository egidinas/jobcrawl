// The own-path writer against the legacy crawl: two real crawl cycles (crawler/crawl.mjs, raw capture on, boards routed new) against a
// local HTTP server, snapshots after each (core/legacy/snap.mjs), then the own-path shadow of cycle 2 (core/legacy/shadow-run.mjs: its
// own read replayed from the capture, its own state, the legacy files written by core/legacy/writer.mjs). Every compared file must be
// identical, and the replay must not make a single request (the server counts them). No network beyond 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeSnapshot } from '../legacy/snap.mjs';
import { shadowCycle } from '../legacy/shadow-run.mjs';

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

test('own-path shadow: replayed read + own state + legacy-files writer = the legacy crawl\'s files, with no extra request', async () => {
  const state = { cycle: 1, requests: 0 };
  const server = await serve(state);
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-own-'));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const prof = join(dir, 'profile'), data = join(dir, 'data'), raw = join(dir, 'raw'), snaps = join(dir, 'snaps'), out = join(dir, 'own'), live = join(dir, 'live-shadow');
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
    writeFileSync(routing, JSON.stringify({ schema: 'routing/v1', kill_switch: false, allow_new: true, default: 'legacy', providers: {}, boards: { 'Alpha Space': 'new', 'Beta Orbital': 'new' } }));
    const env = { JOBCRAWL_RAW_DIR: raw, MADE_LIFECYCLE: 'shadow', JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routing, JOBCRAWL_SHADOW_DATA: live };
    const snap = () => takeSnapshot({ data, raw, routing, out: snaps, companies: join(prof, 'companies.json'), log: () => {} });

    const r1 = await crawl(prof, data, env);
    assert.equal(r1.status, 0, r1.stderr);
    const s1 = snap();
    assert.ok(s1, 'snapshot after cycle 1');
    // the live shadow store needs a baseline before the authority path decides (as on the NUC): the first cycle's hook made it
    await new Promise((r) => setTimeout(r, 1100));   // a new day stamp is not needed; a later mtime for last-new.json is
    state.cycle = 2;
    const r2 = await crawl(prof, data, env);
    assert.equal(r2.status, 0, r2.stderr);
    const s2 = snap();
    assert.ok(s2, 'snapshot after cycle 2');

    // fingerprint of every file of the live data folder and of the pre snapshot: the shadow must not change one byte or mtime of them
    const tree = (d) => { const o = {}; const walk = (p) => { for (const f of readdirSync(p, { withFileTypes: true })) { const q = join(p, f.name); if (f.isDirectory()) walk(q); else o[q] = `${createHash('sha1').update(readFileSync(q)).digest('hex')}@${statSync(q).mtimeMs}`; } }; walk(d); return o; };
    const dataBefore = tree(data), preBefore = tree(s1.dir);
    const before = state.requests;
    const rep = await shadowCycle({ pre: s1.dir, post: s2.dir, raw, data, profileDir: prof, out, log: () => {} });
    assert.equal(state.requests, before, 'the own path made no request: it read the cycle\'s capture');
    assert.deepEqual(tree(data), dataBefore, 'the live data folder is untouched');
    assert.deepEqual(tree(s1.dir), preBefore, 'the pre snapshot (hard links) is untouched');
    assert.equal(rep.boards_owned, 2);
    assert.deepEqual(rep.input, { same: 2, count_differs: 0, replay_failed: 0, legacy_failed: 0, both_failed: 0, skipped: 0, budget_cut_adopted: 0 });
    assert.deepEqual(rep.classes, {}, JSON.stringify(rep.classes, null, 1));
    assert.equal(rep.boards_identical, 2);
    const h = rep.files['scan-history.tsv'];
    assert.ok(h.compared >= 14 && h.identical === h.compared, JSON.stringify(h));
    assert.equal(rep.files['last-new.json'].legacy, 2, 'job 7 is new on both boards');
    assert.equal(rep.files['last-new.json'].identical, 2);
    assert.ok(rep.files.jd.own_written >= 2 && rep.files.jd.differ === 0 && rep.files.jd.legacy_only === 0, JSON.stringify(rep.files.jd));
    for (const f of ['lifecycle/state.json', 'admit-state.json', 'job-meta.json']) assert.equal(rep.files[f].identical, rep.files[f].compared, `${f}: ${JSON.stringify(rep.files[f])}`);
    const ev = rep.files['lifecycle events'];
    assert.ok(ev.legacy > 0 && ev.identical === ev.legacy && ev.own === ev.legacy, `lifecycle events: ${JSON.stringify(ev)}`);
    for (const k of ['open -> gone', 'open -> extra', 'new row (open)']) assert.ok(rep.transitions[k]?.n >= 2 && rep.transitions[k].identical === rep.transitions[k].n, `${k}: ${JSON.stringify(rep.transitions)}`);
    assert.ok(rep.decisions.closed_by_new >= 2, `the closes of job 2 come from the own state: ${JSON.stringify(rep.decisions)}`);
  } finally { server.close(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});
