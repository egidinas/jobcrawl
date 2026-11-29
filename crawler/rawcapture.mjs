// Raw capture: keeps every response the crawler receives from a job feed, byte for byte, so the board can be rebuilt from
// first-party data at any time (descriptions with their HTML structure and every field a provider sends, not only the ones
// the crawler extracts today). Off unless JOBCRAWL_RAW_DIR is set.
//
// It wraps the global fetch of the crawl process, so every provider is covered without touching provider code, including
// the ones that call fetch directly. Bodies are stored once per content (gzipped, named by their SHA-256), so an unchanged
// board between two crawls costs one index line; every response gets a line in a daily index for replay:
//   <dir>/objects/ab/<sha256>.gz          the response body as received
//   <dir>/index/<yyyy-mm-dd>.jsonl        {t, url, method, status, ct, bytes, sha256, new, req}  (req: POST body, up to 16 KB)
// An answer that is not stored (an error status, a redirect the caller handles itself, a binary body) and a request that failed without
// an answer get an index line without a body (no sha256): {t, url, method, status, ct, location?, req?, nobody: true} or
// {t, url, method, status: 0, error: <code>, nobody: true}, so a replay of the cycle meets the same 404, redirect or network error.
// Readers that use bodies skip lines without sha256 (raw-ring.mjs, location-evidence.mjs).
// A failure to capture never fails the crawl; it is counted and reported in the summary line.
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { appendFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const CAPTURE = /json|html|xml|text|javascript/i;
const stats = { responses: 0, new: 0, bytes: 0, newBytes: 0, errors: 0, skipped: 0, indexedOnly: 0 };
let installed = false;

export function rawCaptureStats() {
  return { ...stats };
}

function requestBody(init) {
  const b = init?.body;
  if (b == null) return undefined;
  const s = typeof b === 'string' ? b : b instanceof URLSearchParams ? b.toString() : undefined;
  return s === undefined ? '[non-text body]' : s.length > 16384 ? s.slice(0, 16384) + '[...]' : s;
}

function store(dir, entry, body) {
  const sha = createHash('sha256').update(body).digest('hex');
  const sub = join(dir, 'objects', sha.slice(0, 2));
  const obj = join(sub, `${sha}.gz`);
  const fresh = !existsSync(obj);
  if (fresh) {
    mkdirSync(sub, { recursive: true });
    const tmp = `${obj}.tmp`;
    writeFileSync(tmp, gzipSync(body));
    renameSync(tmp, obj);
    stats.new++;
    stats.newBytes += body.length;
  }
  stats.responses++;
  stats.bytes += body.length;
  const day = new Date().toISOString().slice(0, 10);
  mkdirSync(join(dir, 'index'), { recursive: true });
  appendFileSync(join(dir, 'index', `${day}.jsonl`), JSON.stringify({ ...entry, bytes: body.length, sha256: sha, new: fresh }) + '\n');
}

/** An index line without a body (an answer that is not stored, or a request that failed). Never throws into the caller. */
function indexOnly(dir, entry) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    mkdirSync(join(dir, 'index'), { recursive: true });
    appendFileSync(join(dir, 'index', `${day}.jsonl`), JSON.stringify({ ...entry, nobody: true }) + '\n');
    stats.indexedOnly++;
  } catch { stats.errors++; }
}

/** Wrap globalThis.fetch so that every successful text/JSON/HTML/XML response is stored under dir. Returns false if dir is unset. */
let captureDir = null;
/**
 * An index row for an answer the conditional cache served after a 304 (core/fetch/conditional.mjs): the raw capture sees only the bare
 * 304, so without this an unchanged board would leave no row for the cycle. The body is the cached one (stored once per content, so
 * normally only the index line is new); the row is marked `cache: "revalidated"`. No-op when the raw capture is off.
 */
export function recordServedFromCache({ url, ct = '', body }) {
  if (!captureDir || !body) return;
  try { store(captureDir, { t: new Date().toISOString(), url, method: 'GET', status: 200, ct, cache: 'revalidated' }, Buffer.isBuffer(body) ? body : Buffer.from(body)); }
  catch { stats.errors++; }
}

export function installRawCapture(dir = process.env.JOBCRAWL_RAW_DIR) {
  if (!dir || installed) return Boolean(dir && installed);
  installed = true;
  captureDir = dir;
  mkdirSync(dir, { recursive: true });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    let res;
    try { res = await origFetch(input, init); }
    catch (e) {
      try {
        const url = typeof input === 'string' ? input : input?.url ?? String(input);
        const code = e?.cause?.code ?? e?.code ?? e?.name ?? 'error';
        indexOnly(dir, { t: new Date().toISOString(), url, method: (init?.method || input?.method || 'GET').toUpperCase(), status: 0, error: String(code).slice(0, 60), req: requestBody(init) });
      } catch { stats.errors++; }
      throw e;
    }
    try {
      const ct = res.headers.get('content-type') || '';
      if (res.ok && (CAPTURE.test(ct) || !ct)) {
        const body = Buffer.from(await res.clone().arrayBuffer());
        const url = typeof input === 'string' ? input : input?.url ?? String(input);
        store(dir, { t: new Date().toISOString(), url, method: (init?.method || input?.method || 'GET').toUpperCase(), status: res.status, ct, req: requestBody(init) }, body);
      } else {
        stats.skipped++;
        const url = typeof input === 'string' ? input : input?.url ?? String(input);
        const loc = res.headers.get('location');
        indexOnly(dir, { t: new Date().toISOString(), url, method: (init?.method || input?.method || 'GET').toUpperCase(), status: res.status, ct, ...(loc ? { location: loc } : {}), req: requestBody(init) });
      }
    } catch {
      stats.errors++;
    }
    return res;
  };
  return true;
}

/** One line for the crawl log. */
export function rawCaptureSummary() {
  const mb = (n) => (n / 1e6).toFixed(1);
  return `raw capture: ${stats.responses} responses (${mb(stats.bytes)} MB), ${stats.new} new bodies stored (${mb(stats.newBytes)} MB before gzip), `
    + `${stats.skipped} not captured (error status or binary), ${stats.errors} capture errors`;
}
