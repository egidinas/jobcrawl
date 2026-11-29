// Alert actions for headless runs (core/headless/alerts.mjs): webhook (local server), exec (argv, no shell), flag file; the three conditions;
// a failing action never changes the run. No network beyond 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseAlerts, createAlerter, AlertConfigError, ALERT_SCHEMA } from '../headless/alerts.mjs';
import { createLogger } from '../headless/log.mjs';
import { runCycle } from '../headless/runner.mjs';
import { classifyError } from '../../crawler/resilience.mjs';
import { SsrfError } from '../fetch/ssrf.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'jobcrawl.mjs');
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const sink = () => { const lines = []; return { lines, log: createLogger({ format: 'json', write: (s) => lines.push(JSON.parse(s)) }) }; };

function hook(status = 200) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { got.push({ method: req.method, headers: req.headers, body: JSON.parse(b || 'null') }); res.writeHead(status); res.end('ok'); });
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ srv, got, url: `http://127.0.0.1:${srv.address().port}/hook` })));
}

test('parseAlerts: defaults, and every bad shape is refused with a message', () => {
  assert.equal(parseAlerts(undefined), null);
  const c = parseAlerts({ flag_file: '/tmp/x.flag' });
  assert.deepEqual(c.on, ['run-failed', 'breaker-open', 'guard-refusals']);
  assert.equal(c.failedShare, 0.5); assert.equal(c.refusals, 5);
  for (const bad of [[], { flag_file: 1 }, {}, { webhook: { url: 'ftp://x' } }, { webhook: { url: 'nope' } }, { exec: { argv: 'notify --x' } }, { exec: { argv: [] } },
    { exec: 'notify' }, { flag_file: '/x', on: ['nothing'] }, { flag_file: '/x', surprise: 1 }, { flag_file: '/x', failed_share: 2 }]) {
    assert.throws(() => parseAlerts(bad), AlertConfigError, JSON.stringify(bad));
  }
});

test('webhook: POST JSON on a breaker opening; a webhook that answers 500 is logged and nothing throws', async () => {
  const { srv, got, url } = await hook();
  const { srv: srv2, url: url2 } = await hook(500);
  try {
    const { lines, log } = sink();
    const a = createAlerter(parseAlerts({ webhook: { url, headers: { 'x-token': 't' } } }), log, { context: { data: '/d' } });
    a.log.warn('breaker-open', { key: 'greenhouse@x', until: '2026-12-01T00:00:00Z', failures: 5 });
    a.log.warn('breaker-open', { key: 'greenhouse@x', until: '2026-12-01T00:00:00Z', failures: 6 });   // same key: once per run
    await a.flush();
    assert.equal(got.length, 1);
    assert.equal(got[0].method, 'POST');
    assert.equal(got[0].headers['content-type'], 'application/json');
    assert.equal(got[0].headers['x-token'], 't');
    assert.equal(got[0].body.schema, ALERT_SCHEMA);
    assert.equal(got[0].body.event, 'breaker-open');
    assert.equal(got[0].body.key, 'greenhouse@x');
    assert.equal(got[0].body.data, '/d');
    assert.ok(lines.some((l) => l.event === 'alert' && l.alert === 'breaker-open'));
    const b = sink();
    const a2 = createAlerter(parseAlerts({ webhook: { url: url2 } }), b.log);
    a2.log.error('fatal', { error: 'Error: boom\n at x' });
    await a2.flush();
    assert.ok(b.lines.some((l) => l.event === 'alert-delivery-failed' && /HTTP 500/.test(l.error)));
  } finally { srv.close(); srv2.close(); }
});

test('webhook: an unreachable endpoint is logged, the flush returns', async () => {
  const { lines, log } = sink();
  const a = createAlerter(parseAlerts({ webhook: { url: 'http://127.0.0.1:1/x' }, timeout_ms: 2000 }), log);
  a.log.error('store-error', { board: 'b', error: 'SQLITE_BUSY' });
  await a.flush();
  assert.ok(lines.some((l) => l.event === 'alert-delivery-failed' && l.sink === 'webhook'));
});

test('exec: argv only (no shell), the alert JSON on stdin and in the environment', async () => {
  const dir = tmp('jcx-alert-');
  const out = join(dir, 'got.json'), mark = join(dir, 'shell-ran');
  const prog = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>require('fs').writeFileSync(process.argv[1],JSON.stringify({stdin:JSON.parse(s),env:process.env.JOBCRAWL_ALERT_EVENT,arg:process.argv[2]})))`;
  const { log } = sink();
  // the third argument holds shell syntax; with a shell it would create the marker file, with an argv list it is just a string
  const a = createAlerter(parseAlerts({ exec: { argv: [process.execPath, '-e', prog, out, `; touch ${mark} #`] } }), log);
  a.log.error('fatal', { error: 'Error: down' });
  await a.flush();
  const r = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(r.env, 'run-failed');
  assert.equal(r.stdin.event, 'run-failed');
  assert.equal(r.stdin.reason, 'fatal');
  assert.equal(r.arg, `; touch ${mark} #`);
  assert.equal(existsSync(mark), false);
});

test('exec: a missing program and a program that hangs are logged, the run goes on', async () => {
  const { lines, log } = sink();
  const a = createAlerter(parseAlerts({ exec: { argv: ['jobcrawl-no-such-program-xyz'] } }), log);
  a.log.error('fatal', { error: 'x' });
  await a.flush();
  assert.ok(lines.some((l) => l.event === 'alert-delivery-failed' && l.sink === 'exec'));
  const h = sink();
  const b = createAlerter(parseAlerts({ exec: { argv: [process.execPath, '-e', 'setTimeout(()=>{},60000)'] }, timeout_ms: 300 }), h.log);
  b.log.error('fatal', { error: 'x' });
  const t0 = Date.now(); await b.flush();
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(h.lines.some((l) => l.event === 'alert-delivery-failed' && /stopped/.test(l.error)));
});

test('flag file: written on an alert, replaced atomically, removed by the next run that ends clean', async () => {
  const flag = join(tmp('jcx-alert-'), 'sub', 'ALERT.flag');
  const cfg = parseAlerts({ flag_file: flag });
  const a = createAlerter(cfg, sink().log);
  a.log.warn('breaker-open', { key: 'k', failures: 3 });
  await a.flush();
  assert.equal(JSON.parse(readFileSync(flag, 'utf8')).event, 'breaker-open');
  const clean = createAlerter(cfg, sink().log);
  clean.log.info('cycle-end', { done: 10, failed: 0, failed_boards: [] });
  await clean.flush();
  assert.equal(existsSync(flag), false, 'a clean cycle takes the flag down');
  // a run that did not finish (no cycle-end) leaves a flag alone
  writeFileSync(flag, '{}');
  const open = createAlerter(cfg, sink().log); await open.flush();
  assert.equal(existsSync(flag), true);
});

test('run-failed: only when a large share of the boards that ran failed (at least min_boards), not for the usual few', async () => {
  const flag = join(tmp('jcx-alert-'), 'F.flag');
  const cfg = parseAlerts({ flag_file: flag, failed_share: 0.5, min_boards: 3 });
  const few = createAlerter(cfg, sink().log);
  few.log.info('cycle-end', { done: 100, failed: 20, failed_boards: ['a'] });
  await few.flush();
  assert.equal(existsSync(flag), false);
  const tiny = createAlerter(cfg, sink().log);
  tiny.log.info('cycle-end', { done: 2, failed: 2 });
  await tiny.flush();
  const many = createAlerter(cfg, sink().log);
  many.log.info('cycle-end', { done: 10, failed: 6, failed_boards: ['a', 'b'] });
  await many.flush();
  const f = JSON.parse(readFileSync(flag, 'utf8'));
  assert.equal(f.event, 'run-failed'); assert.equal(f.reason, 'boards-failed'); assert.equal(f.failed, 6);
  const due = createAlerter(parseAlerts({ flag_file: flag.replace('F.', 'D.') }), sink().log);
  due.log.info('due-end', { ran: 10, failed: 3, timed_out: 3 });
  await due.flush();
  assert.equal(JSON.parse(readFileSync(flag.replace('F.', 'D.'), 'utf8')).failed, 6);
});

test('guard-refusals: fires when the count of refused reads reaches the threshold, once, with the boards named', async () => {
  const { srv, got, url } = await hook();
  try {
    const a = createAlerter(parseAlerts({ webhook: { url }, refusals: 3 }), sink().log);
    const refuse = (b) => a.log.info('board', { board: b, ok: false, cls: 'POLICY', error: 'x.example resolves to a non-public address (10.0.0.5)' });
    refuse('b1'); a.log.info('board', { board: 'dns', ok: false, cls: 'DNS', error: 'getaddrinfo ENOTFOUND y.example' }); refuse('b2');
    assert.equal(a.fired.length, 0);
    refuse('b3'); refuse('b4');
    await a.flush();
    const g = got.filter((x) => x.body.event === 'guard-refusals');
    assert.equal(g.length, 1);
    assert.deepEqual(g[0].body.boards, ['b1', 'b2', 'b3']);
    assert.equal(g[0].body.threshold, 3);
  } finally { srv.close(); }
});

test('on: events not listed do not fire', async () => {
  const flag = join(tmp('jcx-alert-'), 'O.flag');
  const a = createAlerter(parseAlerts({ flag_file: flag, on: ['guard-refusals'] }), sink().log);
  a.log.error('fatal', { error: 'x' }); a.log.warn('breaker-open', { key: 'k' });
  await a.flush();
  assert.equal(existsSync(flag), false);
});

test('runCycle integration: failing boards raise run-failed through the wrapped logger; the exit code is unchanged', async () => {
  const flag = join(tmp('jcx-alert-'), 'R.flag');
  const data = tmp('jcx-alert-data-');
  const { log } = sink();
  const a = createAlerter(parseAlerts({ flag_file: flag, min_boards: 2 }), log);
  const boards = ['A', 'B', 'C'].map((name) => ({ name }));
  const runBoardImpl = async (d, e) => ({ board: e.name, run: { ok: false, error: { cls: 'POLICY', detail: `h.example resolves to a non-public address (10.0.0.1)` } }, events: [] });
  const r = await runCycle(data, boards, { log: a.log, runBoardImpl });
  await a.flush();
  assert.equal(r.code, 1);
  const f = JSON.parse(readFileSync(flag, 'utf8'));
  assert.equal(f.event, 'run-failed'); assert.equal(f.ran, 3);
});

test('classifyError: an egress-guard refusal is POLICY (it says nothing about the provider)', () => {
  assert.equal(classifyError(new SsrfError('x.example resolves to a non-public address (10.0.0.1)')).cls, 'POLICY');
});

test('cli run: a bad alerts file is a usage error (exit 2) before any work', () => {
  const dir = tmp('jcx-alert-cli-');
  const prof = join(dir, 'p'); const data = join(dir, 'd');
  mkdirSync(prof, { recursive: true });
  writeFileSync(join(prof, 'profile.json'), JSON.stringify({ name: 't', crawl: { companies_file: 'companies.json' } }));
  writeFileSync(join(prof, 'companies.json'), JSON.stringify({ tracked_companies: [] }));
  writeFileSync(join(dir, 'alerts.json'), JSON.stringify({ exec: { argv: 'notify --now' } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
  const r = spawnSync(process.execPath, [CLI, 'run', '--profile', prof, '--data', data, '--alerts', join(dir, 'alerts.json')], { encoding: 'utf8', env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /alerts: exec needs/);
});
