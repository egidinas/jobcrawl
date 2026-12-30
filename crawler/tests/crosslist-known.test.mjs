import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonTitle, isCrossListing, setKnownSame } from '../crosslist.mjs';

test('titles in any script keep their words', () => {
  assert.ok(canonTitle('销售工程师'));
  assert.notEqual(canonTitle('销售工程师'), canonTitle('研发经理'));
  assert.equal(canonTitle('Ingenieur (m/w/d)'), 'ingenieur');
});

test('a pair the release found is one opening, whatever the fingerprints say', () => {
  const a = { url: 'https://a.example/1', company: 'X', title: 'T', location: 'Bremen' };
  const b = { url: 'https://b.example/2', company: 'Y', title: 'U', location: 'Ulm' };
  setKnownSame([]);
  assert.equal(isCrossListing('', a, '', b, new Set()), false);
  setKnownSame([[b.url, a.url]]);
  assert.equal(isCrossListing('', a, '', b, new Set()), true);
  setKnownSame([]);
});
