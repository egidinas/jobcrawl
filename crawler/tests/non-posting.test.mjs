import test from 'node:test';
import assert from 'node:assert/strict';
import { lostPosting, listsOtherPostings } from '../parse-guard.mjs';

test('a redirect that drops the posting number is another page', () => {
  assert.equal(lostPosting('https://career.diehl.com/Vacancies/18826/Description/31', 'https://new.diehl.com/career/de/jobs-bewerbung/stellenboerse/'), true);
  assert.equal(lostPosting('https://jobs.example.com/job/1234571', 'https://jobs.example.com/en/job/engineer-1234571'), false);
  assert.equal(lostPosting('https://x.example.com/jobs/flight-engineer', 'https://x.example.com/jobs/flight-engineer-2'), false);
});

test('a text naming many other openings is a list, not a posting', () => {
  const titles = Array.from({ length: 14 }, (_, i) => `Flight software engineer number ${i}`);
  const list = titles.join('\n');
  assert.equal(listsOtherPostings(list, titles[0], titles), true);
  assert.equal(listsOtherPostings(`You will work with our ${titles[1]} and ${titles[2]}.`, titles[0], titles), false);
  assert.equal(listsOtherPostings(list, titles[0], []), false);
});
