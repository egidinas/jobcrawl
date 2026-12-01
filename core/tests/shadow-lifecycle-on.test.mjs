// The own-path shadow with the live crawl on MADE_LIFECYCLE=on (1 Dec 2026: the own path disarmed on 47 / 411 / 117 rows "legacy open /
// own gone"). With the lifecycle on, the crawl keeps a missed posting open until K counted misses and the time floor; the own writer ran
// with the lifecycle hard-wired to 'shadow' and closed it at once. The shadow now runs with the live crawl's mode: explicit
// (--lifecycle) or read from the cycle log that ran the crawl. Two real crawl cycles against 127.0.0.1, job 2 missed once in cycle 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeSnapshot } from '../legacy/snap.mjs';
import { shadowCycle, liveLifecycleMode } from '../legacy/shadow-run.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const page = (board, title) => `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org', '@type': 'JobPosting', title, datePosted: '2026-10-20',
  description: `<p>${board} is hiring a ${title} in Berlin. ${'Long text about the role and the team. '.repeat(8)}</p>`,
  jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: 'Berlin', addressCountry: 'DE' } },
})}</script></head><body>${title}</body></html>`;
const JOBS1 = { 1: 'Systems Engineer', 2: 'Test Engineer', 3: 'AIT Engineer' };
const JOBS2 = { 1: JOBS1[1], 3: JOBS1[3], 4: 'Avionics Engineer' };

function serve(state) {
  const server = createServer((req, res) => {
    const m = req.url.match(/^\/(alpha)\/(sitemap\.xml|job\/(\d))$/);
    const jobs = state.cycle === 1 ? JOBS1 : JOBS2;
    if (!m) { res.statusCode = 404; return res.end('missing'); }
    const base = `http://127.0.0.1:${server.address().port}`;
    if (m[2] === 'sitemap.xml') { res.setHeader('content-type', 'application/xml'); return res.end(`<?xml version="1.0"?><urlset>${Object.keys(jobs).map((n) => `<url><loc>${base}/${m[1]}/job/${n}</loc></url>`).join('')}</urlset>`); }
    if (!jobs[m[3]]) { res.statusCode = 404; return res.end('gone'); }
    res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(page(m[1], jobs[m[3]]));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}
const crawl = (prof, data, env) => new Promise((done) => {
  const p = spawn(process.execPath, [resolve(ROOT, 'crawler/crawl.mjs'), '--profile', prof, '--data', data, '--jd'], { cwd: ROOT, env: { ...process.env, JOBCRAWL_PROFILE: '', ...env } });
  let stdout = '', stderr = '';
  p.stdout.on('data', (c) => (stdout += c)); p.stderr.on('data', (c) => (stderr += c));
  p.on('close', (status) => done({ status, stdout, stderr }));
});

test('own-path shadow with the live lifecycle on: a missed posting stays open in both writers (explicit and from the cycle log); the old hard-wired shadow mode shows the 1 Dec diff', async () => {
  const state = { cycle: 1 };
  const server = await serve(state);
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-own-lc-'));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const prof = join(dir, 'profile'), data = join(dir, 'data'), raw = join(dir, 'raw'), snaps = join(dir, 'snaps'), live = join(dir, 'live-shadow'), logs = join(dir, 'cycle-logs');
    for (const d of [prof, data, logs]) mkdirSync(d, { recursive: true });
    writeFileSync(join(prof, 'profile.json'), JSON.stringify({ name: 'fixture', crawl: { companies_file: 'companies.json' } }));
    writeFileSync(join(prof, 'companies.json'), JSON.stringify({
      title_filter: { positive: ['Engineer'], negative: [], seniority_boost: [] }, location_filter: { allow: ['Berlin'], block_hard: [], allow_unknown: true },
      tracked_companies: [{ name: 'Alpha Space', provider: 'sitemap', slug: `${base}/alpha/sitemap.xml`, url_pattern: '/job/' },
        // a board that fails in both cycles, on a provider whose host comes from the slug url (1 Dec: METAVONICS, intervieweb, host '')
        { name: 'Dead Co', provider: 'intervieweb', slug: `${base}/dead/en/career` }],
    }));
    const routing = join(dir, 'routing.json');
    writeFileSync(routing, JSON.stringify({ schema: 'routing/v1', kill_switch: false, allow_new: true, default: 'legacy', providers: {}, boards: { 'Alpha Space': 'new', 'Dead Co': 'new' } }));
    const env = { JOBCRAWL_RAW_DIR: raw, MADE_LIFECYCLE: 'on', JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routing, JOBCRAWL_SHADOW_DATA: live };
    const snap = () => takeSnapshot({ data, raw, routing, out: snaps, companies: join(prof, 'companies.json'), log: () => {} });
    assert.equal((await crawl(prof, data, env)).status, 0);
    const s1 = snap();
    await new Promise((r) => setTimeout(r, 1100));
    state.cycle = 2;
    const cycleStart = new Date().toISOString();
    const r2 = await crawl(prof, data, env);
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /\[lifecycle\] mode on/);
    const s2 = snap();
    const hist = readFileSync(join(data, 'scan-history.tsv'), 'utf8');
    assert.match(hist, /\/alpha\/job\/2\t.*\topen/, 'the live crawl keeps job 2 open after one miss');
    // the cycle log of that crawl, as nuc_cycle.sh writes it (start line, then the crawl's own output)
    writeFileSync(join(logs, 'cycle_2026-12-01_08-00.log'), `${cycleStart} [cycle] start: code x\n${r2.stdout}`);
    writeFileSync(join(logs, 'cycle_2026-11-30_08-00.log'), `2026-11-30T08:00:00+01:00 [cycle] start: code x\n[lifecycle] start: mode shadow, 0 urls in state\n`);

    const run = (extra, name) => shadowCycle({ pre: s1.dir, post: s2.dir, raw, data, profileDir: prof, out: join(dir, `own-${name}`), log: () => {}, ...extra });
    const old = await run({ lifecycle: 'shadow' }, 'old');
    assert.ok(old.classes['history: status legacy open / own gone']?.n >= 1, `the old behaviour: ${JSON.stringify(old.classes)}`);
    const explicit = await run({ lifecycle: 'on' }, 'explicit');
    assert.deepEqual(explicit.classes, {}, JSON.stringify(explicit.classes, null, 1));
    assert.equal(explicit.lifecycle.mode, 'on');
    const fromLog = await run({ cycleLogs: logs }, 'log');
    assert.deepEqual(fromLog.classes, {}, JSON.stringify(fromLog.classes, null, 1));
    assert.deepEqual(fromLog.lifecycle, { mode: 'on', from: 'cycle_2026-12-01_08-00.log' });
  } finally { server.close(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
});

test('liveLifecycleMode: explicit wins; else the newest cycle log started before the post time; else shadow', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-lcmode-'));
  try {
    writeFileSync(join(dir, 'cycle_a.log'), '2026-12-01T07:00:00+00:00 [cycle] start: x\n[lifecycle] start: mode shadow, 1 urls in state\n');
    writeFileSync(join(dir, 'cycle_b.log'), '2026-12-01T08:00:00+00:00 [cycle] start: x\n[lifecycle] mode on: the crawl closes a posting only at 3 counted misses\n');
    writeFileSync(join(dir, 'cycle_c.log'), '2026-12-01T09:00:00+00:00 [cycle] start: x\n[lifecycle] start: mode off\n');   // after the post: ignored
    writeFileSync(join(dir, 'skips.log'), 'not a cycle log\n');
    const post = Date.parse('2026-12-01T08:30:00Z');
    assert.deepEqual(liveLifecycleMode({ cycleLogs: dir, postMs: post }), { mode: 'on', from: 'cycle_b.log' });
    assert.deepEqual(liveLifecycleMode({ cycleLogs: dir, postMs: Date.parse('2026-12-01T07:30:00Z') }), { mode: 'shadow', from: 'cycle_a.log' });
    assert.deepEqual(liveLifecycleMode({ explicit: 'shadow', cycleLogs: dir, postMs: post }), { mode: 'shadow', from: 'explicit' });
    assert.deepEqual(liveLifecycleMode({ cycleLogs: join(dir, 'none'), postMs: post }), { mode: 'shadow', from: 'default' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
