// Packs and the atlas pack (row 2B.4; docs/PACKS.md, docs/ATLAS_PACK.md): pack format, tar reader/writer, install only against an
// externally pinned digest, the loader never imports code of a pack that does not verify, the runner refuses such a stage (and its
// dependents) while the others run and the cursor is held; the atlas board_function stage agrees exactly with the Python reference on real
// public postings; the embed http backend's "atlas" format (body, 32-text chunks, body-size chunks, model_id check) against a local fake
// service; the lineage outbox emits only added/changed rows, at least once, and a purge reaches its files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, readdirSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { openSqliteStore } from '../state/sqlite-store.mjs';
import { runBoardOn } from '../run-board.mjs';
import { runResolver } from '../resolve/resolver.mjs';
import { runStages } from '../stages/runner.mjs';
import { loadStages } from '../stages/load.mjs';
import { httpBackend, chunkTexts } from '../stages/embed-backends.mjs';
import { runOutbox, outboxStatus, rowId } from '../stages/outbox.mjs';
import { readTar, writeTarGz, TarError } from '../packs/tar.mjs';
import { readPack, buildPack, installPack, verifyInstalled, readLock, pin, digestOf, PackError } from '../packs/pack.mjs';
import { hashId } from '../state/retention.mjs';
import boardFunction, { tokens, roundHalfEven, npSum32 } from '../../packs/atlas/stages/board-function.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const ATLAS = join(ROOT, 'packs', 'atlas');
const GOLDEN = join(HERE, 'fixtures', 'packs', 'atlas', 'board-function.golden.jsonl');
const CLI = join(ROOT, 'cli', 'jobcrawl.mjs');
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JOBCRAWL_')));
const cli = (args, env = {}) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: { ...ENV, ...env }, input: '' });
const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-packs-'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const T = (d, h = 6) => new Date(Date.UTC(2026, 10, d, h));
const U = (n) => `https://boards.greenhouse.io/acme/jobs/${n}`;
const job = (n, title) => ({ url: U(n), title, location: 'Munich, Germany', postedAt: '2026-11-02', description: `<p>${title}: work in our team on flight hardware.</p>` });
const ITEMS = () => [job(601, 'Senior Systems Engineer (m/w/d)'), job(602, 'AIT Engineer'), job(603, 'Software Engineer Backend'), job(604, 'Werkstudent Marketing')];
const quiet = () => {};

async function fixture(items = ITEMS()) {
  const dir = tmp();
  const store = await openSqliteStore(dir, { storeText: true, keepDescription: true });
  await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items, complete: true, emptyOk: true }, now: () => T(20) });
  await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(20, 12) });
  return { dir, store };
}

/** A small test pack in a fresh folder: one module stage that writes a marker file when its module is imported. */
function testPack(extra = {}) {
  const src = tmp();
  mkdirSync(join(src, 'stages'), { recursive: true });
  mkdirSync(join(src, 'data'), { recursive: true });
  writeFileSync(join(src, 'data', 'words.json'), JSON.stringify({ suffix: '!' }));
  writeFileSync(join(src, 'stages', 'shout.mjs'), `import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.env.JC_PACK_MARKER) writeFileSync(process.env.JC_PACK_MARKER, 'imported');
export default function shout(o = {}, { packDir } = {}) {
  const w = JSON.parse(readFileSync(join(packDir, 'data', 'words.json'), 'utf8'));
  return { id: o.id ?? 'shout', version: '1', inputs: ['title'], run: (items) => items.map((it) => ({ v: String(it.input.title).toUpperCase() + w.suffix })) };
}
`);
  writeFileSync(join(src, 'pack.json'), JSON.stringify({ pack: 1, name: 'tp', version: '1.0.0', licence: 'MIT', attribution: 'test', stages: { shout: { module: 'stages/shout.mjs' } }, files: [], ...extra }));
  const b = buildPack(src);
  return { src, ...b };
}
const profileWith = (lock = {}) => { const p = tmp(); writeFileSync(join(p, 'packs.lock.json'), JSON.stringify({ lock: 1, packs: lock })); return p; };

// ---- tar ------------------------------------------------------------------------------------------------------------------------------
test('tar: deterministic write, round trip, one top folder stripped; links, "..", absolute paths, duplicates and bad checksums refused', () => {
  const files = [{ path: 'b/x.txt', data: Buffer.from('bee') }, { path: 'a.txt', data: Buffer.from('a'.repeat(700)) }];
  const t1 = writeTarGz(files), t2 = writeTarGz([...files].reverse());
  assert.equal(sha(t1), sha(t2), 'same files, same bytes, whatever the order');
  assert.deepEqual(readTar(t1).map((e) => [e.path, e.data.toString()]), [['a.txt', 'a'.repeat(700)], ['b/x.txt', 'bee']]);
  const nested = readTar(writeTarGz([{ path: 'atlas/pack.json', data: Buffer.from('{}') }, { path: 'atlas/d/f', data: Buffer.from('1') }]));
  assert.deepEqual(nested.map((e) => e.path).sort(), ['d/f', 'pack.json']);
  // hand-made headers: a symlink entry, a ".." entry, an absolute path
  const raw = (name, type = '0', body = '') => {
    const h = Buffer.alloc(512);
    h.write(name, 0); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(Buffer.byteLength(body).toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
    let s = 0; for (const x of h) s += x; h.write(s.toString(8).padStart(6, '0') + '\0 ', 148);
    const d = Buffer.from(body); const pad = Buffer.alloc((512 - (d.length % 512)) % 512);
    return Buffer.concat([h, d, pad]);
  };
  const tarOf = (...e) => gzipSync(Buffer.concat([...e, Buffer.alloc(1024)]));
  assert.throws(() => readTar(tarOf(raw('link', '2'))), /only regular files/);
  assert.throws(() => readTar(tarOf(raw('hard', '1'))), /only regular files/);
  assert.throws(() => readTar(tarOf(raw('../evil', '0', 'x'))), TarError);
  assert.throws(() => readTar(tarOf(raw('/etc/passwd', '0', 'x'))), TarError);
  assert.throws(() => readTar(tarOf(raw('a', '0', 'x'), raw('a', '0', 'y'))), /duplicate/);
  const broken = raw('a', '0', 'x'); broken[0] = 'b'.charCodeAt(0);
  assert.throws(() => readTar(tarOf(broken)), /checksum/);
});

// ---- pack format and install -----------------------------------------------------------------------------------------------------------
test('pack: folder and tarball give the same digest (sha256 of pack.json bytes); unlisted, missing or changed files are refused', () => {
  const p = testPack();
  const tgz = join(tmp(), 'tp-1.0.0.tar.gz');
  buildPack(p.src, { out: tgz });
  const a = readPack(p.src), b = readPack(tgz);
  assert.equal(a.digest, b.digest);
  assert.equal(a.digest, digestOf(readFileSync(join(p.src, 'pack.json'))));
  assert.equal(a.digest, p.digest);
  writeFileSync(join(p.src, 'stray.txt'), 'x');
  assert.throws(() => readPack(p.src), (e) => e instanceof PackError && e.code === 'UNLISTED');
  const q = testPack();
  appendFileSync(join(q.src, 'data', 'words.json'), ' ');
  assert.throws(() => readPack(q.src), (e) => e.code === 'FILE_HASH');
  const bad = (m) => { const d = tmp(); writeFileSync(join(d, 'pack.json'), JSON.stringify(m)); return () => readPack(d); };
  assert.throws(bad({ pack: 1, name: 'x', version: '1', licence: 'MIT', attribution: 'a', files: [{ path: '../x', sha256: '0'.repeat(64), bytes: 1 }] }), /unsafe path/);
  assert.throws(bad({ pack: 1, name: 'x', version: '1', attribution: 'a', files: [] }), /licence/);
  assert.throws(bad({ pack: 1, name: 'x', version: '1', licence: 'MIT', attribution: 'a', stages: { s: { module: 'nope.mjs' } }, files: [] }), /not a listed file/);
});

test('install: refused without a pin or with a different pin; --pin writes a missing pin only; an installed copy that changed fails verification', () => {
  const p = testPack();
  const data = tmp(), prof = profileWith();
  const lockFile = join(prof, 'packs.lock.json');
  assert.throws(() => installPack({ source: p.src, dataDir: data, lockFile }), (e) => e.code === 'NOT_PINNED' && e.message.includes(p.digest));
  const r = installPack({ source: p.src, dataDir: data, lockFile, pinIt: true });
  assert.equal(r.installed, true); assert.equal(r.pinned, true);
  assert.equal(readLock(lockFile).packs['tp@1.0.0'], p.digest);
  assert.equal(installPack({ source: p.src, dataDir: data, lockFile }).installed, false, 'same content again: no-op');
  assert.equal(verifyInstalled({ dataDir: data, lockFile, ref: 'tp@1.0.0' }).ok, true);
  // a pin to another digest is never overwritten and refuses the pack
  const prof2 = profileWith({ 'tp@1.0.0': `sha256:${'a'.repeat(64)}` });
  assert.throws(() => installPack({ source: p.src, dataDir: tmp(), lockFile: join(prof2, 'packs.lock.json'), pinIt: true }), (e) => e.code === 'PIN_MISMATCH');
  assert.throws(() => pin(join(prof2, 'packs.lock.json'), 'tp@1.0.0', p.digest), /refused/);
  // tamper with the installed copy
  appendFileSync(join(r.dir, 'stages', 'shout.mjs'), '\n// changed\n');
  const v = verifyInstalled({ dataDir: data, lockFile, ref: 'tp@1.0.0' });
  assert.equal(v.ok, false); assert.equal(v.code, 'FILE_HASH');
  assert.throws(() => installPack({ source: p.src, dataDir: data, lockFile }), (e) => e.code === 'INSTALLED_DIFFERS');
  assert.equal(verifyInstalled({ dataDir: data, lockFile: null, ref: 'tp@1.0.0' }).code, 'NO_LOCK');
});

test('the atlas pack in this repo verifies: pack.json lists every file with its current sha256', () => {
  const p = readPack(ATLAS);
  assert.equal(p.ref, 'atlas@0.1.1');
  assert.deepEqual(Object.keys(p.manifest.stages).sort(), ['board_function', 'embed_atlas']);
  assert.ok(p.manifest.sinks.atlasdb);
  assert.equal(p.manifest.files.find((f) => f.path === 'data/functions.json').sha256, '936f1232423006c624de46046c0def0b61c4ad364573f5cc284b53e067559970', 'functions.json as published (madenetwork.de jobcrawl-profile)');
  const tm = JSON.parse(readFileSync(join(ATLAS, 'data', 'function-title-model.json'), 'utf8'));
  assert.equal(tm.source_sha256, 'a9812f37148815bd1ca7dfbb2cf800617937f4b4455c306f0ac67f81f42030a6', 'title words of the board model file');
  assert.equal(tm.functions.length, 57);
  assert.ok(!('centroids' in tm) && !('seniority' in tm), 'no vector parts in the pack');
});

// ---- the loader gate and the runner ----------------------------------------------------------------------------------------------------
test('load: a pack that does not verify is refused BEFORE its code is imported; a verified pack stage gets packDir and the pack in its key', async () => {
  const p = testPack();
  const data = tmp(), prof = profileWith();
  const lockFile = join(prof, 'packs.lock.json');
  const marker = join(tmp(), 'imported.txt');
  process.env.JC_PACK_MARKER = marker;
  try {
    const refs = [{ pack: 'tp@1.0.0', stage: 'shout' }];
    await assert.rejects(loadStages(refs, prof, { packs: { dataDir: data, lockFile } }), /refused: tp@1.0.0 is not pinned/);
    installPack({ source: p.src, dataDir: data, lockFile, pinIt: true });
    appendFileSync(join(data, 'packs', 'tp', '1.0.0', 'stages', 'shout.mjs'), '\n');
    const marked = await loadStages(refs, prof, { packs: { dataDir: data, lockFile }, refused: 'mark' });
    assert.equal(marked[0].def, null); assert.match(marked[0].meta.refused, /sha256/);
    assert.equal(existsSync(marker), false, 'the tampered module was never imported');
    const data2 = tmp();
    installPack({ source: p.src, dataDir: data2, lockFile });
    const ok = await loadStages(refs, prof, { packs: { dataDir: data2, lockFile } });
    assert.equal(existsSync(marker), true);
    assert.deepEqual(ok[0].meta.packs, ['tp@1.0.0']);
    assert.equal(ok[0].meta.pack, 'tp@1.0.0');
    assert.deepEqual(await ok[0].def.run([{ id: 'x', input: { title: 'hi' } }]), [{ v: 'HI!' }]);
    // a module stage that declares a pack it reads is checked too
    const decl = join(prof, 'decl.mjs');
    writeFileSync(decl, "export default { id: 'decl', version: '1', packs: ['esco@1.2.1'], run: (i) => i.map(() => ({ v: 1 })) };\n");
    const d = await loadStages([{ module: decl }], prof, { packs: { dataDir: data2, lockFile }, refused: 'mark' });
    assert.match(d[0].meta.refused, /esco@1.2.1 is not pinned/);
  } finally { delete process.env.JC_PACK_MARKER; }
});

test('runner: a refused pack stage and its dependents are left out, the others run, the cursor is held; once installed the same stream stages them', async () => {
  const { dir, store } = await fixture();
  const p = testPack();
  const prof = profileWith();
  const lockFile = join(prof, 'packs.lock.json');
  const dep = join(prof, 'after.mjs');
  writeFileSync(dep, "export default { id: 'after', version: '1', deps: ['shout'], run: (i) => i.map((it) => ({ v: `${it.upstream.shout}?` })) };\n");
  const refs = ['title_norm', { pack: 'tp@1.0.0', stage: 'shout' }, { module: dep }];
  const logs = [];
  const r1 = await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, log: (m) => logs.push(m) });
  assert.deepEqual(Object.keys(r1.refused).sort(), ['after', 'shout']);
  assert.match(r1.refused.after, /depends on refused stage shout/);
  assert.equal(r1.stages.title_norm.ok, 4, 'the other stage ran');
  assert.equal(r1.cursor, r1.from, 'cursor held while a stage is refused');
  assert.ok(logs.some((l) => /stage-refused: shout/.test(l)));
  installPack({ source: p.src, dataDir: dir, lockFile, pinIt: true });
  const r2 = await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, log: quiet });
  assert.equal(r2.refused, undefined);
  assert.equal(r2.stages.title_norm.hit, 4);
  assert.equal(r2.stages.shout.ok, 4); assert.equal(r2.stages.after.ok, 4);
  assert.ok(r2.cursor > r2.from, 'the stream moved on');
  const row = store.db.prepare("SELECT value, provenance FROM stage_outputs WHERE stage = 'after' LIMIT 1").get();
  assert.match(JSON.parse(row.value).v, /!\?$/);
  store.close();
});

// ---- board_function: golden agreement with the Python reference -------------------------------------------------------------------------
test('board_function: exact agreement (function, second function, confidence) with jobcrawl/classify/functions.py on >= 50 real public postings', () => {
  const lines = readFileSync(GOLDEN, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const head = lines.shift();
  assert.equal(head.model_sha256, 'a9812f37148815bd1ca7dfbb2cf800617937f4b4455c306f0ac67f81f42030a6');
  assert.ok(lines.length >= 50, `${lines.length} golden rows`);
  const st = boardFunction({}, { packDir: ATLAS });
  const res = st.run(lines.map((r, i) => ({ id: String(i), input: { title: r.title, company: r.company } })));
  const bad = [];
  lines.forEach((r, i) => { const v = res[i].v; if (JSON.stringify([v.fn, v.fn2, v.conf]) !== JSON.stringify(r.expect)) bad.push({ title: r.title, want: r.expect, got: [v.fn, v.fn2, v.conf] }); });
  assert.deepEqual(bad, [], 'every golden row agrees exactly');
  assert.ok(lines.some((r) => r.expect[1]), 'hybrids covered');
  assert.ok(lines.some((r) => /m\/w\/d/i.test(r.title)), 'gender tags covered');
  assert.ok(lines.some((r) => /[äöüß]/.test(r.title)), 'umlauts covered');
  assert.equal(st.basis, undefined, 'basis comes from the model: model:made-fn-title@<sha8>');
  assert.equal(st.model, 'made-fn-title@a9812f37');
});

test('board_function helpers: Python-style Unicode word boundaries, employer words removed, numpy pairwise sum, half-to-even rounding', () => {
  assert.deepEqual(tokens('Ingenieur (m/w/d) 12345', ''), ['ingenieur']);
  assert.deepEqual(tokens('Rocket Lab Systems Engineer', 'Rocket Lab (workday)'), ['systems', 'engineer', 'systems_engineer']);
  assert.deepEqual(tokens('société engineer', 'Soci Corp'), ['société', 'engineer', 'société_engineer'], '"soci" is not a whole word inside "société" (Python \\b is Unicode)');
  assert.deepEqual(tokens('A/B-Tester.', ''), ['a/b-tester']);
  assert.equal(roundHalfEven(2.5), 2); assert.equal(roundHalfEven(3.5), 4); assert.equal(roundHalfEven(58.5), 58); assert.equal(roundHalfEven(-0.5), -0);
  assert.equal(npSum32(Float32Array.from([1, 2, 3])), 6);
  const st = boardFunction({}, { packDir: ATLAS });
  assert.deepEqual(st.run([{ id: 'a', input: { title: '  ', company: 'x' } }]), [{ skip: 'no title' }]);
});

test('board_function through the runner from an installed atlas pack: provenance, basis, the pack in the cache key', async () => {
  const { dir, store } = await fixture();
  const prof = profileWith();
  const lockFile = join(prof, 'packs.lock.json');
  installPack({ source: ATLAS, dataDir: dir, lockFile, pinIt: true });
  const r = await runStages(store, { refs: [{ pack: 'atlas@0.1.1', stage: 'board_function' }], baseDir: prof, packs: { dataDir: dir, lockFile }, log: quiet });
  assert.equal(r.stages.board_function.ok, 4);
  const rows = store.db.prepare("SELECT value, provenance, basis FROM stage_outputs WHERE stage = 'board_function' ORDER BY id").all();
  assert.ok(rows.every((x) => x.provenance === 'board_function@1' && x.basis === 'model:made-fn-title@a9812f37'));
  const fns = rows.map((x) => JSON.parse(x.value).v.fn);
  assert.ok(fns.includes('systems.engineering'), fns.join(','));
  store.close();
});

// ---- embed http backend, format "atlas" ----------------------------------------------------------------------------------------------
async function atlasService({ modelId = 'atlas_v3', dimOverride = null, token = null } = {}) {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = JSON.parse(b);
      seen.push({ headers: req.headers, body, bytes: Buffer.byteLength(b), url: req.url });
      res.setHeader('content-type', 'application/json');
      if (token && req.headers.authorization !== `Bearer ${token}`) { res.statusCode = 401; res.end('{"error":"auth"}'); return; }
      if (req.url !== '/embed' || !Array.isArray(body.texts) || body.texts.length > 32 || Buffer.byteLength(b) > 262144) { res.statusCode = 400; res.end('{"error":"bad"}'); return; }
      const dim = body.dim;
      const vectors = body.texts.map((t) => { const h = createHash('sha256').update(t).digest(); return Array.from({ length: dim }, (_, i) => (h[i % 32] - 127.5) / 128); });
      res.end(JSON.stringify({ vectors, dim: dimOverride ?? dim, model_id: modelId, tokens: body.texts.map((t) => t.length), ms: 1.5 }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/embed`, seen, close: () => new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }) };
}

test('embed http format atlas: body is exactly {texts, dim, kind}; posting -> doc; at most 32 texts per request; model_id and dim checked', async () => {
  const srv = await atlasService({ token: 'tok-123456' });
  const env = { JC_ATLAS_KEY: 'tok-123456' };
  try {
    const be = httpBackend({ format: 'atlas', url: srv.url, authEnv: 'JC_ATLAS_KEY' }, { model: 'atlas_v3', revision: 'v3c', dim: 256, env });
    const texts = Array.from({ length: 70 }, (_, i) => `text number ${i}`);
    const v = await be.embed(texts, { kind: 'posting' });
    assert.equal(v.length, 70); assert.equal(v[0].length, 256);
    assert.deepEqual(srv.seen.map((s) => s.body.texts.length), [32, 32, 6]);
    assert.deepEqual(Object.keys(srv.seen[0].body).sort(), ['dim', 'kind', 'texts']);
    assert.deepEqual([srv.seen[0].body.dim, srv.seen[0].body.kind], [256, 'doc']);
    assert.equal(srv.seen[0].headers.authorization, 'Bearer tok-123456');
    await be.embed(['a query'], { kind: 'query' });
    assert.equal(srv.seen.at(-1).body.kind, 'query');
    // order kept across chunks
    const again = await be.embed([texts[40], texts[1]], { kind: 'posting' });
    assert.deepEqual([...again[0]], [...v[40]]); assert.deepEqual([...again[1]], [...v[1]]);
  } finally { await srv.close(); }
  const wrong = await atlasService({ modelId: 'ax_b03' });
  try {
    const be = httpBackend({ format: 'atlas', url: wrong.url, retries: 0 }, { model: 'atlas_v3', revision: 'v3c', dim: 768 });
    await assert.rejects(be.embed(['x']), /model_id "ax_b03", the stage expects "atlas_v3": nothing stored/);
    assert.equal(wrong.seen.length, 1, 'a model mismatch is permanent: not retried');
    const ok = httpBackend({ format: 'atlas', url: wrong.url, modelId: 'ax_b03' }, { model: 'anything', revision: 'r', dim: 768 });
    assert.equal((await ok.embed(['x']))[0].length, 768);
  } finally { await wrong.close(); }
  const dimBad = await atlasService({ dimOverride: 128 });
  try { await assert.rejects(httpBackend({ format: 'atlas', url: dimBad.url, retries: 0 }, { model: 'atlas_v3', revision: 'r', dim: 256 }).embed(['x']), /dim 128, requested 256/); } finally { await dimBad.close(); }
  assert.throws(() => httpBackend({ format: 'atlas', url: 'http://127.0.0.1:1/embed' }, { model: 'm', revision: 'r', dim: 300 }), /dim must be one of/);
  assert.throws(() => httpBackend({ format: 'atlas', url: 'http://127.0.0.1:1/embed', maxBatch: 64 }, { model: 'm', revision: 'r', dim: 256 }), /maxBatch must be 1..32/);
  assert.throws(() => httpBackend({ format: 'grpc', url: 'http://127.0.0.1:1/' }, { model: 'm', revision: 'r', dim: 256 }), /format must be one of/);
});

test('embed http format atlas: requests stay under the service body limit (multibyte texts); one text too big alone fails permanently', async () => {
  const srv = await atlasService();
  try {
    const big = 'ü'.repeat(3999);                      // ~8 KB of JSON each: 32 of them would exceed 256 KiB
    const be = httpBackend({ format: 'atlas', url: srv.url }, { model: 'atlas_v3', revision: 'v3c', dim: 128 });
    const v = await be.embed(Array.from({ length: 40 }, (_, i) => `${i} ${big}`), { kind: 'posting' });
    assert.equal(v.length, 40);
    assert.ok(srv.seen.every((s) => s.bytes <= 262144 && s.body.texts.length <= 32));
    assert.ok(srv.seen.length >= 2);
    const small = httpBackend({ format: 'atlas', url: srv.url, maxBodyBytes: 1000 }, { model: 'atlas_v3', revision: 'v3c', dim: 128 });
    await assert.rejects(small.embed(['x'.repeat(2000)]), /one text needs a body over 1000 bytes/);
  } finally { await srv.close(); }
  const parts = chunkTexts(['aa', 'bb', 'cc'], { maxTexts: 2, maxBytes: 1e9, bodyOf: (t) => JSON.stringify({ texts: t }) });
  assert.deepEqual(parts, [['aa', 'bb'], ['cc']]);
  const exact = chunkTexts(['aa', 'bb', 'cc'], { maxTexts: 99, maxBytes: Buffer.byteLength(JSON.stringify({ texts: ['aa', 'bb'] })), bodyOf: (t) => JSON.stringify({ texts: t }) });
  assert.deepEqual(exact, [['aa', 'bb'], ['cc']], 'the byte count is exact');
});

test('embed http default format is unchanged (OpenAI style body, one request per batch)', async () => {
  const seen = [];
  const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const body = JSON.parse(b); seen.push(body); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: body.input.map((t, index) => ({ index, embedding: [1, 0, 0] })) })); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const be = httpBackend({ url: `http://127.0.0.1:${srv.address().port}/v1/embeddings`, extra: { truncate: 'END' } }, { model: 'm1', revision: 'r1', dim: 3 });
    await be.embed(Array.from({ length: 40 }, (_, i) => `t${i}`), { kind: 'posting' });
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]).sort(), ['input', 'kind', 'model', 'revision', 'truncate']);
    assert.deepEqual([seen[0].model, seen[0].revision, seen[0].kind, seen[0].input.length], ['m1', 'r1', 'posting', 40]);
  } finally { await new Promise((r) => { srv.close(r); srv.closeAllConnections?.(); }); }
});

test('embed_atlas preset: model ax_b03, the deployment sets revision, url and the bearer key env name; vectors stored as ax_b03@<revision>', async () => {
  const srv = await atlasService({ modelId: 'ax_b03', token: 'key-from-file-123' });
  const { dir, store } = await fixture();
  process.env.JC_TEST_ATLAS_KEY = 'key-from-file-123';
  try {
    const prof = profileWith();
    const lockFile = join(prof, 'packs.lock.json');
    installPack({ source: ATLAS, dataDir: dir, lockFile, pinIt: true });
    const preset = readPack(ATLAS).manifest.stages.embed_atlas.options;
    assert.equal(preset.model, 'ax_b03'); assert.equal(preset.revision, undefined, 'no invented revision in the pack');
    assert.equal(preset.http.authEnv, undefined, 'no key or key name in the pack');
    await assert.rejects(loadStages([{ pack: 'atlas@0.1.1', stage: 'embed_atlas', options: { http: { url: srv.url } } }], prof, { packs: { dataDir: dir, lockFile } }), /revision/, 'without a revision the stage does not load');
    const refs = [{ pack: 'atlas@0.1.1', stage: 'embed_atlas', options: { revision: 'deploy-1', http: { url: srv.url, authEnv: 'JC_TEST_ATLAS_KEY' } } }];
    const r = await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, log: quiet });
    assert.equal(r.stages.embed_atlas.ok, 4);
    assert.ok(srv.seen.every((s) => s.body.kind === 'doc' && s.body.dim === 768 && s.headers.authorization === 'Bearer key-from-file-123'));
    const v = store.db.prepare("SELECT model, dim, dtype FROM vectors WHERE stage = 'embed_atlas'").all();
    assert.equal(v.length, 4); assert.ok(v.every((x) => x.model === 'ax_b03@deploy-1' && x.dim === 768 && x.dtype === 'f16'));
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM stage_outputs').all()).includes('key-from-file-123'), 'the key is never stored');
    const meta = (await loadStages(refs, prof, { packs: { dataDir: dir, lockFile } }))[0].meta;
    assert.deepEqual(meta.packs, [], 'a preset of a built-in does not carry the pack in its key (a new pack version does not re-embed)');
  } finally { delete process.env.JC_TEST_ATLAS_KEY; store.close(); await srv.close(); }
});

test('outbox: a value the stage later skips (embed: no text left, vector removed) is retracted by a delete row for that stage', async () => {
  const srv = await atlasService({ modelId: 'ax_b03' });
  const { dir, store } = await fixture();
  try {
    const prof = profileWith();
    const lockFile = join(prof, 'packs.lock.json');
    installPack({ source: ATLAS, dataDir: dir, lockFile, pinIt: true });
    const refs = [{ pack: 'atlas@0.1.1', stage: 'embed_atlas', options: { revision: 'r1', http: { url: srv.url } } }];
    await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, log: quiet });
    const out = join(dir, 'ob');
    const o = { sink: 'atlasdb', dir: out, stages: ['embed_atlas'], log: quiet };
    assert.deepEqual((await runOutbox(store, o)).rows, { posting: 4, value: 4, delete: 0 });
    const target = store.db.prepare("SELECT id FROM vectors WHERE stage = 'embed_atlas' ORDER BY id LIMIT 1").get().id;
    const sentKey = store.db.prepare("SELECT key FROM outbox_emitted WHERE sink = 'atlasdb' AND id = ? AND part = 'embed_atlas'").get(target).key;
    // the runner's commit of a skip at a new key (as embed does when a posting has no text left): a skipped row, the vector removed
    store.withTransaction((db) => {
      db.prepare("INSERT INTO stage_outputs (id, stage, cache_key, status, value, provenance, basis, t, text_output) VALUES (?, 'embed_atlas', ?, 'skipped', ?, 'embed_atlas@x', 'model:ax_b03@r1', ?, 0)").run(target, `sk1_${'f'.repeat(64)}`, JSON.stringify({ skip: 'no text to embed' }), new Date().toISOString());
      db.prepare("DELETE FROM vectors WHERE id = ? AND stage = 'embed_atlas'").run(target);
    });
    const r = await runOutbox(store, o);
    assert.deepEqual(r.rows, { posting: 0, value: 0, delete: 1 });
    const del = outRows(out).filter((x) => x.op === 'delete');
    assert.equal(del.length, 1);
    assert.deepEqual([del[0].stage, del[0].cache_key, del[0].posting_id_sha256], ['embed_atlas', sentKey, hashId(target)]);
    assert.equal(del[0].posting_id, undefined, 'same shape as the purge delete (hash, no id)');
    assert.deepEqual((await runOutbox(store, o)).rows, { posting: 0, value: 0, delete: 0 }, 'retracted once');
  } finally { store.close(); await srv.close(); }
});

// ---- the lineage outbox ----------------------------------------------------------------------------------------------------------------
const outRows = (dir) => readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort().flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('outbox: only added or changed rows, with lineage; a second run sends nothing; vectors ride along; purge scrubs the files and sends a delete', async () => {
  const srv = await atlasService({ modelId: 'ax_b03' });
  const { dir, store } = await fixture();
  try {
    const prof = profileWith();
    const lockFile = join(prof, 'packs.lock.json');
    installPack({ source: ATLAS, dataDir: dir, lockFile, pinIt: true });
    const refs = [{ pack: 'atlas@0.1.1', stage: 'board_function' }, { pack: 'atlas@0.1.1', stage: 'embed_atlas', options: { revision: 'r1', http: { url: srv.url } } }];
    await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, log: quiet });
    const out = join(dir, 'outbox');
    const o = { sink: 'atlasdb', dir: out, stages: ['board_function', 'embed_atlas'], schema: 'atlasdb-outbox/1', log: quiet };
    const r1 = await runOutbox(store, o);
    assert.deepEqual(r1.rows, { posting: 4, value: 8, delete: 0 });
    const rows = outRows(out);
    const val = rows.find((x) => x.op === 'value' && x.stage === 'board_function');
    assert.equal(val.provenance, 'board_function@1'); assert.equal(val.basis, 'model:made-fn-title@a9812f37'); assert.equal(val.generation, 1);
    assert.match(val.cache_key, /^sk1_/); assert.equal(val.schema, 'atlasdb-outbox/1'); assert.equal(val.held_out, null);
    assert.equal(val.row_id, rowId('atlasdb', val.posting_id, 'board_function', val.cache_key));
    const vec = rows.find((x) => x.op === 'value' && x.stage === 'embed_atlas');
    assert.equal(vec.vector.dim, 768); assert.equal(Buffer.from(vec.vector.b64, 'base64').length, 768 * 2);
    const post = rows.find((x) => x.op === 'posting');
    assert.deepEqual(Object.keys(post.posting).sort(), ['boards', 'company', 'content_hash', 'first_seen', 'location', 'status', 'title', 'url']);
    assert.ok(!JSON.stringify(rows).includes('flight hardware'), 'no description text in the outbox');
    const r2 = await runOutbox(store, o);
    assert.equal(r2.file, null); assert.deepEqual(r2.rows, { posting: 0, value: 0, delete: 0 });
    // one title changes: only that posting's parts are sent again
    await runBoardOn(store, { name: 'Acme' }, { read: { ok: true, items: [job(601, 'Senior Systems Engineer (m/w/d)'), job(602, 'AIT Engineer'), job(603, 'Flight Software Engineer'), job(604, 'Werkstudent Marketing')], complete: true, emptyOk: true }, now: () => T(21) });
    await runResolver(store, { facts: () => ({}), config: { companies: [] }, now: () => T(21, 12) });
    await runStages(store, { refs, baseDir: prof, packs: { dataDir: dir, lockFile }, all: true, log: quiet });
    const r3 = await runOutbox(store, o);
    assert.deepEqual(r3.rows, { posting: 1, value: 2, delete: 0 });
    assert.equal(r3.postings, 1);
    // purge: the next run rewrites the files without that posting and sends a delete by hash
    const changedId = outRows(out).filter((x) => x.op === 'posting').at(-1).posting_id;
    store.purge({ id: changedId, reason: 'test takedown' });
    assert.equal(outboxStatus(store, 'atlasdb').pending_deletes, 1);
    const r4 = await runOutbox(store, o);
    assert.equal(r4.rows.delete, 1); assert.ok(r4.scrubbed.rows >= 5);
    const after = outRows(out);
    assert.ok(!after.some((x) => x.posting_id === changedId), 'the purged posting is gone from every outbox file');
    assert.ok(after.some((x) => x.op === 'delete' && x.posting_id_sha256 === hashId(changedId)));
    assert.equal(outboxStatus(store, 'atlasdb').pending_deletes, 0);
  } finally { store.close(); await srv.close(); }
});

test('outbox: at least once: a crash after the file is written re-sends the same row ids; stale .part files are removed', async () => {
  const { dir, store } = await fixture();
  await runStages(store, { refs: ['title_norm'], baseDir: dir, log: quiet });
  const out = join(dir, 'ob');
  const o = { sink: 'test', dir: out, stages: ['title_norm'], log: quiet };
  await assert.rejects(runOutbox(store, { ...o, hooks: { afterRename: () => { throw new Error('crash'); } } }), /crash/);
  const first = outRows(out).map((x) => x.row_id).sort();
  writeFileSync(join(out, 'test-19990101T000000000Z-1-0.ndjson.part'), '{"half":');
  const r = await runOutbox(store, o);
  assert.deepEqual(r.rows, { posting: 4, value: 4, delete: 0 });
  const all = outRows(out).map((x) => x.row_id);
  assert.deepEqual([...new Set(all)].sort(), first, 'same row ids: consumers dedupe on row_id');
  assert.ok(!readdirSync(out).some((f) => f.endsWith('.part')));
  assert.equal((await runOutbox(store, o)).file, null);
  store.close();
});

test('outbox: files of about fileRows rows, each committed as it is finished: a crash after the first leaves only the rest to resend', async () => {
  const { dir, store } = await fixture();
  await runStages(store, { refs: ['title_norm'], baseDir: dir, log: quiet });
  const out = join(dir, 'ob');
  const o = { sink: 'multi', dir: out, stages: ['title_norm'], fileRows: 3, batch: 2, log: quiet };
  let n = 0;
  await assert.rejects(runOutbox(store, { ...o, hooks: { afterRename: () => { if (++n === 2) throw new Error('crash at the second file'); } } }), /second file/);
  const st = outboxStatus(store, 'multi');
  assert.equal(st.parts.reduce((a, p) => a + p.n, 0), 4, 'the first file (2 postings x 2 parts) was committed');
  const r = await runOutbox(store, o);
  assert.equal(r.rows.posting + r.rows.value, 4, 'only the uncommitted rows are sent again');
  assert.equal(r.files.length, 1, 'the 4 remaining rows: one batch, one file');
  const ids = outRows(out).map((x) => x.row_id);
  assert.equal(new Set(ids).size, 8, 'every part exported, duplicates only from the crashed file');
  assert.equal((await runOutbox(store, o)).file, null);
  store.close();
});

// ---- CLI ----------------------------------------------------------------------------------------------------------------------------
test('CLI: packs install (pin) / verify / list / digest; stages run refuses an unpinned pack stage (exit 2); outbox run from the pack sink', async () => {
  const { dir, store } = await fixture();
  store.close();
  const prof = profileWith();
  const stagesFile = join(prof, 'stages.json');
  writeFileSync(stagesFile, JSON.stringify({ stages: ['title_norm', { pack: 'atlas@0.1.1', stage: 'board_function' }] }));
  let r = cli(['stages', 'run', '--data', dir, '--stages', stagesFile, '--json']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(JSON.parse(r.stdout).refused.board_function, /not pinned/);
  r = cli(['packs', 'install', ATLAS, '--data', dir, '--lock', join(prof, 'packs.lock.json')]);
  assert.equal(r.status, 2); assert.match(r.stderr, /not pinned.*--pin/);
  r = cli(['packs', 'install', ATLAS, '--data', dir, '--lock', join(prof, 'packs.lock.json'), '--pin', '--json']);
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).installed, true);
  r = cli(['packs', 'verify', '--data', dir, '--lock', join(prof, 'packs.lock.json')]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /^ok +atlas@0\.1\.1/);
  r = cli(['packs', 'digest', ATLAS, '--json']);
  assert.equal(JSON.parse(r.stdout).digest, readLock(join(prof, 'packs.lock.json')).packs['atlas@0.1.1']);
  r = cli(['stages', 'list', '--data', dir, '--stages', stagesFile]);
  assert.match(r.stdout, /board_function@1\tjs\tfrom atlas@0\.1\.1/);
  r = cli(['stages', 'run', '--data', dir, '--stages', stagesFile, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).stages.board_function.ok, 4);
  r = cli(['outbox', 'run', '--data', dir, '--dir', join(dir, 'ob'), '--pack', 'atlas@0.1.1', '--sink', 'atlasdb', '--lock', join(prof, 'packs.lock.json'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  assert.deepEqual(res.rows, { posting: 4, value: 4, delete: 0 }, 'embed_atlas did not run: only board_function values');
  r = cli(['outbox', 'status', '--data', dir, '--name', 'atlasdb', '--json']);
  assert.deepEqual(JSON.parse(r.stdout).parts.map((p) => [p.part, p.n]), [['_posting', 4], ['board_function', 4]]);
  // tampering is caught by verify (exit 2) and refuses the stage again
  appendFileSync(join(dir, 'packs', 'atlas', '0.1.1', 'data', 'functions.json'), ' ');
  r = cli(['packs', 'verify', '--data', dir, '--lock', join(prof, 'packs.lock.json')]);
  assert.equal(r.status, 2); assert.match(r.stdout, /FAIL atlas@0\.1\.1.*sha256/);
});

test('examples: the atlas lock pins the digest of the pack in this repo; the stages unit runs with its heap flags (--max-old-space-size=32 --max-semi-space-size=1)', async () => {
  const lock = readLock(join(ROOT, 'examples', 'atlas', 'packs.lock.json'));
  assert.equal(lock.packs['atlas@0.1.1'], readPack(ATLAS).digest, 'examples/atlas/packs.lock.json is stale: re-pin after `jobcrawl packs build packs/atlas`');
  const unit = readFileSync(join(ROOT, 'examples', 'systemd', 'jobcrawl-stages.service'), 'utf8');
  const flags = ['--max-old-space-size=32', '--max-semi-space-size=1'];
  for (const l of unit.split('\n').filter((x) => x.startsWith('ExecStart='))) assert.ok(flags.every((f) => l.includes(`node ${flags.join(' ')} `) && l.includes(f)), l);
  assert.ok(!/NODE_OPTIONS/.test(unit.split('\n').filter((l) => !l.startsWith('#')).join('\n')), 'flags as node arguments, never NODE_OPTIONS (the worker would inherit them)');
  const { dir, store } = await fixture();
  store.close();
  const prof = tmp();
  cpSync(join(ROOT, 'examples', 'atlas', 'packs.lock.json'), join(prof, 'packs.lock.json'));
  writeFileSync(join(prof, 'stages.json'), JSON.stringify({ stages: [{ pack: 'atlas@0.1.1', stage: 'board_function' }] }));
  assert.equal(cli(['packs', 'install', ATLAS, '--data', dir, '--profile', prof]).status, 0, 'installs against the example pin, no --pin needed');
  const r = spawnSync(process.execPath, ['--no-warnings', ...flags, CLI, 'stages', 'run', '--data', dir, '--profile', prof, '--stages', join(prof, 'stages.json'), '--json'], { encoding: 'utf8', env: ENV, input: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).stages.board_function.ok, 4);
  const o = spawnSync(process.execPath, ['--no-warnings', ...flags, CLI, 'outbox', 'run', '--data', dir, '--profile', prof, '--pack', 'atlas@0.1.1', '--sink', 'atlasdb', '--dir', join(dir, 'ob'), '--json'], { encoding: 'utf8', env: ENV, input: '' });
  assert.equal(o.status, 0, o.stderr);
  assert.equal(JSON.parse(o.stdout).rows.value, 4);
});
