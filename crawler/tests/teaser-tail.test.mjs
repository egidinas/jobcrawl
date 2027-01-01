import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSearchForm, isTeaserList } from '../parse-guard.mjs';

const teaser = (t) => `${t}\r\n\r\n21.12.2026\r\n\r\nProduktion\r\n\r\nLaupheim\r\n\r\n-\r\n\r\nDiehl Defence\r\n\r\n`;
const list = teaser('A') + teaser('B') + teaser('C');

test('teasers with nothing before them are not a posting', () => {
  assert.ok(isTeaserList(`# A\r\n\r\n- Company: Diehl\r\n\r\n${list}`));
  assert.ok(isSearchForm(list));
});

test('an ad followed by teasers, and an ad with dates, stay', () => {
  assert.equal(isTeaserList(`${'You plan budgets and report. '.repeat(30)}\n\n${list}`), false);
  assert.equal(isTeaserList('Role\n\n21.12.2026\n\nApply until\n\n31.01.2027\n\n- one'), false);
});
