// Source-abort test per provider family (ROADMAP R6): every source in crawler/providers.mjs honours the board's abort. A server that
// stalls (never answers, or answers the headers and then never ends the body) is read through the ambient signal and ctx.signal; the
// signal fires 150 ms in; the source must stop promptly (well inside the grace), its connection must be closed, and a run through the
// store must leave no state behind. No network: every request is rewritten to a local server on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providers, resolve } from '../../crawler/providers.mjs';
import { runWithSignal } from '../fetch/context.mjs';
import { makeGuardedFetch } from '../fetch/guard.mjs';
import { runBoard } from '../run-board.mjs';

const ABORT_AFTER_MS = 150, PROMPT_MS = 2500;

function stallServer(mode) {
  const st = { requests: 0, closed: 0, hosts: new Set() };
  const srv = http.createServer((req, res) => {
    st.requests++; st.hosts.add(req.headers.host);
    req.socket.once('close', () => st.closed++);
    if (mode === 'body') { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<html><body>'); }   // headers out, body never ends
    // mode 'headers': nothing is ever written
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ srv, port: srv.address().port, st })));
}

/** A fetch that sends every request to the local server (any scheme or host), through the engine guard (the guard's own host allow list). */
function redirectedFetch(orig, port) {
  const guarded = makeGuardedFetch(orig, { testAllowHosts: ['127.0.0.1'] });
  return (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    const to = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
    return guarded(typeof input === 'string' || input instanceof URL ? to : new Request(to, input), init);
  };
}

const URL_SLUG = new Set(['sitemap', 'jsonld_direct', 'paginated_list', 'successfactors_classic']);   // providers whose slug is the list URL
const entryOf = (provider) => ({ name: `abort-${provider}`, provider, slug: URL_SLUG.has(provider) ? 'https://careers.example/jobs' : 'acme', careers_url: 'https://careers.example/jobs', url: 'https://careers.example/jobs',
  api: 'https://api.example/jobs', list: { url: 'https://careers.example/jobs?page={page}', kind: 'html', item: '<li' }, feed_url: 'https://careers.example/feed.xml', timeout_ms: 30000 });

const settle = (p) => p.then(() => 'resolved', (e) => (e?.name === 'AbortError' || /abort/i.test(String(e?.message)) ? 'aborted' : `error:${String(e?.message).slice(0, 60)}`));

for (const mode of ['headers', 'body']) {
  test(`source-abort (${mode} stall): every provider stops promptly on abort and closes its connection`, async () => {
    const { srv, port, st } = await stallServer(mode);
    const orig = globalThis.fetch;
    globalThis.fetch = redirectedFetch(orig, port);
    const late = [], reached = [], silent = [], leaked = [];
    try {
      for (const name of Object.keys(providers)) {
        const before = st.requests;
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error('budget')), ABORT_AFTER_MS);
        const t0 = Date.now();
        const how = await settle(Promise.resolve().then(() => runWithSignal(ac.signal, () => providers[name].fetch(entryOf(name).slug, entryOf(name), { signal: ac.signal }))));
        clearTimeout(t);
        const ms = Date.now() - t0;
        await new Promise((r) => setTimeout(r, 120));   // the server sees the close a moment after the client
        if (st.requests - st.closed > 0 && st.requests > before) { leaked.push(`${name} (${st.requests - st.closed} open)`); st.closed = st.requests; }
        if (st.requests > before) reached.push(name); else silent.push(name);
        if (ms > PROMPT_MS) late.push(`${name} ${ms} ms (${how})`);
      }
      assert.deepEqual(leaked, [], 'sources that left a connection open after the abort');
      assert.deepEqual(late, [], `sources that did not stop within ${PROMPT_MS} ms of the abort`);
      assert.ok(reached.length >= 40, `the test must really exercise the network path (${reached.length} of ${Object.keys(providers).length} providers reached the server)`);
    } finally { globalThis.fetch = orig; srv.closeAllConnections(); srv.close(); }
  });
}

test('source-abort: an aborted run through the store leaves no partial state, one provider per family', async () => {
  const { srv, port, st } = await stallServer('body');
  const orig = globalThis.fetch;
  globalThis.fetch = redirectedFetch(orig, port);
  // JSON API, XML feed, HTML list, sitemap, JSON-LD pages, EURES lane, ATS with paging
  const family = ['greenhouse', 'personio', 'teamtailor', 'sitemap', 'jsonld_direct', 'paginated_list', 'eures', 'workday', 'smartrecruiters'].filter((p) => providers[p]);
  try {
    for (const name of family) {
      const root = mkdtempSync(join(tmpdir(), 'jcx-abort-'));
      const entry = entryOf(name);
      const ac = new AbortController();
      setTimeout(() => ac.abort('SIGTERM'), ABORT_AFTER_MS);
      const t0 = Date.now();
      const r = await runBoard(root, entry, { signal: ac.signal });
      assert.ok(Date.now() - t0 < PROMPT_MS, `${name}: returned promptly`);
      assert.equal(r.aborted, true, `${name}: reported as aborted (got ${JSON.stringify(r.run ?? r).slice(0, 300)})`);
      const files = readdirSync(root, { recursive: true }).filter((f) => !/^\.?lease|\.lock$|leases/i.test(String(f)));
      assert.deepEqual(files.filter((f) => /state|events|\.tmp|snapshot|\.ndjson/i.test(String(f))), [], `${name}: no state, events or temp files after the abort`);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(st.requests >= family.length, `the families really read the network (${st.requests} requests for ${family.length} providers)`);
    assert.equal(st.closed, st.requests);
  } finally { globalThis.fetch = orig; srv.closeAllConnections(); srv.close(); }
});
