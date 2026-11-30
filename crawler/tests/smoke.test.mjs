// Provider smoke: the status state machine (promotion and demotion with history) and a run over stubbed reads (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextState, runSmoke, smokeProvider, loadBoards, HISTORY_MAX } from '../smoke.mjs';
import { providers } from '../providers.mjs';

const run = (...passes) => passes.reduce((s, p, i) => ({ ...s, ...nextState(s, p, `t${i}`) }), {});

test('a new provider is healthy after one pass, flaky after one failure', () => {
  assert.equal(run(true).status, 'healthy');
  assert.equal(run(false).status, 'flaky');
});

test('three failures in a row demote to degraded; one pass lifts it to flaky; three passes make it healthy again', () => {
  assert.equal(run(true, false).status, 'flaky');
  assert.equal(run(true, false, false).status, 'flaky');
  assert.equal(run(true, false, false, false).status, 'degraded');
  assert.equal(run(true, false, false, false, true).status, 'flaky');
  assert.equal(run(true, false, false, false, true, true).status, 'flaky');
  assert.equal(run(true, false, false, false, true, true, true).status, 'healthy');
});

test('a failure between passes resets the pass streak: flaky does not become healthy on two passes', () => {
  assert.equal(run(true, false, true, true).status, 'flaky');
  assert.equal(run(true, false, true, true, true).status, 'healthy');
  assert.equal(run(true, false, true, false, true, true).status, 'flaky');
});

test('since moves only when the status changes', () => {
  const a = nextState({}, true, 't0'), b = nextState(a, true, 't1');
  assert.equal(b.since, 't0');
  assert.equal(nextState(b, false, 't2').since, 't2');
});

const entry = (name) => ({ name, careers_url: `https://example.invalid/${name}` });
const okRun = (n) => ({ ok: true, items: Array.from({ length: n }, (_, i) => ({ title: `t${i}`, url: `u${i}` })) });

test('smokeProvider: a failing board falls back to the second; an empty read is a failure', async () => {
  const reads = [];
  const read = async (e) => { reads.push(e.name); return e.name === 'a' ? { ok: true, items: [] } : e.name === 'b' ? { ok: false, items: [], error: { cls: 'PARSE', detail: 'x' } } : okRun(2); };
  const row = await smokeProvider('greenhouse', { board: entry('a'), fallback: entry('c') }, { read });
  assert.deepEqual(reads, ['a', 'c']);
  assert.equal(row.ok, true); assert.equal(row.fallback, true); assert.equal(row.items, 2);
  const bad = await smokeProvider('greenhouse', { board: entry('a') }, { read });
  assert.equal(bad.ok, false); assert.equal(bad.cls, 'EMPTY');
});

test('runSmoke writes status.json with history and a run file; providers without a board are no-board; the list file is validated', async () => {
  const out = mkdtempSync(join(tmpdir(), 'smoke-'));
  try {
    const boards = { greenhouse: { board: entry('g') }, lever: { board: entry('l') } };
    let fail = false;
    const read = async (e) => (e.name === 'l' && fail ? { ok: false, items: [], error: { cls: 'HTTP_5XX', detail: 'boom' } } : okRun(1));
    const ids = ['greenhouse', 'lever', 'ashby'];
    let tick = Date.parse('2026-11-30T03:00:00Z');   // an advancing fake clock: the run file is named by its start stamp
    const quiet = { out, boards, read, log: () => {}, ids, now: () => new Date((tick += 60e3)) };
    await runSmoke(quiet);
    fail = true;
    const r = await runSmoke(quiet);
    assert.deepEqual(r.failed, ['lever']);
    const st = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
    assert.equal(st.providers.greenhouse.status, 'healthy');
    assert.equal(st.providers.lever.status, 'flaky');
    assert.equal(st.providers.lever.history.length, 2);
    assert.equal(st.providers.lever.last.cls, 'HTTP_5XX');
    assert.equal(st.providers.ashby.status, 'no-board');
    assert.equal(readdirSync(join(out, 'runs')).length, 2);
    const f = join(out, 'boards.json');
    writeFileSync(f, JSON.stringify({ schema: 'wrong', boards: {} }));
    assert.throws(() => loadBoards(f), /schema/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('runSmoke never overwrites a run file: runs with the same clock keep all their files', async () => {
  const out = mkdtempSync(join(tmpdir(), 'smoke-'));
  try {
    const frozen = { out, boards: { greenhouse: { board: entry('g') } }, read: async () => okRun(1), log: () => {}, ids: ['greenhouse'], now: () => new Date('2026-11-30T03:00:00.000Z') };
    await runSmoke(frozen); await runSmoke(frozen); await runSmoke(frozen);
    assert.deepEqual(readdirSync(join(out, 'runs')).sort(), ['2026-11-30T03-00-00-000Z-2.json', '2026-11-30T03-00-00-000Z-3.json', '2026-11-30T03-00-00-000Z.json']);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('history is capped', async () => {
  const out = mkdtempSync(join(tmpdir(), 'smoke-'));
  try {
    for (let i = 0; i < HISTORY_MAX + 3; i++) await runSmoke({ out, boards: { greenhouse: { board: entry('g') } }, read: async () => okRun(1), log: () => {}, ids: ['greenhouse'] });
    assert.equal(JSON.parse(readFileSync(join(out, 'status.json'), 'utf8')).providers.greenhouse.history.length, HISTORY_MAX);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('the curated list names only registry providers, each with a board that resolves to that provider', async () => {
  const { resolve } = await import('../providers.mjs');
  const boards = loadBoards(new URL('../smoke-boards.json', import.meta.url));
  for (const [id, b] of Object.entries(boards)) {
    assert.ok(providers[id], `${id} is not a provider`);
    if (!b.board) { assert.ok(b.exempt, `${id}: no board needs an exempt reason`); continue; }
    assert.ok(b.board.name && (b.board.careers_url || b.board.slug), `${id}: board needs a name and a careers_url or slug`);
    assert.equal(resolve({ ...b.board, provider: id })?.provider, id);
    if (b.fallback) assert.equal(resolve({ ...b.fallback, provider: id })?.provider, id);
  }
});
