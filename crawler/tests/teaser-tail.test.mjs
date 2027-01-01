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
  const short = 'CNC Machinist\nSet up milling machines, inspect parts against drawings.\nCompleted apprenticeship and Siemens controls.\nPermanent full-time contract in Ulm with paid training.\nApply now\nRelated jobs';
  assert.equal(isTeaserList(`${short}\n\n${list}`), false);
  assert.equal(isTeaserList(`${list}${short}`), false);
  assert.ok(isTeaserList(`${list}Jobbenachrichtigung einrichten\n\nBelgien - Alle anzeigen\n${'Ort\n'.repeat(100)}`));
  assert.equal(isTeaserList(`${list}${short}\nJobbenachrichtigung einrichten`), false);
  assert.equal(isTeaserList(`CNC Machinist: Set up mills and inspect parts. Apprenticeship required. Permanent contract in Ulm.\n\n${list}`), false);
  assert.equal(isTeaserList('Role\n\n21.12.2026\n\nApply until\n\n31.01.2027\n\n- one'), false);
});
