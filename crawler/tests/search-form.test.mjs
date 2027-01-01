// A job board's search form read in place of the ad is not a posting (Diehl, 1 Jan 2027).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueForJudging, isSearchForm, judgedMark } from '../parse-guard.mjs';

test('a search form is recognised, an ad that mentions search terms is not', () => {
  assert.equal(isSearchForm('# Role\n\nStellenbörse\n\nSuche\n\nSuchbegriff\n\nUnternehmensbereiche\n\nAlle anzeigen\n\nMetall\n'), true);
  assert.equal(isSearchForm('Search term\r\nLocations\r\nShow all\r\n'), true);
  assert.equal(isSearchForm('Your tasks:\n- keyword research\n- show all results to the team\n'), false);
  assert.equal(isSearchForm('Keywords\n- SEO\n- SEA\n'), false);
});

test('a role first judged while closed is judged in full when it reopens, then no more', () => {
  assert.equal(dueForJudging(undefined, false), true);
  const closed = judgedMark(false);
  assert.equal(dueForJudging(closed, false), false);
  assert.equal(dueForJudging(closed, true), true);
  const full = judgedMark(true);
  assert.equal(dueForJudging(full, true), false);
  assert.equal(dueForJudging(full, false), false);
});
