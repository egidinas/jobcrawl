// The embed stage and the persistent exec mode (row 2B.2; docs/EMBED.md), with a deterministic fake encoder: model change re-embeds all, text
// change re-embeds one, purge removes vectors, KNN on a known set, a persistent child that crashes and restarts, f16/int8 round-trip bounds,
// Matryoshka truncation, the http backend (local server), secrets never in errors or stored rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { runBoardOn } from '../run-board.mjs';
import { LEGACY_RULES } from '../delta/board-delta.mjs';
import { runResolver } from '../resolve/resolver.mjs';
import { runStages } from '../stages/runner.mjs';
import { ExecProcess, execStage } from '../stages/exec.mjs';
import { StageError } from '../stages/contract.mjs';
import { encodeVector, decodeVector, normalise, cosine, toHalf, fromHalf, blobBytes } from '../stages/vectors.mjs';
import { similarPostings, detectSqliteVec } from '../stages/similar.mjs';
import embedStage, { embedText } from '../stages/builtin/embed.mjs';
import { httpBackend, vectorsOf } from '../stages/embed-backends.mjs';
import { buildTools } from '../mcp/tools.mjs';
import { fakeVector } from './fixtures/stages/fake-encoder-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fixtures', 'stages', 'fake-encoder.mjs');
const CLI = join(HERE, '..', '..', 'cli', 'jobcrawl.mjs');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
const cli = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: ENV, input: '' });
const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-embed-'));
const T = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const U = (n) => `https://boards.greenhouse.io/acme/jobs/${n}`;
const job = (n, title, d = `${title}: work in our team, with details about the daily tasks.`) => ({ url: U(n), title, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${d}</p>` });
const ITEMS = () => [job(501, 'Senior Thermal Test Engineer'), job(502, 'AIT Manager'), job(503, 'Quality Lead'), job(504, 'Thermal Engineer')];
const quiet = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fixture(items = ITEMS(), opts = {}) {
  const dir = tmp();
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true, ...opts });
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => T(20) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(20, 12) });
  return { dir, store };
}
const embedRef = (o = {}, log) => ({ use: 'embed', options: { model: 'fake-bow', revision: 'r1', dim: 64, backend: 'exec', dtype: 'f32',
  exec: { argv: [process.execPath, FAKE], env: ['FAKE_LOG', 'FAKE_CRASH_FILE', 'FAKE_SECRET', 'FAKE_BAD_DIM'], timeoutMs: 8000, startupMs: 8000 }, ...o } });
const run = (store, refs, o = {}) => runStages(store, { refs, baseDir: HERE, log: quiet, ...o });
const vecRows = (store) => store.db.prepare('SELECT id, stage, cache_key, model, dim, dtype, length(blob) AS bytes FROM vectors ORDER BY id').all();
const logLines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const withEnv = async (vars, fn) => { const old = {}; for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; } try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } } };

// ---- codec ---------------------------------------------------------------------------------------------------------------------------
const rng = (seed) => () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = (n, seed) => { const r = rng(seed); return Float32Array.from({ length: n }, () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r())); };

test('codec: f32 is exact, f16 stays within its half-precision bound, int8 within half a quantisation step; sizes as documented', () => {
  const v = normalise(gauss(384, 7));
  assert.deepEqual([...decodeVector(encodeVector(v, 'f32'), 'f32', 384)], [...v]);
  const h = decodeVector(encodeVector(v, 'f16'), 'f16', 384);
  let hmax = 0;
  for (let i = 0; i < v.length; i++) { const e = Math.abs(h[i] - v[i]); hmax = Math.max(hmax, e); assert.ok(e <= Math.abs(v[i]) * 2 ** -11 + 2 ** -25, `f16 component ${i}: ${v[i]} -> ${h[i]}`); }
  const i8buf = encodeVector(v, 'int8');
  const i8 = decodeVector(i8buf, 'int8', 384);
  const scale = i8buf.readFloatLE(0);
  let imax = 0;
  for (let i = 0; i < v.length; i++) imax = Math.max(imax, Math.abs(i8[i] - v[i]));
  assert.ok(imax <= scale / 2 + 1e-7, `int8 max error ${imax} vs half step ${scale / 2}`);
  assert.ok(cosine(v, h) > 0.999999 && cosine(v, i8) > 0.9998, `cosines ${cosine(v, h)} ${cosine(v, i8)}`);
  assert.deepEqual([encodeVector(v, 'f32').length, encodeVector(v, 'f16').length, i8buf.length], [384 * 4, 384 * 2, 4 + 384]);
  assert.equal(blobBytes('int8', 384), 388);
  assert.ok(hmax < 3e-4, `f16 max abs error on a unit vector ${hmax}`);
  assert.throws(() => decodeVector(Buffer.alloc(5), 'f16', 384), /expected 768/);
  assert.throws(() => encodeVector(v, 'f64'), /unknown vector dtype/);
});

test('codec: half-float edge cases (zero, negative zero, subnormals, rounding, overflow, nan) and an all-zero int8 vector', () => {
  assert.equal(fromHalf(toHalf(0)), 0);
  assert.ok(Object.is(fromHalf(toHalf(-0)), -0));
  assert.equal(fromHalf(toHalf(1)), 1);
  assert.equal(fromHalf(toHalf(65504)), 65504);
  assert.equal(fromHalf(toHalf(1e6)), Infinity);
  assert.equal(fromHalf(toHalf(-1e6)), -Infinity);
  assert.ok(Number.isNaN(fromHalf(toHalf(NaN))));
  assert.equal(fromHalf(toHalf(2 ** -24)), 2 ** -24, 'smallest subnormal');
  assert.equal(fromHalf(toHalf(1e-9)), 0, 'underflows to zero');
  assert.equal(fromHalf(toHalf(1 + 2 ** -11)), 1, 'ties to even (down)');
  assert.equal(fromHalf(toHalf(1 + 3 * 2 ** -11)), 1 + 2 ** -9, 'ties to even (up)');
  const z = decodeVector(encodeVector(new Float32Array(8), 'int8'), 'int8', 8);
  assert.deepEqual([...z], new Array(8).fill(0));
});

test('codec: Matryoshka truncation takes the first dims values and re-normalises; full vectors are untouched', () => {
  const v = normalise(gauss(256, 3));
  for (const dtype of ['f32', 'f16', 'int8']) {
    const b = encodeVector(v, dtype);
    const t = decodeVector(b, dtype, 256, { dims: 64 });
    assert.equal(t.length, 64);
    assert.ok(Math.abs(Math.hypot(...t) - 1) < 1e-5, `${dtype}: unit length`);
    const manual = normalise(Float32Array.from(v.subarray(0, 64)));
    assert.ok(cosine(t, manual) > 0.9995, `${dtype}: same direction as the first 64 values (${cosine(t, manual)})`);
    assert.equal(decodeVector(b, dtype, 256, { dims: 999 }).length, 256, 'dims beyond dim means the full vector');
  }
});

// ---- persistent exec ---------------------------------------------------------------------------------------------------------------
const proc = (o = {}) => new ExecProcess({ argv: [process.execPath, FAKE], envNames: ['FAKE_LOG', 'FAKE_CRASH_FILE', 'FAKE_SECRET'], timeoutMs: 3000, startupMs: 5000, id: 'fake', ...o });
const emb = (texts) => ({ op: 'embed', dim: 8, texts });

test('persistent exec: one program serves many requests; ids match answers to requests; ready/unknown lines are ignored', async () => {
  const log = join(tmp(), 'log');
  await withEnv({ FAKE_LOG: log }, async () => {
    const p = proc();
    try {
      const a = await p.request(emb(['x']));
      const b = await p.request(emb(['y', 'z']));
      assert.deepEqual([a.vectors.length, b.vectors.length], [1, 2]);
      const [c, d] = await Promise.all([p.request(emb(['p'])), p.request(emb(['q']))]);   // queued, one in flight at a time
      assert.deepEqual([c.vectors.length, d.vectors.length], [1, 1]);
      assert.notEqual(c.req, d.req);
      assert.equal(p.starts, 1);
    } finally { p.close(); }
    await sleep(200);
    assert.equal(logLines(log).filter((l) => l.startsWith('start')).length, 1);
    assert.ok(logLines(log).includes('eof'), 'the program saw EOF on close and exited');
  });
});

test('persistent exec: a crash fails the pending request, the next request restarts the program; stderr is scrubbed of secret values', async () => {
  const d = tmp(), log = join(d, 'log');
  await withEnv({ FAKE_LOG: log, FAKE_CRASH_FILE: join(d, 'crashed'), FAKE_SECRET: 'tok-very-secret-777' }, async () => {
    const p = proc();
    try {
      await p.request(emb(['ok']));
      await assert.rejects(p.request(emb(['CRASHME'])), (e) => {
        assert.ok(e instanceof StageError);
        assert.match(e.message, /exited \(7\); stderr: crashing; token \[redacted:FAKE_SECRET\]/);
        assert.doesNotMatch(e.message, /tok-very-secret-777/);
        return true;
      });
      const r = await p.request(emb(['CRASHME']));           // the crash file exists now: the restarted program answers
      assert.equal(r.vectors.length, 1);
      assert.deepEqual([p.starts, p.restarts], [2, 1]);
    } finally { p.close(); }
    assert.equal(logLines(log).filter((l) => l.startsWith('start')).length, 2);
  });
});

test('persistent exec: a hung request times out on its own timeout (the model-load allowance is only for the first), the program is killed and restarted', async () => {
  const log = join(tmp(), 'log');
  await withEnv({ FAKE_LOG: log }, async () => {
    const p = proc({ timeoutMs: 300, startupMs: 4000 });
    try {
      await p.request(emb(['warm']));                         // first request: startup allowance, loads
      const t0 = Date.now();
      await assert.rejects(p.request(emb(['HANGME'])), (e) => { assert.equal(e.timeout, true); assert.match(e.message, /killed \(timeout after 300 ms\)/); return true; });
      assert.ok(Date.now() - t0 < 2500, 'later requests get timeoutMs only');
      const r = await p.request(emb(['again']));
      assert.equal(r.vectors.length, 1);
      assert.equal(p.restarts, 1);
    } finally { p.close(); }
  });
});

test('persistent exec: restart storms stop, a program that is not there and a broken protocol fail cleanly, argv rules hold', async () => {
  const p = new ExecProcess({ argv: [process.execPath, '-e', 'process.exit(3)'], timeoutMs: 2000, maxRestarts: 2, id: 'dies' });
  const errs = [];
  for (let i = 0; i < 5; i++) errs.push(await p.request({ x: i }).catch((e) => e.message));
  assert.match(errs[0], /exited \(3\)/);
  assert.match(errs[3], /restarted more than 2 times/);
  assert.equal(p.starts, 3);
  p.close();
  const gone = new ExecProcess({ argv: ['/nonexistent/program-xyz'], id: 'gone' });
  await assert.rejects(gone.request({}), /program not found/);
  gone.close();
  const junk = new ExecProcess({ argv: [process.execPath, '-e', "process.stdin.on('data',()=>process.stdout.write('not json\\n'))"], timeoutMs: 2000, id: 'junk' });
  await assert.rejects(junk.request({}), /stdout line is not JSON: not json/);
  junk.close();
  const huge = new ExecProcess({ argv: [process.execPath, '-e', "process.stdin.on('data',()=>process.stdout.write('x'.repeat(5000)))"], timeoutMs: 2000, maxLineBytes: 1000, id: 'huge' });
  await assert.rejects(huge.request({}), /stdout line over 1000 bytes/);
  huge.close();
  assert.throws(() => new ExecProcess({ argv: 'node x.mjs' }), /not a command line/);
  const evil = '$(touch pwned); echo `x` | cat';
  const lit = new ExecProcess({ argv: [process.execPath, '-e', "process.stdin.on('data',()=>process.stdout.write(JSON.stringify({req:'r1',argv:process.argv.slice(1)})+'\\n'))", '--', evil], id: 'lit' });
  assert.deepEqual((await lit.request({})).argv, [evil], 'argv reaches the program literally');
  lit.close();
});

test('persistent exec stage: persistent: true keeps ONE program across batches of a run; every item answered by id', async () => {
  const { store } = await fixture();
  const log = join(tmp(), 'log');
  await withEnv({ FAKE_LOG: log }, async () => {
    const r = await run(store, [{ exec: { id: 'pers', version: '1', persistent: true, argv: [process.execPath, FAKE], env: ['FAKE_LOG'], inputs: ['title'], batch: 2, timeoutMs: 5000, startupMs: 5000 } }]);
    assert.equal(r.stages.pers.ok, 4);
    assert.equal(r.batches, 1);
  });
  const lines = logLines(log);
  assert.equal(lines.filter((l) => l.startsWith('start')).length, 1);
  assert.equal(lines.filter((l) => l.startsWith('req')).length, 2, 'two requests of 2 postings');
  const pids = new Set(store.db.prepare("SELECT value FROM stage_outputs WHERE stage = 'pers'").all().map((x) => JSON.parse(x.value).v.pid));
  assert.equal(pids.size, 1, 'one process answered all of them');
  await sleep(500);
  const pid = Number(logLines(log).find((l) => l.startsWith('start')).split(' ')[1]);
  assert.equal((() => { try { process.kill(pid, 0); return true; } catch { return false; } })(), false, 'the program is gone when the run ends (worker closed)');
  store.close();
});

// ---- embed stage over the runner -----------------------------------------------------------------------------------------------------
test('embed: first run embeds everything, a rerun is all cache hits, vectors carry model/dim/dtype and the stage value holds no blob', async () => {
  const { store } = await fixture();
  const log = join(tmp(), 'log');
  await withEnv({ FAKE_LOG: log }, async () => {
    const r1 = await run(store, [embedRef()]);
    const s = Object.values(r1.stages)[0];
    assert.deepEqual([s.run, s.hit, s.ok], [4, 0, 4]);
    const v = vecRows(store);
    assert.equal(v.length, 4);
    assert.ok(v.every((x) => x.model === 'fake-bow@r1' && x.dim === 64 && x.dtype === 'f32' && x.bytes === 256 && x.stage === 'embed'));
    const row = store.db.prepare("SELECT value, basis, provenance, text_output FROM stage_outputs WHERE stage = 'embed' LIMIT 1").get();
    assert.match(row.provenance, /^embed@1-[0-9a-f]{8}$/);
    assert.equal(row.basis, 'model:fake-bow@r1');
    assert.equal(row.text_output, 0);
    assert.deepEqual(Object.keys(JSON.parse(row.value).v).sort(), ['dim', 'dtype', 'model', 'normalised']);
    assert.ok(row.value.length < 200, 'the value is metadata; the vector is in the vectors table');
    const reqs = logLines(log).filter((l) => l.startsWith('req')).length;
    const r2 = await run(store, [embedRef()], { all: true });
    assert.deepEqual([Object.values(r2.stages)[0].run, Object.values(r2.stages)[0].hit], [0, 4]);
    assert.equal(logLines(log).filter((l) => l.startsWith('req')).length, reqs, 'the encoder was not called again');
  });
  store.close();
});

test('embed: a model revision change re-embeds every posting (and replaces the vectors); a machine setting (timeout, batch) re-embeds nothing; a dtype change does', async () => {
  const { store } = await fixture();
  await run(store, [embedRef()]);
  const before = Object.fromEntries(vecRows(store).map((x) => [x.id, x.cache_key]));
  let r = await run(store, [embedRef({ exec: { ...embedRef().options.exec, timeoutMs: 9000 }, batchSize: 3 })], { all: true });
  assert.deepEqual([Object.values(r.stages)[0].run, Object.values(r.stages)[0].hit], [0, 4], 'timeouts and batch size are not in the key');
  r = await run(store, [embedRef({ revision: 'r2' })], { all: true });
  assert.deepEqual([Object.values(r.stages)[0].run, Object.values(r.stages)[0].hit], [4, 0]);
  const after = vecRows(store);
  assert.equal(after.length, 4, 'the old vectors were replaced, not accumulated');
  assert.ok(after.every((x) => x.model === 'fake-bow@r2' && x.cache_key !== before[x.id]));
  r = await run(store, [embedRef({ revision: 'r2', dtype: 'f16' })], { all: true });
  assert.equal(Object.values(r.stages)[0].run, 4, 'the stored bytes change with the dtype, so the key does too');
  assert.ok(vecRows(store).every((x) => x.dtype === 'f16' && x.bytes === 128));
  r = await run(store, [embedRef({ revision: 'r2', dtype: 'f16', version: '2' })], { all: true });
  assert.equal(Object.values(r.stages)[0].run, 4, 'an explicit version bump re-embeds too');
  store.close();
});

test('embed: a changed description re-embeds only that posting; a field the stage does not declare re-embeds nothing', async () => {
  const { store } = await fixture();
  const log = join(tmp(), 'log');
  await withEnv({ FAKE_LOG: log }, async () => {
    await run(store, [embedRef()]);
    const id = store.db.prepare("SELECT id FROM resolver_members m WHERE rec LIKE '%AIT Manager%' LIMIT 1").get().id;
    const old = store.db.prepare('SELECT cache_key, blob FROM vectors WHERE id = ?').get(id);
    const items = ITEMS();
    items[1] = job(502, 'AIT Manager', 'a completely new description with other tasks and tools');
    await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => T(21) });
    await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(21, 12) });
    const before = logLines(log).filter((l) => l.startsWith('req')).length;
    const r = await run(store, [embedRef()], { all: true });
    const s = Object.values(r.stages)[0];
    assert.deepEqual([s.run, s.hit], [1, 3]);
    const req = logLines(log).filter((l) => l.startsWith('req')).slice(before);
    assert.deepEqual(req.map((l) => l.replace(/^req r\d+ /, '')), ['n=1'], 'one text sent to the encoder');
    const now = store.db.prepare('SELECT cache_key, blob FROM vectors WHERE id = ?').get(id);
    assert.notEqual(now.cache_key, old.cache_key);
    assert.notDeepEqual(Buffer.from(now.blob), Buffer.from(old.blob));
    assert.equal(vecRows(store).length, 4);
    // a title-only stage ignores description edits
    await run(store, [embedRef({ fields: ['title'] })], { all: true });
    items[1] = job(502, 'AIT Manager', 'yet another description');
    await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => T(22) });
    await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(22, 12) });
    const r2 = await run(store, [embedRef({ fields: ['title'] })], { all: true });
    assert.deepEqual([Object.values(r2.stages)[0].run, Object.values(r2.stages)[0].hit], [0, 4]);
  });
  store.close();
});

test('embed: the vector is the fake encoder\'s, normalised, stored in the chosen dtype; storeDim truncates at write time; postings without text are skipped', async () => {
  const { store } = await fixture([job(501, 'Thermal Engineer'), { url: U(502), title: '', location: 'Munich', postedAt: '2026-11-02' }]);
  await run(store, [embedRef({ dtype: 'int8', storeDim: 16 })]);
  const rows = store.db.prepare('SELECT v.id, v.dim, v.dtype, v.blob FROM vectors v').all();
  assert.equal(rows.length, 1, 'the empty posting has no vector');
  assert.deepEqual([rows[0].dim, rows[0].dtype, rows[0].blob.length], [16, 'int8', 20]);
  const got = decodeVector(Buffer.from(rows[0].blob), 'int8', 16);
  const want = normalise(fakeVector('Thermal Engineer\n\nThermal Engineer: work in our team, with details about the daily tasks.', 64).slice(0, 16));
  assert.ok(cosine(got, want) > 0.999, `cosine ${cosine(got, want)}`);
  const sk = store.db.prepare("SELECT COUNT(*) AS n FROM stage_outputs WHERE stage = 'embed' AND status = 'skipped'").get().n;
  assert.equal(sk, 1);
  store.close();
});

test('embed: an encoder that crashes mid-batch fails nothing (the stage worker retries item by item on the restarted program)', async () => {
  const items = [...ITEMS(), job(505, 'CRASHME Engineer')];
  const { store } = await fixture(items);
  const d = tmp(), log = join(d, 'log');
  await withEnv({ FAKE_LOG: log, FAKE_CRASH_FILE: join(d, 'crashed') }, async () => {
    const r = await run(store, [embedRef()]);
    const s = Object.values(r.stages)[0];
    assert.deepEqual([s.ok, s.error, s.timeout], [5, 0, 0]);
    assert.equal(vecRows(store).length, 5);
    assert.ok(logLines(log).filter((l) => l.startsWith('start')).length >= 2, 'the program was restarted');
  });
  store.close();
});

test('embed: a wrong-sized answer fails that posting only and never stores the vector; secrets never reach stored rows', async () => {
  const { store } = await fixture();
  await withEnv({ FAKE_BAD_DIM: '1', FAKE_SECRET: 'tok-very-secret-777' }, async () => {
    const r = await run(store, [embedRef()]);
    const s = Object.values(r.stages)[0];
    assert.equal(s.error, 4);
    assert.equal(vecRows(store).length, 0);
    assert.match(store.db.prepare("SELECT error FROM stage_outputs WHERE stage = 'embed' LIMIT 1").get().error, /returned 3 values, the stage declares dim 64/);
    assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM stage_outputs').all()), /tok-very-secret-777/);
  });
  store.close();
});

test('embed: config is validated at load (model + revision + dim required, no in-process backend), nothing is started or fetched', () => {
  const ok = { model: 'm', revision: 'r', dim: 8, backend: 'exec', exec: { argv: [process.execPath, FAKE] } };
  assert.equal(embedStage(ok).model, 'm@r');
  assert.throws(() => embedStage({ ...ok, model: undefined }), /"model" is required/);
  assert.throws(() => embedStage({ ...ok, revision: undefined }), /"revision" is required/);
  assert.throws(() => embedStage({ ...ok, dim: 0 }), /"dim" is required/);
  assert.throws(() => embedStage({ ...ok, dtype: 'f64' }), /dtype must be/);
  assert.throws(() => embedStage({ ...ok, storeDim: 9 }), /storeDim/);
  assert.throws(() => embedStage({ ...ok, backend: 'onnx' }), /"backend" must be "http" or "exec"/);
  assert.throws(() => embedStage({ ...ok, exec: { argv: 'python enc.py' } }), /not a command line/);
  assert.throws(() => embedStage({ ...ok, backend: 'http', http: { url: 'file:///etc/passwd' } }), /only http\(s\)/);
  assert.throws(() => embedStage({ ...ok, backend: 'http', http: { url: 'http://u:p@h/x' } }), /credentials in the URL/);
  assert.throws(() => embedStage({ ...ok, backend: 'http', http: { url: 'http://h/x', authEnv: 'sk-live-abc def' } }), /variable NAME/);
  const d = embedStage({ ...ok, fields: ['title', 'shape_text.text'] });
  assert.deepEqual([d.inputs, d.deps], [['title'], ['shape_text']]);
  assert.equal(embedText({ input: { title: ' T ', description: null }, upstream: { shape_text: { text: 'clean body' } } }, ['title', 'description', 'shape_text.text'], 100), 'T\n\nclean body');
  assert.equal(embedText({ input: { title: 'x'.repeat(50) }, upstream: {} }, ['title'], 10).length, 10);
});

// ---- http backend ------------------------------------------------------------------------------------------------------------------------
async function encoderServer(handler) {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { const rec = { headers: req.headers, body: b ? JSON.parse(b) : null, url: req.url }; seen.push(rec); handler(rec, res, seen.length); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/v1/embeddings`, seen, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }) };
}
const answer = (rec, res, o = {}) => {
  const data = rec.body.input.map((t, index) => ({ index, embedding: Array.from(fakeVector(t, 64)) }));
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ data: o.reverse ? data.reverse() : data }));
};

test('http backend: POSTs batches with model, kind and the token from the named env var; index order wins; the token never appears in errors', async () => {
  const srv = await encoderServer((rec, res) => {
    if (rec.headers.authorization !== 'Bearer s3cr3t-token-1') { res.statusCode = 401; res.end('bad token s3cr3t-token-9'); return; }
    answer(rec, res, { reverse: true });
  });
  try {
    await withEnv({ JC_EMBED_TOKEN: 's3cr3t-token-1' }, async () => {
      const be = httpBackend({ url: srv.url, authEnv: 'JC_EMBED_TOKEN' }, { model: 'fake-bow', revision: 'r1' });
      const v = await be.embed(['alpha beta', 'gamma'], { kind: 'query' });
      assert.deepEqual(v.map((x) => [...x]), ['alpha beta', 'gamma'].map((t) => [...fakeVector(t, 64)]), 'sorted back into input order by "index"');
      assert.deepEqual([srv.seen[0].body.model, srv.seen[0].body.revision, srv.seen[0].body.kind, srv.seen[0].body.input.length], ['fake-bow', 'r1', 'query', 2]);
    });
    await withEnv({ JC_EMBED_TOKEN: 's3cr3t-token-9' }, async () => {
      const be = httpBackend({ url: srv.url, authEnv: 'JC_EMBED_TOKEN', retries: 0 }, { model: 'm', revision: 'r' });
      await assert.rejects(be.embed(['x']), (e) => { assert.match(e.message, /HTTP 401: bad token \[redacted\]/); assert.doesNotMatch(e.message, /s3cr3t/); return true; });
    });
    await assert.rejects(httpBackend({ url: srv.url, authEnv: 'JC_EMBED_NOT_SET' }, { model: 'm', revision: 'r' }).embed(['x']), /JC_EMBED_NOT_SET is not set/);
  } finally { await srv.close(); }
});

test('http backend: retries 5xx/429 with backoff, gives up on 4xx at once, times out, refuses redirects, rejects miscounted answers', async () => {
  let n = 0;
  const srv = await encoderServer((rec, res) => {
    if (rec.url.startsWith('/v1/embeddings') && ++n <= 2) { res.statusCode = n === 1 ? 503 : 429; res.end('busy'); return; }
    answer(rec, res);
  });
  try {
    const be = httpBackend({ url: srv.url, retries: 2 }, { model: 'm', revision: 'r' });
    assert.equal((await be.embed(['x'])).length, 1);
    assert.equal(srv.seen.length, 3, 'two failed attempts and the good one');
  } finally { await srv.close(); }
  const redir = await encoderServer((rec, res) => { res.statusCode = 302; res.setHeader('location', 'http://127.0.0.1:1/steal'); res.end(); });
  try { await assert.rejects(httpBackend({ url: redir.url, retries: 0, authEnv: 'PATH' }, { model: 'm', revision: 'r' }).embed(['x']), /embed http/); assert.equal(redir.seen.length, 1); } finally { await redir.close(); }
  const slow = await encoderServer(() => { /* never answers */ });
  try {
    const t0 = Date.now();
    await assert.rejects(httpBackend({ url: slow.url, timeoutMs: 300, retries: 0 }, { model: 'm', revision: 'r' }).embed(['x']), (e) => { assert.equal(e.timeout, true); assert.match(e.message, /no answer within 300 ms/); return true; });
    assert.ok(Date.now() - t0 < 3000);
  } finally { await slow.close(); }
  const bad = await encoderServer((rec, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ embeddings: [[1, 2]] })); });
  try { await assert.rejects(httpBackend({ url: bad.url, retries: 0 }, { model: 'm', revision: 'r' }).embed(['a', 'b']), /1 vector\(s\) for 2 text\(s\)/); } finally { await bad.close(); }
  assert.throws(() => vectorsOf({ nope: 1 }, 1), /no data\[\]\.embedding/);
  const b64 = Buffer.alloc(8); b64.writeFloatLE(1.5, 0); b64.writeFloatLE(-2, 4);
  assert.deepEqual([...vectorsOf({ vectors: [b64.toString('base64')] }, 1)[0]], [1.5, -2]);
});

test('http backend through the runner: only added/changed postings are sent, in batches of batchSize; the token stays out of every stored row', async () => {
  const srv = await encoderServer((rec, res) => answer(rec, res));
  const { store } = await fixture();
  try {
    await withEnv({ JC_EMBED_TOKEN: 's3cr3t-token-1' }, async () => {
      const ref = { use: 'embed', options: { model: 'fake-bow', revision: 'h1', dim: 64, dtype: 'f16', backend: 'http', batchSize: 3, http: { url: srv.url, authEnv: 'JC_EMBED_TOKEN' } } };
      const r = await run(store, [ref]);
      assert.equal(Object.values(r.stages)[0].ok, 4);
      assert.deepEqual(srv.seen.map((s) => s.body.input.length), [3, 1]);
      assert.equal(vecRows(store).length, 4);
      await run(store, [ref], { all: true });
      assert.equal(srv.seen.length, 2, 'nothing was sent the second time');
      await run(store, [{ ...ref, options: { ...ref.options, revision: 'h2' } }], { all: true });
      assert.equal(srv.seen.length, 4, 'a new revision re-sends everything');
      assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM stage_outputs').all()), /s3cr3t/);
    });
  } finally { await srv.close(); store.close(); }
});

// ---- purge, retention, KNN ---------------------------------------------------------------------------------------------------------
test('purge removes the vectors of the purged posting (library and CLI); closed_days retention keeps vectors (they are not text)', async () => {
  const { dir, store } = await fixture();
  await run(store, [embedRef()]);
  const id = store.db.prepare("SELECT id FROM resolver_members WHERE rec LIKE '%Quality Lead%' LIMIT 1").get().id;
  store.close();
  const p = cli(['purge', '--data', dir, '--id', id, '--reason', 'test', '--json']);
  assert.equal(p.status, 0, p.stderr);
  const s2 = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM vectors WHERE id = ?').get(id).n, 0);
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 3);
  const id2 = s2.db.prepare("SELECT id FROM resolver_members WHERE rec LIKE '%AIT Manager%' LIMIT 1").get().id;
  s2.purge({ id: id2, reason: 'test' });
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM vectors WHERE id = ?').get(id2).n, 0, 'library purge too');
  assert.equal(s2.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 2);
  // a takedown while the batch runs: not undone by the commit (the id is gone from the resolver)
  s2.close();
  const { store: s3 } = await fixture();
  await run(s3, [embedRef()]);
  await runBoardOn(s3, { name: 'Acme' }, { read: { ok: true, items: ITEMS().slice(0, 1), complete: true, emptyOk: true }, now: () => T(22), rules: LEGACY_RULES });
  const rep = s3.compact({ closedDays: 7, now: () => T(30).getTime(), vacuum: 'none' });
  assert.equal(rep.closed_derived_dropped, 0, 'a text-free embed stage output is not dropped');
  assert.equal(s3.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n, 4, 'closed postings keep their vectors');
  s3.close();
});

function put(db, id, stage, model, vec, dtype = 'f32', key = 'sk1_x') {
  db.prepare('INSERT OR REPLACE INTO vectors (id, stage, cache_key, model, dim, dtype, blob, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, stage, key, model, vec.length, dtype, encodeVector(Float32Array.from(vec), dtype), '2026-11-20T00:00:00Z');
}
const ids4 = (store) => store.db.prepare("SELECT g.id AS id, m.rec AS mrec FROM resolver_groups g JOIN (SELECT id AS mid, MIN(rec) AS rec FROM resolver_members GROUP BY id) m ON m.mid = g.id").all().map((r) => ({ id: r.id, title: JSON.parse(r.mrec).title }));

test('KNN: the known set comes back in cosine order over mixed dtypes; self is excluded; other models are skipped; dims compare on the prefix; status filters', async () => {
  const { store } = await fixture();
  await run(store, ['title_norm']);                          // creates the stage and vector tables
  const by = Object.fromEntries(ids4(store).map((x) => [x.title.split(' ')[0] + (x.title.includes('Test') ? 'T' : ''), x.id]));
  const [q, a, b, c] = [by.SeniorT ?? by.Senior, by.AIT, by.Quality, by.Thermal];
  assert.ok(q && a && b && c, JSON.stringify(by));
  store.withTransaction((db) => {
    put(db, q, 'embed', 'm@1', [1, 0, 1, 0]);
    put(db, a, 'embed', 'm@1', [0.5, 0.5, 1, 0], 'f16');
    put(db, b, 'embed', 'm@1', [1, 0, 0, 1], 'int8');
    put(db, c, 'embed', 'm@1', [-1, 0, -1, 0]);
    db.prepare('INSERT INTO resolver_groups (id, status, rec) SELECT ?, status, rec FROM resolver_groups WHERE id = ?').run('jc1_otherspace', q);
    put(db, 'jc1_otherspace', 'embed', 'm@2', [1, 0, 1, 0]);
  });
  const r = similarPostings(store, q, { k: 10 });
  assert.deepEqual(r.results.map((x) => x.id), [a, b, c]);
  assert.ok(Math.abs(r.results[0].score - 0.866025) < 2e-3 && Math.abs(r.results[1].score - 0.5) < 2e-3 && Math.abs(r.results[2].score + 1) < 1e-6, JSON.stringify(r.results.map((x) => x.score)));
  assert.deepEqual([r.model, r.dim, r.dims, r.compared, r.skipped_other_model], ['m@1', 4, 4, 3, 1]);
  assert.equal(r.results[0].title, store.db.prepare('SELECT rec FROM resolver_members WHERE id = ? LIMIT 1').all(a).map((x) => JSON.parse(x.rec).title)[0]);
  assert.deepEqual(similarPostings(store, q, { k: 1 }).results.map((x) => x.id), [a]);
  const t = similarPostings(store, q, { dims: 2 });
  assert.deepEqual(t.results.map((x) => x.id), [b, a, c], 'on the first two values b is the nearest: the order flips');
  assert.equal(t.dims, 2);
  assert.throws(() => similarPostings(store, q, { dims: 5 }), /dims must be an integer 1\.\.4/);
  assert.deepEqual(similarPostings(store, q, { status: 'hidden' }).results, []);
  assert.throws(() => similarPostings(store, 'jc1_nope', {}), /has no vector/);
  store.withTransaction((db) => put(db, a, 'other', 'x@1', [1, 1]));
  assert.throws(() => similarPostings(store, q, {}), /several stages hold vectors/);
  assert.equal(similarPostings(store, q, { stage: 'embed' }).results.length, 3);
  assert.deepEqual(similarPostings(store, a, { stage: 'other' }).results, []);
  store.close();
});

test('KNN: more rows than one page (500) are streamed and the global top k is right', async () => {
  const { store } = await fixture();
  await run(store, ['title_norm']);
  const [{ id: q }] = ids4(store);
  const real = ids4(store).map((x) => x.id);
  store.withTransaction((db) => {
    put(db, q, 'embed', 'm@1', [1, 0, 0]);
    // 1200 synthetic ids in the resolver so the join keeps them
    const ins = db.prepare('INSERT INTO resolver_groups (id, status, rec) SELECT ?, status, rec FROM resolver_groups WHERE id = ?');
    for (let i = 0; i < 1200; i++) {
      const id = `jc1_syn${String(i).padStart(5, '0')}`;
      ins.run(id, q);
      put(db, id, 'embed', 'm@1', [Math.cos(i / 1200), Math.sin(i / 1200) + 0.0001, 0]);
    }
    for (const id of real) if (id !== q) put(db, id, 'embed', 'm@1', [-1, 0, 0]);
  });
  const r = similarPostings(store, q, { k: 3, fields: false });
  assert.deepEqual(r.results.map((x) => x.id), ['jc1_syn00000', 'jc1_syn00001', 'jc1_syn00002']);
  assert.equal(r.compared, 1203);
  store.close();
});

test('CLI similar and the MCP tool similar_postings answer from stored vectors only (read-only)', async () => {
  const { dir, store } = await fixture();
  await withEnv({}, async () => { await run(store, [embedRef()]); });
  const q = store.db.prepare("SELECT id FROM resolver_members WHERE rec LIKE '%Thermal Engineer%' AND rec NOT LIKE '%Senior%' LIMIT 1").get().id;
  const tools = await buildTools({ store });
  const t = tools.find((x) => x.name === 'similar_postings');
  assert.equal(t.inputSchema.required[0], 'id');
  const res = await t.handler({ id: q, k: 2 });
  const rows = res.data.results;
  assert.equal(rows.length, 2);
  assert.match(rows[0].title, /Thermal/, 'the other thermal posting is the nearest by shared words');
  assert.ok(rows.every((x) => x.untrusted === true && typeof x.score === 'number'));
  assert.equal((await t.handler({ id: 'jc1_missing' })).isError, true);
  store.close();
  const j = cli(['similar', '--data', dir, '--id', q, '--k', '2', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const o = JSON.parse(j.stdout);
  assert.deepEqual([o.results.length, o.stage, o.model, o.dim], [2, 'embed', 'fake-bow@r1', 64]);
  assert.match(o.results[0].title, /Thermal/);
  const txt = cli(['similar', '--data', dir, '--id', q, '--dims', '16']);
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /16\/64 dims/);
  assert.equal(cli(['similar', '--data', dir, '--id', 'jc1_missing']).status, 2);
  assert.equal(cli(['similar', '--data', dir]).status, 2);
  const s2 = await openSqliteStore(dir);
  const before = s2.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n;
  s2.close();
  assert.equal(before, 4);
});

test('sqlite-vec is detected, never required: the answer is a plain object either way', async () => {
  const d = await detectSqliteVec();
  assert.equal(typeof d.available, 'boolean');
  if (!d.available) assert.equal(typeof d.reason, 'string');
});
