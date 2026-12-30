import test from 'node:test';
import assert from 'node:assert/strict';
import { providers } from '../providers.mjs';
import { planBackfill } from '../detail-backfill.mjs';

const URL1 = 'https://career-x.csod.com/ux/ats/careersite/4/home/requisition/77?c=career-x';
const answer = (body, status = 200) => ({ ok: status < 400, status, url: 'x', text: async () => String(body), json: async () => body });

test('csod: the text of one posting, with the language that has it', async () => {
  const real = globalThis.fetch, seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); if (String(u).includes('/home?')) return answer('csod.context={"cultureID":2,"token":"ab.cd-1"};'); return answer({ data: String(u).endsWith('cultureId=1') ? { displayTitle: 'Projektleiter', externalDescription: `<style>.a{b:c}</style><ul><li>${'Aufgabe '.repeat(70)}</li></ul>` } : { displayTitle: 'insert title of the position', externalDescription: '' } }); };
  try {
    const t = await providers.csod.fetchDescription({ url: URL1 }); assert.ok(t.length > 400 && t.includes('Aufgabe') && !t.includes('<li>') && !t.includes('b:c'));
    await providers.csod.fetchDescription({ url: URL1 }); assert.equal(seen.filter((x) => x.includes('/home?')).length, 1);
  } finally { globalThis.fetch = real; }
});

test('failures from before the reader existed are tried again, later ones wait', () => {
  const row = { url: URL1, company: 'X', status: 'open', first_seen: '2026-12-01' }, history = new Map([[row.url, row]]), boards = new Map([['X', { provider: 'csod', slug: 's' }]]), now = Date.parse('2026-12-25'), next = now + 300 * 864e5;
  assert.equal(planBackfill({ history, boards, now, state: { [row.url]: { tries: 1, ok: false, t: Date.parse('2026-11-05'), next } } }).queue.length, 1);
  assert.equal(planBackfill({ history, boards, now, state: { [row.url]: { tries: 2, ok: false, t: Date.parse('2026-12-24T09:00:00Z'), next } } }).queue.length, 0);
});

test('an opening sentence kept before the reader existed is read again', () => {
  const row = { url: URL1, company: 'X', status: 'open', first_seen: '2026-12-01' }, history = new Map([[row.url, row]]), boards = new Map([['X', { provider: 'csod', slug: 's' }]]), now = Date.parse('2026-12-25');
  const plan = (t, len) => planBackfill({ history, boards, now, jdInfo: () => len, state: { [row.url]: { tries: 1, ok: true, jd: 'written', t: Date.parse(t) } } }).queue.length;
  assert.equal(plan('2026-11-05', 300), 1); assert.equal(plan('2026-11-05', 5000), 0); assert.equal(plan('2026-12-24T09:00:00Z', 300), 0);
});
