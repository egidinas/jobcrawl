// docs/PROVIDERS.md is generated (scripts/providers_doc.mjs --write) and must be current.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { providersDoc, DOC, verdictOf } from '../../scripts/providers_doc.mjs';

test('docs/PROVIDERS.md is current (node scripts/providers_doc.mjs --write)', () => {
  assert.equal(readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n'), providersDoc());
});

test('the verdict: exempt for an API key, untracked for no board, pass when one board passed', () => {
  const ledger = { providers: { a: { boards: 3, pass: 2, notpass: 0 }, b: { boards: 1, pass: 0, notpass: 1 } } };
  assert.equal(verdictOf('a', ledger).word, 'pass');
  assert.equal(verdictOf('b', ledger).word, 'open');
  assert.equal(verdictOf('zzz', ledger).kind, 'untracked');
  assert.equal(verdictOf('usajobs', ledger).word, 'exempt');
});
