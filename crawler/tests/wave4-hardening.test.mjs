// Targeted tests for Wave 4 hardening:
//   - CLI --help / -h exits 0 with no profile, network, or file side effects
//   - Corrupt state JSON fails fast instead of silently returning {} / []
//   - Provider page-1 outages throw instead of returning []
//   - Sitemap transient page errors are not cached as { job: null }
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLabels } from '../board-labels.mjs';
import { loadCatalogueNames } from '../relevance.mjs';
import { providers, setCacheDir, loadSitemapCache } from '../providers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

for (const script of ['crawler/crawl.mjs', 'crawler/run.mjs', 'crawler/ats-resolve.mjs', 'crawler/contacts.mjs', 'crawler/discover.mjs']) {
  for (const flag of ['--help', '-h']) {
    test(`${script} ${flag} exits 0 without touching disk or requiring a profile`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'jc-help-'));
      try {
        const r = spawnSync(process.execPath, [resolve(ROOT, script), flag], {
          cwd: dir,
          env: { ...process.env, JOBCRAWL_PROFILE: '' },
          encoding: 'utf8',
          timeout: 10000,
        });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(r.stdout.trim().length > 0, 'prints usage');
        assert.deepEqual(readdirSync(dir), [], 'writes no files');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test('loadLabels: missing file returns {}, corrupt JSON throws SyntaxError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-labels-'));
  try {
    assert.deepEqual(loadLabels(dir), {});
    writeFileSync(join(dir, 'board-labels.json'), '{corrupt');
    assert.throws(() => loadLabels(dir), SyntaxError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadCatalogueNames: missing file returns [], corrupt JSON throws SyntaxError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-cat-'));
  try {
    assert.deepEqual(loadCatalogueNames(join(dir, 'missing.json')), []);
    const f = join(dir, 'catalogue.json');
    writeFileSync(f, '{not json');
    assert.throws(() => loadCatalogueNames(f), SyntaxError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catalog.mjs fails fast on corrupt job-meta.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-catalog-'));
  try {
    writeFileSync(join(dir, 'scan-history.tsv'), 'url\tcompany\ttitle\tlocation\tfirst_seen\tlast_seen\tstatus\tposted\n');
    writeFileSync(join(dir, 'job-meta.json'), '{broken');
    const r = spawnSync(process.execPath, [resolve(ROOT, 'crawler/catalog.mjs'), '--data', dir], {
      cwd: ROOT,
      env: { ...process.env, JOBCRAWL_PROFILE: '' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /SyntaxError|JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('providers.umantis and providers.prospective throw on page-1 HTTP 500 instead of returning []', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('down', { status: 500 });
  try {
    await assert.rejects(() => providers.umantis.fetch('5312'), /HTTP 500/);
    await assert.rejects(() => providers.prospective.fetch('acme'), /HTTP 500/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('providers.sitemap does not cache transient HTTP 500 page errors as job: null', async () => {
  let failJob = true;
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === '/sitemap.xml') {
      res.setHeader('content-type', 'application/xml');
      return res.end(`<urlset><url><loc>${base}/job/1</loc><lastmod>2026-12-01</lastmod></url></urlset>`);
    }
    if (failJob) { res.statusCode = 500; return res.end('temporary error'); }
    res.setHeader('content-type', 'text/html');
    res.end(`<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Optics Engineer', datePosted: '2026-12-01', description: 'Role' })}</script></head></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'jc-sm-'));
  setCacheDir(dir);
  try {
    const slug = `http://127.0.0.1:${server.address().port}/sitemap.xml`;
    const first = await providers.sitemap.fetch(slug, { url_pattern: '/job/' });
    assert.equal(first.length, 0);
    const cache = loadSitemapCache(slug);
    assert.equal(Object.keys(cache).length, 0, 'transient error must not be cached');
    failJob = false;
    const second = await providers.sitemap.fetch(slug, { url_pattern: '/job/' });
    assert.equal(second.length, 1);
    assert.equal(second[0].title, 'Optics Engineer');
  } finally {
    setCacheDir(null);
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const script of ['crawler/crawl.mjs', 'crawler/run.mjs', 'cli/jobcrawl.mjs']) {
  test(`${script} refuses missing --data values before opening a profile or using defaults`, () => {
    const cmd = script.startsWith('cli/') ? ['run'] : [];
    for (const tail of [[], ['--json']]) {
      const r = spawnSync(process.execPath, [resolve(ROOT, script), ...cmd, '--data', ...tail],
        { encoding: 'utf8', env: { ...process.env, JOBCRAWL_PROFILE: '' } });
      assert.equal(r.status, 2);
      assert.match(r.stderr + r.stdout, /--data/);
      if (cmd.length && tail.length) assert.match(JSON.parse(r.stdout).error, /--data/);
    }
  });
}

for (const script of ['crawler/crawl.mjs', 'crawler/run.mjs']) {
  test(`${script} accepts an environment-only profile`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'jc-env-'));
    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, 'profile.json'), JSON.stringify({ data_dir: 'data', crawl: { companies_file: 'empty.json' } }));
    writeFileSync(join(dir, 'empty.json'), '{"tracked_companies":[]}');
    const run = profile => spawnSync(process.execPath, [resolve(ROOT, script)], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, JOBCRAWL_PROFILE: profile, JOBCRAWL_COMPANIES_OVERLAY: '' },
    });
    assert.equal(run('').status, 2);
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
  });
}
