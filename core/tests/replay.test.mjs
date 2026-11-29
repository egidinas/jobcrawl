// The raw-capture replay (core/legacy/replay.mjs): stored answers, bodiless lines (error status, redirect, failure), the bare 304 under
// the conditional cache, and a request the capture lacks (synthetic 404, never the network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeReplayFetch } from '../legacy/replay.mjs';

test('replay: stored bodies in order, bodiless lines as captured, bare 304 skipped, misses answered 404 without a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobcrawl-replay-'));
  try {
    const put = (text) => { const sha = createHash('sha256').update(text).digest('hex'); mkdirSync(join(dir, sha.slice(0, 2)), { recursive: true }); writeFileSync(join(dir, sha.slice(0, 2), `${sha}.gz`), gzipSync(text)); return sha; };
    const a = put('{"jobs":[1]}'), b = put('{"jobs":[1,2]}'), c = put('{"cached":true}');
    const rows = [
      { url: 'https://x.test/api', method: 'GET', status: 200, ct: 'application/json', sha256: a },
      { url: 'https://x.test/api', method: 'GET', status: 200, ct: 'application/json', sha256: b },
      { url: 'https://x.test/old', method: 'GET', status: 301, location: 'https://x.test/new', nobody: true },
      { url: 'https://x.test/hop', method: 'GET', status: 308, location: '/api', nobody: true },
      { url: 'https://x.test/gone', method: 'GET', status: 404, ct: 'text/html', nobody: true },
      { url: 'https://x.test/down', method: 'GET', status: 0, error: 'ECONNRESET', nobody: true },
      { url: 'https://x.test/cond', method: 'GET', status: 304, ct: '', nobody: true },
      { url: 'https://x.test/dwr', method: 'POST', status: 200, ct: 'text/javascript', sha256: a, req: 'callCount=1\nscriptSessionId=AAAA123\nc0-param0=x' },
      { url: 'https://x.test/cond', method: 'GET', status: 200, ct: 'application/json', cache: 'revalidated', sha256: c },
    ];
    const rp = makeReplayFetch(rows, dir);
    assert.deepEqual(await (await rp.fetch('https://x.test/api')).json(), { jobs: [1] });
    assert.deepEqual(await (await rp.fetch('https://x.test/api')).json(), { jobs: [1, 2] }, 'capture order');
    assert.deepEqual(await (await rp.fetch('https://x.test/hop')).json(), { jobs: [1, 2] }, 'a redirect followed like fetch follows it (the last answer repeats)');
    const m = await rp.fetch('https://x.test/old', { redirect: 'manual' });
    assert.equal(m.status, 301); assert.equal(m.headers.get('location'), 'https://x.test/new');
    assert.equal((await rp.fetch('https://x.test/gone')).status, 404);
    await assert.rejects(rp.fetch('https://x.test/down'), (e) => e.cause?.code === 'ECONNRESET');
    assert.deepEqual(await (await rp.fetch('https://x.test/cond')).json(), { cached: true }, 'the cached answer, not the bare 304');
    assert.deepEqual(await (await rp.fetch('https://x.test/dwr', { method: 'POST', body: 'callCount=1\nscriptSessionId=BBBB999\nc0-param0=x' })).json(), { jobs: [1] }, 'a fresh DWR scriptSessionId still matches');
    assert.equal((await rp.fetch('https://x.test/dwr', { method: 'POST', body: 'callCount=1\nscriptSessionId=CCCC\nc0-param0=y' })).status, 404, 'another body does not');
    const miss = await rp.fetch('https://x.test/never');
    assert.equal(miss.status, 404); assert.equal(miss.headers.get('x-replay'), 'miss');
    assert.equal(rp.stats.misses, 2); assert.equal(rp.stats.loose, 1); assert.equal(rp.stats.bodiless, 3); assert.equal(rp.stats.failures, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
