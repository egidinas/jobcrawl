// bench/ops/own-arm.mjs on a fixture: waits for the first 2 cycles after --after, arms (keeping every other routing key), watches,
// disarms on a red cycle; a red among the first 2 blocks the arm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'own-arm.mjs');
const ROUTE = { schema: 'routing/v1', kill_switch: false, allow_new: true, default: 'new', wide_new: 'baseline', ledger: '/x/ledger.json', providers: { a: 'new' }, boards: { X: 'legacy' } };

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'own-arm-'));
  for (const s of ['reports', 'cycles', 'jcx']) mkdirSync(join(d, s));
  writeFileSync(join(d, 'jcx', 'routing.json'), JSON.stringify(ROUTE));
  const rep = (name, start, owned, ident, differ) => writeFileSync(join(d, 'reports', `${name}.json`), JSON.stringify({ cycle: start, clock: { start }, boards_owned: owned, boards_identical: ident, files: { 'scan-history.tsv': { compared: 100, identical: 100 - differ, differ } } }));
  const run = () => { const r = spawnSync(process.execPath, [SCRIPT, '--routing', join(d, 'jcx', 'routing.json'), '--reports', join(d, 'reports'), '--cycles', join(d, 'cycles'), '--state', join(d, 'jcx', 'own-arm-state.json'), '--after', '2000-01-01T00:00:00Z'], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const routing = () => JSON.parse(readFileSync(join(d, 'jcx', 'routing.json'), 'utf8'));
  const state = () => JSON.parse(readFileSync(join(d, 'jcx', 'own-arm-state.json'), 'utf8'));
  return { d, rep, run, routing, state };
}

test('own-arm: arms after 2 green cycles past midnight, keeps every routing key, watches, disarms on a red cycle', () => {
  const { d, rep, run, routing, state } = setup();
  try {
    rep('19991231T235500Z', '1999-12-31T23:55:00Z', 400, 300, 5);   // before --after: ignored
    rep('20000101T001000Z', '2000-01-01T00:10:00Z', 400, 397, 0);
    assert.match(run(), /waiting: 1 of 2/);
    assert.equal(routing().own_armed, undefined);
    rep('20000101T003500Z', '2000-01-01T00:35:00Z', 400, 400, 0);
    assert.match(run(), /ARM after 2 green cycles/);
    const r = routing();
    assert.deepEqual(r.own_boards, ['*']); assert.equal(r.own_armed, true);
    for (const k of Object.keys(ROUTE)) assert.deepEqual(r[k], ROUTE[k], `kept ${k}`);
    const t1 = new Date(Date.parse(state().armed_at) + 60e3).toISOString();
    writeFileSync(join(d, 'cycles', 'cycle_2099-01-01_00-00.log'), `${new Date(Date.parse(t1) - 1000).toISOString().slice(0, 19)}+00:00 [cycle] start\n[own] boards owned 410 (all routed new), applied by the new path 380, closes 3\n[cycle] result: OK in 900 s\n`);
    rep('20990101T000000Z', t1, 400, 399, 0);
    assert.match(run(), /green .*own applied 380 of 410/);
    const t2 = new Date(Date.parse(state().armed_at) + 120e3).toISOString();
    writeFileSync(join(d, 'cycles', 'cycle_2099-01-01_00-01.log'), `${new Date(Date.parse(t2) - 1000).toISOString().slice(0, 19)}+00:00 [cycle] start\n[own] boards owned 410, applied by the new path 380\n[cycle] result: OK\n`);
    rep('20990101T000100Z', t2, 400, 399, 2);
    assert.match(run(), /RED: 2 differing history rows/);
    assert.equal(routing().own_armed, false);
    assert.deepEqual(routing().own_boards, ['*']);
    assert.ok(existsSync(join(d, 'jcx', 'OWN_DISARMED.flag')));
    assert.equal(state().phase, 'disarmed');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('own-arm: a red cycle among the first two blocks the arm', () => {
  const { d, rep, run, routing, state } = setup();
  try {
    rep('20000101T001000Z', '2000-01-01T00:10:00Z', 400, 380, 0);   // 95 %
    rep('20000101T003500Z', '2000-01-01T00:35:00Z', 400, 400, 0);
    assert.match(run(), /BLOCKED, not armed/);
    assert.equal(routing().own_armed, undefined);
    assert.equal(state().phase, 'blocked');
    assert.ok(existsSync(join(d, 'jcx', 'OWN_ARM_BLOCKED.flag')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('own-arm: boards the live fetch failed but the replay answered (no row differs) are input differences, not judged (1 Dec 09:11Z)', () => {
  const { d, run, routing, state } = setup();
  try {
    // the 09:11Z report: 375 owned, 371 identical (98.93 %): 3 TIMEOUT_TLS boards answered by the replay, 1 real non-identical board
    const boards = { tsn: { input: 'legacy failed, replay answered', row_diffs: 0, identical: false }, echo: { input: 'legacy failed, replay answered', row_diffs: 0, identical: false },
      data: { input: 'legacy failed, replay answered', row_diffs: 0, identical: false }, eures: { input: 'same', row_diffs: 0, identical: false } };
    const write = (name, start, b) => writeFileSync(join(d, 'reports', `${name}.json`), JSON.stringify({ cycle: start, clock: { start }, boards_owned: 375, boards_identical: 371, boards: b,
      files: { 'scan-history.tsv': { compared: 26894, identical: 26894, differ: 0 } } }));
    write('20000101T001000Z', '2000-01-01T00:10:00Z', boards);
    write('20000101T003500Z', '2000-01-01T00:35:00Z', boards);
    const out = run();
    assert.match(out, /input differences on 3 board\(s\)/);
    assert.equal(routing().own_armed, true, out);
    assert.equal(state().phase, 'armed');
    // replays that answered with DIFFERENT rows are not excused
    const { d: d2, run: run2, state: state2 } = setup();
    try {
      const bad = Object.fromEntries(Object.entries(boards).map(([k, v]) => [k, v.input === 'same' ? v : { ...v, row_diffs: 2 }]));   // replays that wrote other rows
      writeFileSync(join(d2, 'reports', '20000101T001000Z.json'), JSON.stringify({ cycle: '2000-01-01T00:10:00Z', clock: { start: '2000-01-01T00:10:00Z' }, boards_owned: 375, boards_identical: 371, boards: bad, files: { 'scan-history.tsv': { compared: 26894, identical: 26894, differ: 0 } } }));
      writeFileSync(join(d2, 'reports', '20000101T003500Z.json'), JSON.stringify({ cycle: '2000-01-01T00:35:00Z', clock: { start: '2000-01-01T00:35:00Z' }, boards_owned: 375, boards_identical: 371, boards: bad, files: { 'scan-history.tsv': { compared: 26894, identical: 26894, differ: 0 } } }));
      assert.match(run2(), /BLOCKED/);
      assert.equal(state2().phase, 'blocked');
    } finally { rmSync(d2, { recursive: true, force: true }); }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('own-arm: boards the live crawl backed off (--backoff-log), with no differing row, are not judged; without the log they are (2 Dec)', () => {
  const { d, routing } = setup();
  try {
    // the 1 Dec 18:26Z shape: 394 owned, 351 identical; 40 boards differ only in crawl-state.json (back-off due times), 3 real differences
    const boards = {};
    for (let i = 0; i < 40; i++) boards[`dead${i}`] = { input: 'both failed', row_diffs: 0, identical: false };
    for (let i = 0; i < 3; i++) boards[`real${i}`] = { input: 'same', row_diffs: 0, identical: false };
    const write = (name, start) => writeFileSync(join(d, 'reports', `${name}.json`), JSON.stringify({ cycle: start, clock: { start }, boards_owned: 394, boards_identical: 351, boards,
      files: { 'scan-history.tsv': { compared: 30000, identical: 30000, differ: 0 } } }));
    write('20000101T001000Z', '2000-01-01T00:10:00Z');
    write('20000101T003500Z', '2000-01-01T00:35:00Z');
    const bl = join(d, 'backoff-changes.jsonl');
    writeFileSync(bl, Object.keys(boards).filter((b) => b.startsWith('dead')).map((b) => JSON.stringify({ ts: '2000-01-01T00:00:00Z', board: b, rule: 'dead', event: 'back_off' })).join('\n') + '\n');
    const args = (extra) => [SCRIPT, '--routing', join(d, 'jcx', 'routing.json'), '--reports', join(d, 'reports'), '--cycles', join(d, 'cycles'), '--state', join(d, 'jcx', 'own-arm-state.json'), '--after', '2000-01-01T00:00:00Z', '--dry-run', ...extra];
    const without = spawnSync(process.execPath, args([]), { encoding: 'utf8' }).stdout;
    assert.match(without, /BLOCKED|RED/);
    const withLog = spawnSync(process.execPath, args(['--backoff-log', bl]), { encoding: 'utf8' }).stdout;
    assert.match(withLog, /back-off differences on 40 board\(s\)/);
    assert.match(withLog, /ARM after 2 green cycles/);   // 351/354 = 99.15 %
    assert.equal(routing().own_armed, undefined);         // --dry-run writes nothing
  } finally { rmSync(d, { recursive: true, force: true }); }
});
