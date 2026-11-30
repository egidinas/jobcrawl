// The fixture set of the provider registry: one tape per provider (crawler/tests/fixtures/providers/<id>.json, a trimmed copy of one public
// board's answers; see crawler/tape.mjs) and the explicit exemptions. Used by the fixture test, the coverage report and the provider table.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURE_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'tests/fixtures/providers');

/** Providers whose real answer needs a credential: their tape is synthetic (made from a documented sample answer) and the live parity
 *  verdict cannot be earned on a public board, so the table says "exempt". */
export const API_KEY_EXEMPT = {
  usajobs: 'API key (USAJOBS_KEY and USAJOBS_EMAIL): synthetic fixture from the documented sample answer; no public board without credentials',
};
/** Environment a synthetic fixture needs while it is read (dummy values; the replayer never sends them anywhere). */
export const FIXTURE_ENV = { usajobs: { USAJOBS_KEY: 'fixture-key', USAJOBS_EMAIL: 'fixture@example.invalid' } };

/** The fixture's kind from its tape: 'tape' (recorded from a public board), or 'synthetic' with the reason no live recording exists
 *  (tape.exempt: robots.txt disallows the endpoint, a WAF or login wall, an API key, or no public board with postings was found). */
export const fixtureKind = (tape) => (tape.synthetic ? { kind: 'synthetic', why: tape.exempt ?? '' } : { kind: 'tape', why: tape.recorded_from === 'raw-capture' ? 'saved answers of the live crawl' : '' });

export const fixturePath = (id) => join(FIXTURE_DIR, `${id}.json.gz`);
export const hasFixture = (id) => existsSync(fixturePath(id));
export const loadFixture = (id) => JSON.parse(gunzipSync(readFileSync(fixturePath(id))).toString('utf8'));
/** Tapes are stored gzipped (HTML answers compress about 8 to 1); level 9 and no timestamp, so a re-save of the same tape is the same bytes. */
export const saveFixture = (id, tape) => writeFileSync(fixturePath(id), gzipSync(JSON.stringify(tape), { level: 9 }));
