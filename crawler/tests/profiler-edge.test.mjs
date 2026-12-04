// The profiler's edge render client (crawler/profiler/edge.mjs): service first, local browser on quota exhaustion or service failure,
// policy answers final, off by default. No network: the service and the local browser are stubs.
//   Run: node --test crawler/tests/profiler-edge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEdgeSniffer, edgeOptions } from '../profiler/edge.mjs';
import { configurePolicy, resetPolicy, noFetchReason, aiTrainOptOuts } from '../policy.mjs';

const ENDPOINT = 'https://render.example.workers.dev';
const PAGE = 'https://www.example-gmbh.de/karriere/stellen';

function service(answer) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    if (answer instanceof Error) throw answer;
    const [status, body] = typeof answer === 'function' ? answer() : answer;
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}
function localStub() {
  const st = { made: 0, sniffed: [], closed: 0 };
  const make = async () => { st.made++; return { sniff: async (u) => { st.sniffed.push(u); return { responses: [], html: '<html>local</html>', requests: 7, blocked: 3, error: '', urls: [u] }; }, close: async () => { st.closed++; } }; };
  return { st, make };
}
const ledger = { day: { left: 600 }, month: { left: 20000 } };

test.beforeEach(() => { resetPolicy(); configurePolicy({}); });

test('ok from the service: the local sniffer shape, no local browser started', async () => {
  const svc = service([200, { ok: true, status: 'ok', http_status: 200, final_url: PAGE, html: '<html><a href="/stelle/1">Ingenieur (m/w/d)</a></html>',
    xhr_json: [{ url: 'https://api.example-gmbh.de/jobs', status: 200, method: 'GET', json: { jobs: [] }, bytes: 11 }], request_urls: [PAGE, 'https://api.example-gmbh.de/jobs'],
    requests: 12, blocked: 20, browser_seconds: 6, screenshot: { key: 'shots/2026-12-04/abc.png' }, ledger, content_signals: 'search=yes, ai-train=no' }]);
  const loc = localStub();
  const s = makeEdgeSniffer({ endpoint: ENDPOINT + '/', token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: svc });
  const r = await s.sniff(PAGE);
  assert.equal(r.via, 'edge');
  assert.match(r.html, /Ingenieur/);
  assert.equal(r.responses.length, 1); assert.deepEqual(r.responses[0].json, { jobs: [] });
  assert.deepEqual(r.urls, [PAGE, 'https://api.example-gmbh.de/jobs']);
  assert.equal(r.error, '');
  assert.equal(r.edge.browser_seconds, 6); assert.equal(r.edge.screenshot, 'shots/2026-12-04/abc.png');
  assert.equal(svc.calls[0].url, `${ENDPOINT}/v1/render`);
  assert.equal(svc.calls[0].auth, 'Bearer atln_test_token_0123456789');
  assert.deepEqual(Object.keys(svc.calls[0].body).sort(), ['reason', 'url']);
  assert.equal(loc.st.made, 0);
  assert.ok(aiTrainOptOuts()['www.example-gmbh.de']);           // Content-Signal recorded like the crawler's own robots read
});

test('fallback: quota_exhausted sends the page to the local browser, logged with the reason', async () => {
  const svc = service([200, { ok: false, status: 'quota_exhausted', reason: 'browser_seconds: the day budget has less than the 60 s one page reserves', browser_seconds: 0, ledger }]);
  const loc = localStub();
  const lines = [];
  const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: svc, log: (m) => lines.push(m) });
  const r = await s.sniff(PAGE);
  assert.equal(r.via, 'local');
  assert.match(r.fallback, /^quota_exhausted: browser_seconds: the day budget/);
  assert.equal(r.html, '<html>local</html>');
  assert.deepEqual(loc.st.sniffed, [PAGE]);
  assert.ok(lines.some((l) => /quota_exhausted.*local browser/.test(l)), lines.join('\n'));
  // the local browser is made once and reused
  await s.sniff('https://www.example-ag.de/jobs');
  assert.equal(loc.st.made, 1); assert.equal(loc.st.sniffed.length, 2);
  assert.equal(s.stats.local, 2); assert.equal(s.stats.fallback_reasons.quota_exhausted, 2);
  await s.close(); assert.equal(loc.st.closed, 1);
});

test('fallback: service failures (network, HTTP 5xx, rejected token, busy, render_failed) go local', async () => {
  const cases = [
    [new TypeError('fetch failed'), /^edge_error: fetch failed/],
    [[502, { error: 'bad gateway' }], /^edge_error: HTTP 502/],
    [[500, { ok: false, status: 'error', reason: 'D1 down' }], /^error: D1 down/],
    [[401, { ok: false, status: 'unauthorized', reason: 'invalid token' }], /^unauthorized: invalid token/],
    [[200, { ok: false, status: 'busy', reason: '2 sessions open', ledger }], /^busy/],
    [[200, { ok: false, status: 'render_failed', error: 'net::ERR_TIMED_OUT', ledger }], /^render_failed: net::ERR_TIMED_OUT/],
  ];
  for (const [answer, re] of cases) {
    const loc = localStub();
    const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: service(answer) });
    const r = await s.sniff(PAGE);
    assert.equal(r.via, 'local', String(re)); assert.match(r.fallback, re); assert.equal(loc.st.sniffed.length, 1);
  }
});

test('policy answers of the service are final: robots, cooldown, auth wall never reach the local browser', async () => {
  for (const st of ['refused_robots', 'refused_cooldown', 'refused_pace', 'refused_tdm', 'refused_policy', 'refused_url']) {
    const loc = localStub();
    const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: service([200, { ok: false, status: st, reason: 'x', ledger }]) });
    const r = await s.sniff(PAGE);
    assert.equal(r.via, 'edge', st); assert.match(r.error, new RegExp(`^edge ${st}`)); assert.equal(loc.st.made, 0, st);
  }
  // an auth wall seen by the service is recorded in the crawler's own policy: never requested again, by anyone
  const loc = localStub();
  const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: service([200, { ok: false, status: 'auth_wall', http_status: 401, ledger }]) });
  await s.sniff(PAGE);
  assert.match(noFetchReason(PAGE), /behind a login/);
  assert.equal(loc.st.made, 0);
});

test('the crawl policy applies before the service: a login page is refused without a call', async () => {
  const svc = service([200, { status: 'ok', html: 'x' }]);
  const loc = localStub();
  const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: svc });
  const r = await s.sniff('https://jobs.example-gmbh.de/login');
  assert.equal(r.via, 'none'); assert.match(r.error, /^policy: a login/);
  assert.equal(svc.calls.length, 0); assert.equal(loc.st.made, 0);
});

test('no local browser available: the failure is reported, not thrown', async () => {
  const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: async () => { throw new Error('no playwright-core'); }, fetchImpl: service([200, { status: 'quota_exhausted', ledger }]) });
  const r = await s.sniff(PAGE);
  assert.equal(r.via, 'none'); assert.match(r.error, /no local browser/);
  assert.equal(s.stats.local_unavailable, 1);
});

test('off by default: no --edge-render, no edge client (a token alone does not turn it on)', () => {
  const none = () => undefined;
  assert.equal(edgeOptions(none, {}), null);
  assert.equal(edgeOptions(none, { JOBCRAWL_EDGE_TOKEN: 'atln_x' }), null);
  const opts = { 'edge-render': ENDPOINT };
  assert.deepEqual(edgeOptions((n) => opts[n], { JOBCRAWL_EDGE_TOKEN: 'atln_x' }), { endpoint: ENDPOINT, token: 'atln_x' });
  assert.throws(() => edgeOptions((n) => opts[n], {}), /needs --edge-token-file/);
  const withFile = { 'edge-render': ENDPOINT, 'edge-token-file': 'tok.txt' };
  assert.equal(edgeOptions((n) => withFile[n], {}, () => 'atln_from_file\n').token, 'atln_from_file');
});

test('at most 2 service calls in flight: 4 profiler workers queue instead of spilling to the local browser', async () => {
  let open = 0, peak = 0;
  const svc = async () => {
    open++; peak = Math.max(peak, open);
    await new Promise((r) => setTimeout(r, 30));
    open--;
    return new Response(JSON.stringify({ status: 'ok', html: '<html></html>', ledger }), { status: 200 });
  };
  const loc = localStub();
  const s = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: svc });
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => s.sniff(`https://www.example-${i}.de/jobs`)));
  assert.equal(peak, 2);
  assert.ok(rs.every((r) => r.via === 'edge'));
  assert.equal(loc.st.made, 0);
  // a failing call releases its slot too
  const bad = makeEdgeSniffer({ endpoint: ENDPOINT, token: 'atln_test_token_0123456789', local: loc.make, fetchImpl: async () => { throw new Error('down'); } });
  const rb = await Promise.all([1, 2, 3].map((i) => bad.sniff(`https://www.example-${i}.de/jobs`)));
  assert.ok(rb.every((r) => r.via === 'local'));
});
