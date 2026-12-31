import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countryName } from '../providers.mjs';

test('a country code is written as the country, not as something that reads like a US state', () => {
  assert.equal(countryName('ma'), 'Morocco');
  assert.equal(countryName('in'), 'India');
  assert.equal(countryName('de'), 'Germany');
  assert.equal(countryName('us'), 'US');
  assert.equal(countryName(undefined), '');
});
