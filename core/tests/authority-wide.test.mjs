// Wide routes of the authority swap (end state of the migration, 2026-11-29): provider and default `new` are taken only with
// routing.json wide_new; "eligible" reads the ledger (eligibility recomputed now, never the stored flag; unreadable = nobody taken);
// "baseline" takes any board with a shadow state. A wide board not taken falls back to the legacy rule (counted, never "refused") and
// stays with the shadow hook; pins in "boards" win over the default; the kill switch wins over everything. The end-to-end byte-identity
// runs are in authority.test.mjs (wide: ...).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyRun } from '../delta/board-delta.mjs';
import { commitRun, openBoard } from '../state/board-store.mjs';
import { prepareAuthority, decide, reached, commitAuthority, authorityBoards } from '../route/authority.mjs';
import { captureShadowInput } from '../route/shadow-hook.mjs';
import { validateRouting } from '../route/router.mjs';
import { validate } from '../schema/validate.mjs';

const U = (b, n) => `https://boards.greenhouse.io/${b}/jobs/${n}`;
const NOW = new Date();
const pass = (n, t = NOW) => Array.from({ length: n }, () => ({ t: t.toISOString(), verdict: 'pass' }));
function setup(routes, { baselines = ['A', 'B', 'C'], ledger = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jcx-authw-'));
  const data = join(dir, 'data'), store = join(dir, 'store'), routing = join(dir, 'routing.json'), ledgerFile = join(dir, 'ledger.json');
  mkdirSync(data); mkdirSync(store);
  writeFileSync(routing, JSON.stringify({ schema: 'routing/v1', allow_new: true, ...(ledger !== undefined ? { ledger: ledgerFile } : {}), ...routes }));
  if (ledger) writeFileSync(ledgerFile, JSON.stringify({ schema: 'ledger/v1', boards: ledger }));
  const env = { JOBCRAWL_SHADOW: '1', JOBCRAWL_ROUTING: routing, JOBCRAWL_SHADOW_DATA: store };
  for (const b of baselines) {
    const r = applyRun(openBoard(store, b), { ok: true, items: [1, 2, 3].map((n) => ({ url: U(b, n), title: 'T' })) }, { board: b, now: new Date(Date.UTC(2026, 10, 27)) });
    commitRun(store, b, r.state, r.events);
  }
  const history = new Map();
  for (const b of ['A', 'B', 'C']) for (const n of [1, 2, 3]) history.set(U(b, n), { url: U(b, n), company: b, status: 'open' });
  return { data, store, env, history, routing };
}
const jobs = (b, ns) => ns.map((n) => ({ url: U(b, n), title: 'T' }));
const companies = [{ name: 'A', provider: 'greenhouse' }, { name: 'B', provider: 'greenhouse' }, { name: 'C', provider: 'lever' }];
const results = () => [{ jobs: jobs('A', [1, 2]) }, { jobs: jobs('B', [1, 2]) }, { jobs: jobs('C', [1, 2]) }];
const logs = () => { const l = []; return { l, log: (m) => l.push(m) }; };
const finish = (auth, log) => { for (const b of auth.boards.keys()) reached(auth, b); return commitAuthority(auth, { log }); };

test('eligible: only ledger-eligible wide boards are taken; the others fall back (counted, not refused) and stay with the shadow hook', async () => {
  const { data, env, history } = setup({ default: 'new', wide_new: 'eligible' }, { ledger: { A: { parity: pass(3) }, B: { parity: pass(2) } } });
  const { l, log } = logs();
  const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log });
  assert.deepEqual([...auth.boards.keys()], ['A']);
  assert.equal(decide(auth, 'A', U('A', 3)), true);
  assert.equal(decide(auth, 'B', U('B', 3)), null, 'B: legacy rule');
  const s = finish(auth, log);
  assert.equal(s.provider_new_refused, 0);
  assert.equal(s.wide, 3); assert.equal(s.wide_taken, 1); assert.equal(s.wide_not_eligible, 2);   // B: 2 passes, C: no record
  assert.match(l.at(-1), /provider routes refused 0, wide routes \(eligible\) seen 3, taken 1, not yet eligible 2, ledger unreadable 0$/);
  // the boards not taken are still shadowed (route new is not legacy): their state and parity keep growing
  const skip = authorityBoards(auth);
  const cap = captureShadowInput({ companies: companies.filter((e) => !skip.has(e.name)), results: results().filter((_, i) => !skip.has(companies[i].name)), history, env, log });
  assert.deepEqual(cap.boards.map((b) => b.entry.name), ['B', 'C']);
});

test('eligible: the stored eligible flag is ignored; stale parity (older than the age limit) is not eligible', async () => {
  const old = new Date(NOW.getTime() - 100 * 3600e3);
  const { data, env, history } = setup({ default: 'new', wide_new: 'eligible' }, { ledger: { A: { eligible: true, parity: pass(3, old) }, B: { eligible: false, parity: pass(3) } } });
  const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log: () => {} });
  assert.deepEqual([...auth.boards.keys()], ['B']);
  finish(auth, () => {});
});

test('eligible without a readable ledger: no wide board taken, one log line, the summary line still printed', async () => {
  for (const ledger of [undefined, null]) {   // undefined: no ledger configured; null: configured, file missing
    const { data, env, history } = setup({ default: 'new', wide_new: 'eligible' }, { ledger });
    const { l, log } = logs();
    const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log });
    assert.ok(auth, 'not null: the cycle gets its line');
    assert.equal(auth.boards.size, 0);
    assert.equal(l.filter((m) => /ledger not readable/.test(m)).length, 1, 'read once per cycle');
    finish(auth, log);
    assert.match(l.at(-1), /boards routed new 0, decided 0 .*seen 3, taken 0, not yet eligible 0, ledger unreadable 3$/);
  }
});

test('JOBCRAWL_LEDGER env is used when routing.json names no ledger', async () => {
  const { data, env, history } = setup({ providers: { greenhouse: 'new' }, wide_new: 'eligible' });
  const lf = join(data, '..', 'l.json');
  writeFileSync(lf, JSON.stringify({ boards: { A: { parity: pass(3) }, B: { parity: pass(3) } } }));
  const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env: { ...env, JOBCRAWL_LEDGER: lf }, log: () => {} });
  assert.deepEqual([...auth.boards.keys()], ['A', 'B'], 'C is lever: its route stays default legacy');
  assert.equal(auth.summary.wide, 2);
  finish(auth, () => {});
});

test('baseline: every wide board with a shadow state; one without falls back (no baseline) and is shadowed', async () => {
  const { data, env, history } = setup({ default: 'new', wide_new: 'baseline' }, { baselines: ['A', 'B'] });
  const { l, log } = logs();
  const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log });
  assert.deepEqual([...auth.boards.keys()], ['A', 'B']);
  assert.equal(auth.summary.no_baseline, 1);
  assert.equal(decide(auth, 'C', U('C', 3)), null);
  finish(auth, log);
  assert.match(l.at(-1), /no baseline 1/);
});

test('pins: under default new a board pinned legacy or shadow keeps its pin; a board pinned new is taken without the ledger', async () => {
  const { data, env, history } = setup({ default: 'new', wide_new: 'eligible', boards: { A: 'legacy', B: 'shadow', C: 'new' } }, { ledger: {} });
  const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log: () => {} });
  assert.deepEqual([...auth.boards.keys()], ['C']);
  assert.equal(auth.summary.wide, 0);
  finish(auth, () => {});
});

test('kill switch (file or env) wins over default new: nothing routed, no line', async () => {
  let { data, env, history } = setup({ default: 'new', wide_new: 'baseline', kill_switch: true });
  assert.equal(await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log: () => {} }), null);
  ({ data, env, history } = setup({ default: 'new', wide_new: 'baseline' }));
  assert.equal(await prepareAuthority({ dataDir: data, companies, results: results(), history, env: { ...env, JOBCRAWL_ROUTE_KILL: 'on' }, log: () => {} }), null);
});

test('wide_new off (or absent): provider/default new refused exactly as before', async () => {
  for (const extra of [{}, { wide_new: 'off' }]) {
    const { data, env, history } = setup({ default: 'new', ...extra }, { ledger: { A: { parity: pass(3) } } });
    const { l, log } = logs();
    const auth = await prepareAuthority({ dataDir: data, companies, results: results(), history, env, log });
    assert.equal(auth.boards.size, 0);
    finish(auth, log);
    assert.match(l.at(-1), /provider routes refused 3$/);
  }
});

test('routing validation: wide_new and ledger', () => {
  assert.deepEqual(validateRouting({ schema: 'routing/v1', wide_new: 'eligible', ledger: '/x/ledger.json' }), []);
  assert.deepEqual(validate({ schema: 'routing/v1', default: 'new', wide_new: 'eligible', ledger: '/x/ledger.json' }, 'routing-v1'), []);
  assert.equal(validateRouting({ schema: 'routing/v1', wide_new: 'all' }).length, 1);
  assert.equal(validateRouting({ schema: 'routing/v1', ledger: '' }).length, 1);
});
