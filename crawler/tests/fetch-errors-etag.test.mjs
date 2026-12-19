// PR B: conditional reads (ETag/If-None-Match + Last-Modified), the PostingClosedError / DetailFetchError
// taxonomy, and the per-provider detailConcurrency cap. Invented responses only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, PostingClosedError, DetailFetchError } from '../resilience.mjs';
import { conditionalGet, detailConcurrencyOf, NotModified } from '../providers.mjs';

test('error classes: PostingClosedError and DetailFetchError carry status, bodyStart and url', () => {
  const pc = new PostingClosedError('gone', { status: 404, url: 'https://example.com/job/1', bodyStart: '<html>closed</html>' });
  assert.ok(pc instanceof Error);
  assert.equal(pc.name, 'PostingClosedError');
  assert.equal(pc.code, 'posting_closed');
  assert.equal(pc.status, 404);
  assert.equal(pc.url, 'https://example.com/job/1');
  assert.equal(pc.bodyStart, '<html>closed</html>');

  const df = new DetailFetchError('fail', { status: 502, url: 'https://example.com/job/2' });
  assert.ok(df instanceof Error);
  assert.equal(df.name, 'DetailFetchError');
  assert.equal(df.code, 'detail_fetch_error');
  assert.equal(df.status, 502);
  assert.equal(df.url, 'https://example.com/job/2');
  assert.equal(df.bodyStart, '');

  assert.equal(new DetailFetchError('fail', { bodyStart: 'x'.repeat(500) }).bodyStart.length, 200, 'bodyStart is truncated to 200 chars');
  assert.equal(new PostingClosedError('gone', {}).status, null, 'missing status is null');
  assert.equal(new DetailFetchError('fail', {}).url, null, 'missing url is null');
});

test('classifyError: the new error types classify by their HTTP status', () => {
  assert.equal(classifyError(new PostingClosedError('HTTP 404 https://x/', { status: 404 })).cls, 'MOVED');
  assert.equal(classifyError(new DetailFetchError('HTTP 500 https://x/', { status: 500 })).cls, 'HTTP_5XX');
  assert.equal(classifyError(new DetailFetchError('HTTP 429 https://x/', { status: 429 })).cls, 'WAF');
  assert.equal(classifyError(new DetailFetchError('HTTP 403 https://x/', { status: 403 })).cls, 'WAF');
});

test('conditionalGet: a 200 returns the response and sends no conditional headers without validators', async () => {
  const calls = [];
  const fetchImpl = async (_url, init = {}) => {
    calls.push(init.headers ?? {});
    return new Response('{"a":1}', { status: 200, headers: { etag: 'abc', 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' } });
  };
  const res = await conditionalGet('https://example.com/list', {}, { fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"a":1}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]['if-none-match'], undefined);
  assert.equal(calls[0]['if-modified-since'], undefined);
});

test('conditionalGet: a 304 throws NotModified and the conditional headers are sent', async () => {
  const calls = [];
  let seq = 0;
  const fetchImpl = async (_url, init = {}) => {
    calls.push(init.headers ?? {});
    if (seq++ === 0) {
      return new Response('{}', { status: 200, headers: { etag: 'abc' } });
    }
    return new Response(null, { status: 304 });
  };
  const first = await conditionalGet('https://example.com/list', {}, { fetchImpl });
  assert.equal(first.status, 200);

  await assert.rejects(
    () => conditionalGet('https://example.com/list', { etag: 'abc', lastModified: 'lm' }, { fetchImpl }),
    NotModified,
    'a 304 surfaces as NotModified, never as an empty board'
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1]['if-none-match'], 'abc');
  assert.equal(calls[1]['if-modified-since'], 'lm');
});

test('conditionalGet: a failed read propagates and does not mutate the validators', async () => {
  const validators = { etag: 'abc', lastModified: 'lm' };
  const before = { ...validators };
  // a 400 is not transient, so request() throws at once without retrying (keeps the test fast)
  const fetchImpl = () => new Response(null, { status: 400 });
  await assert.rejects(() => conditionalGet('https://example.com/list', validators, { fetchImpl }));
  assert.deepEqual(validators, before, 'validators are not updated on a failed read');
});

test('conditionalGet: an empty 200 body is not treated as 304/NotModified', async () => {
  const fetchImpl = () => new Response(null, { status: 200 });
  const res = await conditionalGet('https://example.com/list', { etag: 'abc' }, { fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
});

test('detailConcurrencyOf: clamps to 1-8 and keeps the default when absent or invalid', () => {
  assert.equal(detailConcurrencyOf({ detailConcurrency: 3 }, 8), 3);
  assert.equal(detailConcurrencyOf({ detailConcurrency: 8 }, 8), 8);
  assert.equal(detailConcurrencyOf({ detailConcurrency: 1 }, 8), 1);
  assert.equal(detailConcurrencyOf({ detailConcurrency: 0 }, 8), 1, 'below range clamps to 1');
  assert.equal(detailConcurrencyOf({ detailConcurrency: 9 }, 8), 8, 'above range clamps to 8');
  assert.equal(detailConcurrencyOf({}, 8), 8, 'absent: default unchanged');
  assert.equal(detailConcurrencyOf({ detailConcurrency: 'x' }, 8), 8, 'invalid: default unchanged');
  assert.equal(detailConcurrencyOf(undefined, 8), 8);
  assert.equal(detailConcurrencyOf({ detailConcurrency: 4 }, 4), 4, 'default 4 kept when a cap is set');
});
