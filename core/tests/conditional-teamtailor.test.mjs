// Teamtailor keeps its validators when the list changes (ReOrbit, 2026-12-04): a 304 for a changed feed. The conditional cache must not
// ask such hosts conditionally, even when the profile lists them; the list is then read in full and a removed posting is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeConditionalFetch, UNRELIABLE_VALIDATOR_HOSTS } from '../fetch/conditional.mjs';

const ETAG = 'W/"4906acb17db16ae8eb2e573570130814"', LM = 'Thu, 03 Dec 2026 09:30:44 GMT';
const item = (id) => `<item><title>Job ${id}</title><link>https://reorbit.teamtailor.com/jobs/${id}</link></item>`;
const rss = (ids) => `<rss version="2.0"><channel>${ids.map(item).join('')}</channel></rss>`;
/** The Teamtailor behaviour seen live: same ETag and Last-Modified before and after the change, 304 to a matching If-None-Match. */
function teamtailor() {
  const state = { ids: Array.from({ length: 26 }, (_, i) => 8472204 + i), seen: [] };
  state.fetch = async (url, init = {}) => {
    const inm = new Headers(init.headers ?? {}).get('if-none-match');
    state.seen.push({ url: String(url), inm });
    if (inm === ETAG) return new Response(null, { status: 304, headers: { etag: ETAG, 'last-modified': LM } });
    return new Response(rss(state.ids), { status: 200, headers: { etag: ETAG, 'last-modified': LM, 'content-type': 'application/rss+xml' } });
  };
  return state;
}
const count = async (res) => (await res.text()).match(/<item>/g)?.length ?? 0;
const URL_RSS = 'https://reorbit.teamtailor.com/jobs.rss';

test('reproduction: with validators trusted, the removed posting is still served from the cache after a 304', async () => {
  const tt = teamtailor();
  const f = makeConditionalFetch(tt.fetch, { dir: mkdtempSync(join(tmpdir(), 'jcx-tt-')), hosts: ['*.teamtailor.com'], unreliableHosts: [] });
  assert.equal(await count(await f(URL_RSS)), 26);
  tt.ids = tt.ids.filter((id) => id !== 8472229);                 // the posting is unpublished; Teamtailor keeps ETag and Last-Modified
  assert.equal(await count(await f(URL_RSS)), 26, 'the stale list (bug)');
  assert.equal(tt.seen[1].inm, ETAG);
});

test('fix: *.teamtailor.com is never asked conditionally, so the second read lists 25 (the profile may still list the host)', async () => {
  assert.ok(UNRELIABLE_VALIDATOR_HOSTS.includes('*.teamtailor.com'));
  const tt = teamtailor();
  const f = makeConditionalFetch(tt.fetch, { dir: mkdtempSync(join(tmpdir(), 'jcx-tt-')), hosts: ['*.teamtailor.com', 'api.ashbyhq.com'] });
  assert.equal(await count(await f(URL_RSS)), 26);
  tt.ids = tt.ids.filter((id) => id !== 8472229);
  assert.equal(await count(await f(URL_RSS)), 25);
  assert.deepEqual(tt.seen.map((x) => x.inm), [null, null], 'no If-None-Match was sent');
});
