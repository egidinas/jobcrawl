// commitRun keeps state.prev.json by hard link (no data write, no fsync of its own; 2026-11-29 shadow widening). The kept file must be
// the previous committed state, never share later writes, and a state.json that cannot be read is never kept as the rebuild base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardKey, commitRun, lease, openBoard } from '../state/board-store.mjs';
import { emptyState } from '../delta/board-delta.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'jcx-prev-'));
const st = (board, seq, extra = {}) => ({ ...emptyState(board), seq, ...extra });

test('commitRun: state.prev.json is the previous committed state (own inode after the next write), no stray temp files', () => {
  const root = tmp(), b = 'Acme GmbH', dir = join(root, 'boards', boardKey(b));
  commitRun(root, b, st(b, 1, { last_ok: 'one' }), [{ seq: 1, op: 'board-ok', t: 'one' }]);
  commitRun(root, b, st(b, 2, { last_ok: 'two' }), [{ seq: 2, op: 'board-ok', t: 'two' }]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.prev.json'), 'utf8')).seq, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).seq, 2);
  assert.notEqual(statSync(join(dir, 'state.prev.json')).ino, statSync(join(dir, 'state.json')).ino);
  commitRun(root, b, st(b, 3), [{ seq: 3, op: 'board-ok', t: 'three' }]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.prev.json'), 'utf8')).seq, 2);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).seq, 3);
  assert.deepEqual(readdirSync(dir).filter((f) => /\.(tmp|lnk)$/.test(f)), []);
  assert.equal(openBoard(root, b).seq, 3);
});

test('commitRun: an unreadable state.json is not kept as state.prev.json', () => {
  const root = tmp(), b = 'Beta', dir = join(root, 'boards', boardKey(b));
  commitRun(root, b, st(b, 1), [{ seq: 1, op: 'board-ok', t: 'one' }]);
  commitRun(root, b, st(b, 2), [{ seq: 2, op: 'board-ok', t: 'two' }]);
  writeFileSync(join(dir, 'state.json'), '{not json');
  commitRun(root, b, st(b, 3), [{ seq: 3, op: 'board-ok', t: 'three' }]);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.prev.json'), 'utf8')).seq, 1);
});

test('lease: still compare-and-swap with the relaxed WAL sync (second take refused, release frees it)', async () => {
  const root = tmp();
  const rel = await lease(root, 'C', 60e3);
  assert.ok(rel);
  assert.equal(await lease(root, 'C', 60e3), null);
  rel();
  const again = await lease(root, 'C', 60e3);
  assert.ok(again); again();
});
