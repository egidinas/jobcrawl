// The optional per-board interval hook in crawl.mjs (JOBCRAWL_INTERVAL_HOOK): unset = the crawl's schedule is unchanged; every hook call is
// optional-chained and wrapped, so a missing or failing hook never stops a cycle (fail-open). Source-level checks: crawl.mjs runs a cycle on import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'crawl.mjs'), 'utf8');

test('the hook loads only when JOBCRAWL_INTERVAL_HOOK is set, never on a dry run', () => {
  assert.match(src, /if \(process\.env\.JOBCRAWL_INTERVAL_HOOK && !flag\('dry-run'\)\)/);
});

test('without a hook the due test is the unchanged schedule', () => {
  assert.match(src, /const due = !IH \? dueBase :/);
});

test('every hook call is optional-chained (no hook = no call)', () => {
  const calls = src.match(/\bIH[?.]+\w+\(/g) || [];
  assert.ok(calls.length >= 5);
  for (const c of calls) assert.ok(c.startsWith('IH?.') || c.startsWith('IH.due('), c);
});

test('hook functions are wrapped: a throwing hook falls back to the normal schedule', () => {
  assert.match(src, /catch \(e\) \{ console\.error\(`crawl: interval hook \$\{k\} failed/);
  assert.match(src, /return v === undefined \? dueBase\(c\) : v;/);
});
