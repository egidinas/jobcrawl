// R5: docs/SCHEMAS.md is generated from schemas/ (node scripts/gen-schema-docs.mjs --write); it must be up to date, and name every schema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schemaDocs, DOC, FROZEN } from '../../scripts/gen-schema-docs.mjs';

const SCHEMAS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas');

test('docs/SCHEMAS.md is up to date with schemas/ (run: node scripts/gen-schema-docs.mjs --write)', () => {
  assert.equal(readFileSync(DOC, 'utf8'), schemaDocs());
});

test('the reference covers every schema file and marks exactly posting/v1 and delta/v1 as frozen', () => {
  const text = readFileSync(DOC, 'utf8');
  const files = readdirSync(SCHEMAS).filter((f) => f.endsWith('.schema.json'));
  assert.ok(files.length >= 12);
  for (const f of files) assert.ok(text.includes(`schemas/${f}`), f);
  assert.deepEqual([...FROZEN].sort(), ['delta-v1', 'posting-v1']);
  assert.equal((text.match(/Status: \*\*frozen\*\*/g) ?? []).length, 2);
});
