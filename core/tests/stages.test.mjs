// Stage contract + runner (row 2B.1; docs/STAGES.md): cache keys chain over upstream, packs and corpus; a version bump re-runs only that stage
// and its dependents; a corpus bump only corpus-dependent stages (and theirs); crash/resume; a hanging, throwing or exiting stage never kills
// the runner; purge removes stage outputs; the exec adapter passes argv literally (no shell) with an env allowlist and scrubbed stderr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { runBoardOn } from '../run-board.mjs';
import { LEGACY_RULES } from '../delta/board-delta.mjs';
import { hostname } from 'node:os';
import { runResolver } from '../resolve/resolver.mjs';
import { stageMeta, plan, cacheKey, contentHash, StageError } from '../stages/contract.mjs';
import { execStage, checkArgv, execEnv } from '../stages/exec.mjs';
import { loadStages } from '../stages/load.mjs';
import { runStages, holderDead } from '../stages/runner.mjs';
import { stageValues } from '../stages/outputs.mjs';
import { normTitle } from '../stages/builtin/title-norm.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures', 'stages');
const COUNTING = join(FIX, 'counting.mjs');
const ECHO = join(FIX, 'exec-echo.mjs');
const CLI = join(HERE, '..', '..', 'cli', 'jobcrawl.mjs');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
const cli = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: ENV, input: '' });
const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-stages-'));
const T = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const U = (n) => `https://boards.greenhouse.io/acme/jobs/${n}`;
const job = (n, title) => ({ url: U(n), title, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${title}: work in our team, with details about the daily tasks.</p>` });
const ITEMS = () => [job(501, 'Senior Test Engineer (m/w/d)'), job(502, 'AIT Manager'), job(503, 'Quality Lead (all genders)'), job(504, 'Thermal Engineer')];
const count = (o) => ({ module: COUNTING, options: o });
const quiet = () => {};

async function fixture(opts = {}) {
  const dir = tmp();
  const store = await openSqliteStore(dir, { storeText: true, ...opts });
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items: ITEMS(), complete: true, emptyOk: true }, now: () => T(20) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(20, 12) });
  return { dir, store };
}
const rowsOf = (store, stage) => store.db.prepare('SELECT id, stage, cache_key, status, value, provenance, error FROM stage_outputs WHERE stage = ? ORDER BY id').all(stage);
const run = (store, refs, o = {}) => runStages(store, { refs, baseDir: FIX, log: quiet, ...o });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('contract: metadata defaults, validation, plan order, cycles, missing deps', () => {
  const m = stageMeta({ id: 'a', version: '1', run() {} });
  assert.deepEqual([m.inputs, m.deps, m.corpus, m.basis, m.timeoutMs], [[], [], false, 'derived', 30000]);
  assert.throws(() => stageMeta({ id: 'A', version: '1', run() {} }), StageError);
  assert.throws(() => stageMeta({ id: 'a', run() {} }), /version/);
  assert.throws(() => stageMeta({ id: 'a', version: '1', inputs: ['salary'], run() {} }), /unknown input/);
  assert.throws(() => stageMeta({ id: 'a', version: '1', packs: ['esco'], run() {} }), /name@version/);
  assert.equal(stageMeta({ id: 'a', version: '1', model: 'granite-107m@int8', run() {} }).basis, 'model:granite-107m@int8');
  const s = (id, deps = []) => stageMeta({ id, version: '1', deps, run() {} });
  assert.deepEqual(plan([s('c', ['b']), s('b', ['a']), s('a'), s('x')]).map((x) => x.id), ['a', 'b', 'c', 'x']);
  assert.deepEqual(plan([s('c', ['b']), s('b', ['a']), s('a'), s('x')], ['b']).map((x) => x.id), ['a', 'b'], '--stage b runs b and its upstream only');
  assert.throws(() => plan([s('a', ['b']), s('b', ['a'])]), /cycle/);
  assert.throws(() => plan([s('a', ['zz'])]), /not configured/);
});

test('contract: the cache key covers version, inputs only, upstream keys, packs, model and (only when declared) the corpus version', () => {
  const base = { id: 's', version: '1', inputs: ['title'], run() {} };
  const view = { id: 'jc1_x', title: 'A', excerpt: 'one' };
  const k = (def, v = view, o = {}) => { const m = stageMeta(def); return cacheKey(m, { content: contentHash(m, v), ...o }); };
  const k0 = k(base);
  assert.match(k0, /^sk1_[0-9a-f]{64}$/);
  assert.equal(k(base, { ...view, excerpt: 'two' }), k0, 'an undeclared input does not enter the key');
  assert.notEqual(k(base, { ...view, title: 'B' }), k0);
  assert.notEqual(k({ ...base, version: '2' }), k0);
  assert.notEqual(k({ ...base, packs: ['esco@1.2.1'] }), k0);
  assert.notEqual(k({ ...base, model: 'm@1' }), k0);
  assert.equal(k(base, view, { corpusVersion: 'c2' }), k0, 'a corpus-independent stage ignores the corpus version');
  assert.notEqual(k({ ...base, corpus: true }, view, { corpusVersion: 'c2' }), k({ ...base, corpus: true }, view, { corpusVersion: 'c1' }));
  const dep = { ...base, id: 'd', deps: ['s'] };
  assert.notEqual(k(dep, view, { upstreamKeys: { s: 'sk1_a' } }), k(dep, view, { upstreamKeys: { s: 'sk1_b' } }), 'upstream key changes propagate');
  assert.throws(() => k(dep, view), /no key for upstream/);
});

test('title_norm: removes and flags gender tags, keeps the rest', () => {
  assert.deepEqual(normTitle('Senior  Test Engineer (m/w/d)'), { title: 'Senior Test Engineer', key: 'senior test engineer', gender_tag: true });
  assert.deepEqual(normTitle('Quality Lead (all genders)'), { title: 'Quality Lead', key: 'quality lead', gender_tag: true });
  assert.equal(normTitle('Ingenieur (w/m/d) Thermal').title, 'Ingenieur Thermal');
  assert.deepEqual(normTitle('AIT Manager'), { title: 'AIT Manager', key: 'ait manager', gender_tag: false });
});

test('runner: built-in + exec stage over the resolved stream; provenance; a second run is a no-op; reconcile is all cache hits', async () => {
  const { store } = await fixture();
  const refs = ['title_norm', { exec: { id: 'wc', version: '1', argv: [process.execPath, ECHO], inputs: ['title', 'excerpt'], deps: ['title_norm'] } }];
  const lines = [];
  const r1 = await run(store, refs, { log: (l) => lines.push(l) });
  assert.equal(r1.postings, 4);
  assert.deepEqual([r1.stages.title_norm.run, r1.stages.wc.run, r1.failures], [4, 4, 0]);
  assert.ok(lines.some((l) => /^\[stages\] start:/.test(l)) && lines.some((l) => /^\[stages\] batch 1:/.test(l)) && lines.some((l) => /^\[stages\] result:/.test(l)), lines.join('\n'));
  const rows = rowsOf(store, 'title_norm');
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.status === 'ok' && r.provenance === 'title_norm@1'));
  const id = rows.find((r) => /Senior Test Engineer/.test(r.value)).id;
  const vals = stageValues(store, id);
  assert.deepEqual(vals.title_norm.v, { title: 'Senior Test Engineer', key: 'senior test engineer', gender_tag: true });
  assert.equal(vals.title_norm.stage, 'title_norm@1');
  assert.equal(vals.title_norm.basis, 'derived');
  assert.ok(vals.wc.v.chars > 20 && vals.wc.stage === 'wc@1');
  const r2 = await run(store, refs);
  assert.equal(r2.postings, 0, 'nothing new on the stream');
  assert.equal(r2.cursor, r1.cursor);
  const r3 = await run(store, refs, { all: true });
  assert.deepEqual([r3.postings, r3.stages.title_norm.run, r3.stages.title_norm.hit, r3.stages.wc.run, r3.stages.wc.hit], [4, 0, 4, 0, 4]);
  assert.equal(r3.cursor, r1.cursor, 'reconcile leaves the cursor');
  store.close();
});

test('runner: a version bump re-runs only that stage and its dependents', async () => {
  const { store } = await fixture();
  const cfg = (va, vb) => [count({ id: 'a', version: va }), count({ id: 'b', version: vb, corpus: true }), count({ id: 'c', deps: ['b'] })];
  const r0 = await run(store, cfg('1', '1'));
  assert.deepEqual(['a', 'b', 'c'].map((s) => r0.stages[s].run), [4, 4, 4]);
  const r1 = await run(store, cfg('2', '1'), { all: true });
  assert.deepEqual(['a', 'b', 'c'].map((s) => r1.stages[s].run), [4, 0, 0], 'only a re-runs');
  assert.ok(rowsOf(store, 'a').every((r) => r.provenance === 'a@2'), 'the older version rows are replaced');
  assert.equal(rowsOf(store, 'a').length, 4);
  const r2 = await run(store, cfg('2', '2'), { all: true });
  assert.deepEqual(['a', 'b', 'c'].map((s) => r2.stages[s].run), [0, 4, 4], 'b and its dependent c re-run');
  assert.ok(rowsOf(store, 'c').every((r) => JSON.parse(r.value).v.up.b.by === 'b@2'), 'c saw the new b output');
  const r3 = await run(store, cfg('2', '2'), { all: true });
  assert.deepEqual(['a', 'b', 'c'].map((s) => r3.stages[s].run), [0, 0, 0]);
  store.close();
});

test('runner: a corpus-version bump re-runs only corpus-dependent stages (and their dependents)', async () => {
  const { store } = await fixture();
  const cfg = [count({ id: 'indep' }), count({ id: 'boiler', corpus: true }), count({ id: 'after', deps: ['boiler'] })];
  await run(store, cfg);
  const r = await run(store, cfg, { all: true, corpusVersion: 'board-blocks-2' });
  assert.deepEqual(['indep', 'boiler', 'after'].map((s) => r.stages[s].run), [0, 4, 4]);
  assert.equal(r.stages.indep.hit, 4);
  assert.equal(r.corpus_version, 'board-blocks-2');
  assert.ok(rowsOf(store, 'boiler').every((x) => JSON.parse(x.value).v.corpus === 'board-blocks-2'), 'the stage sees the corpus version in ctx');
  const again = await run(store, cfg, { all: true });
  assert.deepEqual(['indep', 'boiler', 'after'].map((s) => again.stages[s].run), [0, 0, 0], 'the corpus version is kept in the store');
  store.close();
});

test('runner: crash before a checkpoint commits resumes from the last cursor without redoing committed work', async () => {
  const { store } = await fixture();
  const head = Number(store.db.prepare('SELECT MAX(seq) AS m FROM resolved').get().m);
  assert.ok(head >= 4, `resolved head ${head}`);
  const refs = [count({ id: 'a' })];
  await assert.rejects(run(store, refs, { batch: 2, hooks: { beforeCommit: (n) => { if (n === 1) throw new Error('simulated crash'); } } }), /simulated crash/);
  const committed = rowsOf(store, 'a').length;
  assert.ok(committed >= 1 && committed < 4, `committed ${committed}`);
  const cur = JSON.parse(store.db.prepare("SELECT v FROM stage_meta WHERE k = 'cursor:stages'").get().v);
  assert.ok(cur > 0 && cur < head);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE board = 'stages:stages'").get().n, 0, 'the lease is released after the crash');
  const r = await run(store, refs, { batch: 2 });
  assert.equal(r.from, cur);
  assert.equal(r.cursor, head);
  assert.equal(r.stages.a.run, 4 - committed, 'committed outputs are not recomputed');
  assert.equal(rowsOf(store, 'a').length, 4);
  store.close();
});

test('runner: a hanging stage times out (worker killed and restarted), the others finish; failures are retried by a reconcile', async () => {
  const { store } = await fixture();
  const lines = [];
  const r = await run(store, [count({ id: 'slow', mode: 'hang', timeoutMs: 300 }), count({ id: 'fine' }), count({ id: 'after', deps: ['slow'] })], { log: (l) => lines.push(l) });
  assert.equal(r.stages.slow.timeout, 4);
  assert.equal(r.stages.fine.ok, 4);
  assert.equal(r.stages.after.blocked, 4, 'dependents of a failed stage wait');
  assert.ok(r.worker_restarts >= 1);
  assert.ok(lines.some((l) => /stage-timeout: slow@1/.test(l)), lines.join('\n'));
  assert.ok(rowsOf(store, 'slow').every((x) => x.status === 'timeout' && /timeout after 300 ms/.test(x.error)));
  const r2 = await run(store, [count({ id: 'slow' }), count({ id: 'fine' }), count({ id: 'after', deps: ['slow'] })], { all: true });
  assert.deepEqual([r2.stages.slow.ok, r2.stages.after.ok, r2.stages.fine.hit], [4, 4, 4]);
  assert.ok(rowsOf(store, 'slow').every((x) => x.status === 'ok'), 'the timeout rows are replaced by the success');
  store.close();
});

test('runner: a throwing stage fails only its posting; a stage that exits the worker fails its batch; the runner goes on', async () => {
  const { store } = await fixture();
  const r = await run(store, [count({ id: 'picky', mode: 'throw', match: 'Thermal' }), count({ id: 'quitter', mode: 'exit' }), count({ id: 'fine' })]);
  assert.deepEqual([r.stages.picky.ok, r.stages.picky.error], [3, 1]);
  assert.match(rowsOf(store, 'picky').find((x) => x.status === 'error').error, /boom on Thermal Engineer/);
  assert.equal(r.stages.quitter.error, 4);
  assert.match(rowsOf(store, 'quitter')[0].error, /worker exited/);
  assert.equal(r.stages.fine.ok, 4);
  store.close();
});

test('exec: a hanging program is killed by the adapter (no orphan) and recorded as a timeout', async () => {
  const { store } = await fixture();
  const pidfile = join(tmp(), 'pid');
  const r = await run(store, [{ exec: { id: 'stuck', version: '1', argv: [process.execPath, ECHO, '--hang', pidfile], inputs: ['title'], timeoutMs: 800 } }]);
  assert.equal(r.stages.stuck.timeout, 4);
  const pid = Number(readFileSync(pidfile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(alive(pid), false, 'the program is gone');
  assert.match(rowsOf(store, 'stuck')[0].error, /killed \(timeout after 800 ms\)/);
  store.close();
});

test('exec: argv is passed literally, never through a shell; string commands and shell options are refused', async () => {
  const cwd = tmp();
  const evil = `$(node -e "require('fs').writeFileSync('pwned1','x')"); echo hi > pwned2 | cat \`touch pwned3\` && del pwned4 "q" 'r' %PATH% *`;
  const def = execStage({ id: 'lit', version: '1', argv: [process.execPath, ECHO, evil, '; ls', '|', '&'], inputs: ['title'], cwd });
  const [out] = await def.run([{ id: 'jc1_a', input: { title: 'x' }, upstream: {} }]);
  assert.deepEqual(out.v.argv, [evil, '; ls', '|', '&']);
  assert.deepEqual(readdirSync(cwd), [], 'nothing was executed in the working folder');
  assert.throws(() => execStage({ id: 'x', version: '1', argv: 'node script.mjs' }), /list of strings, not a command line/);
  assert.throws(() => execStage({ id: 'x', version: '1', argv: [process.execPath], shell: true }), /"shell" is not an option/);
  assert.throws(() => execStage({ id: 'x', version: '1', command: 'node' }), /argv/);
  assert.throws(() => checkArgv([process.execPath, 'a\u0000b']), /NUL/);
  assert.throws(() => execStage({ id: 'x', version: '1', argv: [process.execPath], env: ['BAD-NAME'] }), /variable names/);
});

test('exec: only allowlisted environment reaches the program; secret values are scrubbed from stored errors', async () => {
  process.env.JC_TEST_SECRET = 'tok-very-secret-123';
  process.env.JC_TEST_OTHER = 'not-for-the-program';
  try {
    const def = execStage({ id: 'envy', version: '1', argv: [process.execPath, ECHO, '--env'], inputs: ['title'], env: ['JC_TEST_SECRET'] });
    const [o] = await def.run([{ id: 'jc1_a', input: { title: 'x' }, upstream: {} }]);
    assert.ok(o.v.env.includes('JC_TEST_SECRET'));
    assert.ok(!o.v.env.includes('JC_TEST_OTHER'));
    assert.ok(!o.v.env.some((k) => k.startsWith('JOBCRAWL_') || k === 'NODE_OPTIONS'));
    assert.deepEqual(Object.keys(execEnv([], { PATH: '/bin', SECRET: 'x' })), ['PATH']);
    const { store } = await fixture();
    const r = await run(store, [{ exec: { id: 'failing', version: '1', argv: [process.execPath, ECHO, '--fail'], inputs: ['title'], env: ['JC_TEST_SECRET'] } }]);
    assert.equal(r.stages.failing.error, 4);
    const err = rowsOf(store, 'failing')[0].error;
    assert.match(err, /exit 1; stderr: cannot reach the service with token \[redacted:JC_TEST_SECRET\]/);
    assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM stage_outputs').all()), /tok-very-secret-123/);
    store.close();
  } finally { delete process.env.JC_TEST_SECRET; delete process.env.JC_TEST_OTHER; }
});

test('purge (CLI) removes the stage outputs of the purged posting; a takedown during a batch is not undone by its commit', async () => {
  const { dir, store } = await fixture();
  await run(store, ['title_norm']);
  const id = rowsOf(store, 'title_norm').find((r) => /AIT Manager/.test(r.value)).id;
  store.close();
  const p = cli(['purge', '--data', dir, '--id', id, '--reason', 'test', '--json']);
  assert.equal(p.status, 0, p.stderr);
  const s2 = await openSqliteStore(dir);
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM stage_outputs WHERE id = ?').get(id).n, 0);
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM stage_outputs').get().n, 3);
  // a stage that purges the first posting of its batch (another connection) while the batch runs
  const r = await run(s2, [count({ id: 'racer', mode: 'purge', dir, batch: 100 })], { all: true });
  assert.equal(r.stages.racer.run, 3);
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM stage_outputs WHERE stage = 'racer'").get().n, 2, 'the id purged during the batch got no output');
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM stage_outputs WHERE stage = 'title_norm'").get().n, 2, 'and its earlier outputs went with the purge');
  s2.close();
});

test('runner: --stage on the stream terminates, leaves the cursor, and a later full run still stages everything', async () => {
  const { store } = await fixture();
  const refs = [count({ id: 'a' }), count({ id: 'b' })];
  const r = await run(store, refs, { only: ['a'], batch: 2 });
  assert.deepEqual([r.stages.a.run, Object.keys(r.stages).join()], [4, 'a']);
  assert.equal(r.cursor, 0);
  assert.equal(store.db.prepare("SELECT v FROM stage_meta WHERE k = 'cursor:stages'").get(), undefined, 'the cursor was not written');
  const full = await run(store, refs, { batch: 2 });
  assert.deepEqual([full.stages.a.run, full.stages.a.hit, full.stages.b.run], [0, 4, 4]);
  store.close();
});

test('runner: a batch that throws is retried item by item, each with its own timeout (a slow stage still isolates the bad posting)', async () => {
  const { store } = await fixture();
  const lines = [];
  const r = await run(store, [count({ id: 'slowpick', mode: 'throw', match: 'Thermal', delayMs: 400, timeoutMs: 1000 })], { log: (l) => lines.push(l) });
  assert.deepEqual([r.stages.slowpick.ok, r.stages.slowpick.error, r.stages.slowpick.timeout], [3, 1, 0], lines.join('\n'));
  assert.ok(lines.some((l) => /retrying item by item/.test(l)));
  store.close();
});

test('runner: text inputs reach the stage (excerpt, description); a changed description re-keys only that posting', async () => {
  const { store } = await fixture({ keepDescription: true });
  const refs = [count({ id: 'txt', inputs: ['title', 'excerpt', 'description'] })];
  await run(store, refs);
  const vals = rowsOf(store, 'txt').map((x) => JSON.parse(x.value).v);
  assert.ok(vals.every((v) => v.d > 40 && v.x > 20), JSON.stringify(vals));
  const items = ITEMS();
  items[1] = { ...items[1], description: '<p>AIT Manager: a completely new description of the role, with other tasks and tools.</p>' };
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => T(21) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(21, 12) });
  const r = await run(store, refs, { all: true });
  assert.deepEqual([r.stages.txt.run, r.stages.txt.hit], [1, 3]);
  store.close();
});

test('contract: textOutput defaults to true for exec stages, false for JS stages; must be a boolean', () => {
  assert.equal(stageMeta({ id: 'a', version: '1', run() {} }).textOutput, false);
  assert.equal(stageMeta(execStage({ id: 'e', version: '1', argv: [process.execPath, ECHO] })).textOutput, true);
  assert.equal(stageMeta(execStage({ id: 'e', version: '1', argv: [process.execPath, ECHO], textOutput: false })).textOutput, false);
  assert.throws(() => stageMeta({ id: 'a', version: '1', textOutput: 'yes', run() {} }), /textOutput/);
});

test('compact --closed-days drops text-bearing stage outputs of closed postings, keeps non-text ones and every open posting', async () => {
  const dir = tmp();
  let now = T(20).getTime();
  const store = await openSqliteStore(dir, { storeText: true, clock: () => now });
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items: ITEMS(), complete: true, emptyOk: true }, now: () => T(20) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(20, 12) });
  const refs = ['title_norm', { exec: { id: 'clean', version: '1', argv: [process.execPath, ECHO], inputs: ['title', 'excerpt'] } }, count({ id: 'flags', textOutput: false }), count({ id: 'spans', textOutput: true })];
  await run(store, refs);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM stage_outputs').get().n, 16);
  // 502-504 leave the board on day 22 (LEGACY rules: the first complete miss closes)
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items: ITEMS().slice(0, 1), complete: true, emptyOk: true }, now: () => T(22), rules: LEGACY_RULES });
  const by = () => Object.fromEntries(store.db.prepare('SELECT stage, COUNT(*) AS n FROM stage_outputs GROUP BY stage').all().map((r) => [r.stage, Number(r.n)]));
  assert.equal(store.compact({ closedDays: 7, now: () => T(26).getTime(), vacuum: 'none' }).closed_derived_dropped, 0, 'closed 4 days ago: kept');
  const dry = store.compact({ closedDays: 7, now: () => T(30).getTime(), vacuum: 'none', dryRun: true });
  assert.equal(dry.closed_derived_dropped, 0);
  assert.deepEqual(by(), { clean: 4, flags: 4, spans: 4, title_norm: 4 }, 'dry run drops nothing');
  const rep = store.compact({ closedDays: 7, now: () => T(30).getTime(), vacuum: 'none' });
  assert.equal(rep.closed_derived_dropped, 6);
  assert.deepEqual(by(), { clean: 1, flags: 4, spans: 1, title_norm: 4 }, 'text-bearing outputs (exec default, textOutput: true) of the 3 closed postings went');
  const openId = store.db.prepare("SELECT DISTINCT id FROM postings WHERE status = 'open'").get().id;
  assert.deepEqual(Object.keys(stageValues(store, openId)).sort(), ['clean', 'flags', 'spans', 'title_norm']);
  // only derived text left (posting text already gone): still dropped by a later compact
  store.db.prepare("UPDATE stage_outputs SET text_output = 1 WHERE stage = 'flags'").run();
  assert.equal(store.compact({ closedDays: 7, now: () => T(31).getTime(), vacuum: 'none' }).closed_derived_dropped, 3);
  store.close();
});

test('lease: a holder on this host whose process is gone is taken over at once; a live or remote holder keeps it', async () => {
  const { store } = await fixture();
  const DEAD = 2147483646;   // no such pid
  const far = Date.now() + 3600e3;
  const put = (owner) => store.db.prepare("INSERT INTO leases (board, token, owner, expires) VALUES ('stages:stages', 'x', ?, ?) ON CONFLICT (board) DO UPDATE SET owner = excluded.owner, expires = excluded.expires").run(owner, far);
  assert.equal(holderDead(`${hostname()}:${DEAD}:stages`), true);
  assert.equal(holderDead(`${hostname()}:${DEAD}:stages`, { probe: () => { const e = new Error('perm'); e.code = 'EPERM'; throw e; } }), false, 'EPERM: alive under another user');
  assert.equal(holderDead(`other-host:${DEAD}:stages`), false);
  assert.equal(holderDead(`${hostname()}:${process.pid}:stages`), false);
  put(`other-host:${DEAD}:stages`);
  assert.match((await run(store, ['title_norm'])).skipped, /lease held/);
  put(`${hostname()}:${process.ppid}:stages`);
  assert.match((await run(store, ['title_norm'])).skipped, /lease held/, 'a live process on this host keeps its lease');
  put(`${hostname()}:${DEAD}:stages`);
  const lines = [];
  const r = await run(store, ['title_norm'], { log: (l) => lines.push(l) });
  assert.equal(r.stages.title_norm.ok, 4);
  assert.ok(lines.some((l) => /lease-takeover: "stages:stages" was held by .*:2147483646:stages/.test(l)), lines.join('\n'));
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE board = 'stages:stages'").get().n, 0, 'released after the run');
  store.close();
});

test('runner: needs the resolver; a store without resolver run is skipped, not failed', async () => {
  const dir = tmp();
  const store = await openSqliteStore(dir, { storeText: true });
  const r = await run(store, ['title_norm']);
  assert.match(r.skipped, /resolver has not run/);
  store.close();
});

test('CLI: stages list | run | status, with a stages file; bad config exits 2', async () => {
  const { dir, store } = await fixture();
  store.close();
  const cfgDir = tmp();
  const file = join(cfgDir, 'stages.json');
  writeFileSync(file, JSON.stringify({ stages: ['title_norm', { exec: { id: 'wc', version: '1', argv: [process.execPath, ECHO], inputs: ['title'] } }] }));
  const l = cli(['stages', 'list', '--stages', file, '--json']);
  assert.equal(l.status, 0, l.stderr);
  assert.deepEqual(JSON.parse(l.stdout).stages.map((s) => `${s.id}@${s.version}:${s.kind}`), ['title_norm@1:js', 'wc@1:exec']);
  const r = cli(['stages', 'run', '--data', dir, '--stages', file, '--since-bookmark', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  assert.deepEqual([res.postings, res.stages.title_norm.run, res.stages.wc.run], [4, 4, 4]);
  assert.match(r.stderr, /\[stages\] result:/);
  const st = cli(['stages', 'status', '--data', dir, '--stages', file, '--json']);
  assert.equal(st.status, 0, st.stderr);
  const sj = JSON.parse(st.stdout);
  assert.equal(sj.lag, 0);
  assert.deepEqual(sj.outputs.map((o) => `${o.provenance}:${o.status}:${o.n}:${o.current}`), ['title_norm@1:ok:4:true', 'wc@1:ok:4:true']);
  const only = cli(['stages', 'run', '--data', dir, '--stages', file, '--stage', 'wc', '--all', '--json']);
  assert.equal(only.status, 0, only.stderr);
  assert.deepEqual(Object.keys(JSON.parse(only.stdout).stages), ['wc']);
  writeFileSync(file, JSON.stringify({ stages: [{ exec: { id: 'bad', version: '1', argv: 'rm -rf /' } }] }));
  const bad = cli(['stages', 'run', '--data', dir, '--stages', file, '--json']);
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /not a command line/);
  assert.equal(cli(['stages', 'bogus', '--data', dir]).status, 2);
});

test('load: module refs resolve against the base folder; unknown built-ins and bad refs are refused', async () => {
  const [s] = await loadStages([{ module: './counting.mjs', options: { id: 'm', version: '3' } }], FIX);
  assert.equal(s.meta.id, 'm');
  assert.equal(s.meta.version, '3');
  await assert.rejects(loadStages(['nope'], FIX), /no built-in stage/);
  await assert.rejects(loadStages([{ module: './missing.mjs' }], FIX), /not found/);
  await assert.rejects(loadStages([{ foo: 1 }], FIX), /use, module or exec/);
  assert.ok(existsSync(ECHO));
});
