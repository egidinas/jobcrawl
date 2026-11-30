// Chaos tests of one crawl (owner 2026-11-30: "Make the crawler a juggernaut, no error will block it ever"): a real crawl against a local
// HTTP server, with faults injected the crawl must survive. Each fault touches one board or one state file; every other board is applied.
//   - a board whose answer breaks the per-board step (JOBCRAWL_CHAOS_THROW_BOARD): skipped with a PROCESS_THROW triage row
//   - a board that answers 500, one that hangs past its budget, one whose host does not resolve: failed boards, counted, never fatal
//   - a companies entry without a name, or not an object: dropped with a line
//   - crawl-state.json and lifecycle/state.json that do not parse: set aside / read as absent, with a line
// No network beyond 127.0.0.1 (the unresolvable host is under .invalid, which never resolves).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const page = (title) => `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org', '@type': 'JobPosting', title, datePosted: '2026-11-20',
  description: `<p>We are hiring a ${title} in Berlin.</p>`,
  jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: 'Berlin', addressCountry: 'DE' } },
})}</script></head><body>${title}</body></html>`;

function serve() {
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const m = req.url.match(/^\/(\w+)\/(sitemap\.xml|job\/1)$/);
    if (!m) { res.statusCode = 404; return res.end('missing'); }
    if (m[1] === 'err') { res.statusCode = 500; return res.end('boom'); }
    if (m[1] === 'hang') return;   // never answers: the board's own budget ends it
    if (m[2] === 'sitemap.xml') { res.setHeader('content-type', 'application/xml'); return res.end(`<?xml version="1.0"?><urlset><url><loc>${base}/${m[1]}/job/1</loc></url></urlset>`); }
    res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(page(`Systems Engineer ${m[1]}`));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

const crawl = (args, env = {}) => new Promise((done) => {
  const p = spawn(process.execPath, [resolve(ROOT, 'crawler/crawl.mjs'), ...args], { cwd: ROOT, env: { ...process.env, JOBCRAWL_PROFILE: '', JOBCRAWL_RAW_DIR: '', MADE_LIFECYCLE: '', ...env } });
  let stdout = '', stderr = '';
  p.stdout.on('data', (c) => (stdout += c)); p.stderr.on('data', (c) => (stderr += c));
  p.on('close', (status) => done({ status, stdout, stderr }));
});

for (const lifecycle of ['', 'shadow']) test(`chaos (lifecycle ${lifecycle || 'off'}): a broken board, failing boards, a malformed entry and corrupt state files never stop the crawl; the good boards are applied`, async () => {
  const server = await serve();
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-chaos-'));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const prof = join(dir, 'profile'), data = join(dir, 'data'), out = join(dir, 'triage.jsonl');
    mkdirSync(prof, { recursive: true }); mkdirSync(join(data, 'lifecycle'), { recursive: true });
    writeFileSync(join(prof, 'profile.json'), JSON.stringify({ name: 'fixture', crawl: { companies_file: 'companies.json' } }));
    const board = (name, path, extra = {}) => ({ name, provider: 'sitemap', slug: `${base}/${path}/sitemap.xml`, url_pattern: '/job/', ...extra });
    writeFileSync(join(prof, 'companies.json'), JSON.stringify({
      title_filter: { positive: ['Engineer'], negative: [], seniority_boost: [] },
      location_filter: { allow: ['Berlin'], block_hard: [], allow_unknown: true },
      tracked_companies: [
        board('Alpha Co', 'alpha'),
        board('Boom Co', 'boom'),                                   // its answer is fine; the fault is injected into its per-board step
        board('Err Co', 'err'),                                     // HTTP 500
        board('Hang Co', 'hang', { timeout_ms: 800 }),              // never answers
        { name: 'Nxdomain Co', provider: 'sitemap', slug: 'http://no-such-host.invalid/sitemap.xml', url_pattern: '/job/' },
        { provider: 'sitemap', slug: `${base}/noname/sitemap.xml` },   // no name
        'not an object',
        board('Omega Co', 'omega', { interval_hours: 6 }),
      ],
    }));
    writeFileSync(join(data, 'crawl-state.json'), '{"Omega Co": "2026-11-30T00:00:00Z", ');   // truncated mid-write
    writeFileSync(join(data, 'lifecycle', 'state.json'), '{"urls": {');
    const t0 = Date.now();
    const r = await crawl(['--profile', prof, '--data', data, '--triage-out', out], { JOBCRAWL_CHAOS_THROW_BOARD: 'Boom Co', MADE_LIFECYCLE: lifecycle });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // the board that never answers does not keep the process alive after its work (it lingered ~90 s before, 30 Nov)
    assert.ok(Date.now() - t0 < 60000, `the crawl took ${Date.now() - t0} ms`);
    // the lines that say what was survived
    assert.match(r.stderr, /board Boom Co: its answer could not be applied \(chaos: fault injected into the per-board step\); skipped this cycle/);
    assert.match(r.stderr, /2 malformed companies entries skipped/);
    assert.match(r.stderr, /crawl-state\.json unreadable .* set aside as .*crawl-state\.json\.corrupt-/);
    assert.ok(readdirSync(data).some((f) => f.startsWith('crawl-state.json.corrupt-')), 'the corrupt state is kept aside');
    // every board has its triage row, the broken one as PROCESS_THROW
    const rows = Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((t) => [t.board, t]));
    assert.deepEqual(Object.keys(rows).sort(), ['Alpha Co', 'Boom Co', 'Err Co', 'Hang Co', 'Nxdomain Co', 'Omega Co']);
    assert.equal(rows['Boom Co'].code, 'PROCESS_THROW');
    for (const b of ['Err Co', 'Hang Co', 'Nxdomain Co']) assert.notEqual(rows[b].cls, 'OK', b);
    // the good boards were applied, the broken one was not
    const hist = readFileSync(join(data, 'scan-history.tsv'), 'utf8');
    assert.match(hist, /\/alpha\/job\/1\tAlpha Co\tSystems Engineer alpha/);
    assert.match(hist, /\/omega\/job\/1\tOmega Co\tSystems Engineer omega/);
    assert.doesNotMatch(hist, /\/boom\/job\/1/);
    // a second crawl over the state the first one left runs clean
    const r2 = await crawl(['--profile', prof, '--data', data], { MADE_LIFECYCLE: lifecycle });
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.doesNotMatch(r2.stderr, /crawl-state\.json unreadable/);
    assert.match(readFileSync(join(data, 'scan-history.tsv'), 'utf8'), /\/boom\/job\/1\tBoom Co/);
    assert.ok(existsSync(join(data, 'crawl-state.json')));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
