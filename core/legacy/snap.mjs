// Per-cycle evidence snapshot for the own-path shadow (core/legacy/shadow-run.mjs). Read-only on the crawl's data folder: it hard-links
// the files the crawl replaces by rename (their old inode survives the next cycle's rename), copies the ones written in place, and slices
// the cycle's raw-capture index and triage rows. One snapshot = the crawl outputs right after a cycle's scan() (taken when last-new.json
// changes, its last write) = the inputs of the next cycle. Never writes into the data folder.
//
//   node core/legacy/snap.mjs --data <scan dir> --raw <raw dir> --routing <routing.json> --out <snaps root> [--keep 10] [--companies f]
//
// <out>/<YYYYMMDDTHHMMSSZ>/  hard links + copies (see FILES), triage.jsonl, raw-index.jsonl, lifecycle-events.jsonl, jd/ (descriptions
// written since the previous snapshot) + jd-index.json, meta.json. <out>/snap-state.json keeps the read offsets. Retention: the newest
// --keep snapshot folders; older ones (inside <out> only) are removed and logged.
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const LINKED = ['scan-history.tsv', 'lifecycle/state.json', 'job-meta.json', 'simhash-cache.v2.json', 'title-released.tsv', 'admit-state.json', 'provider-breaker.json'];
export const COPIED = ['last-new.json', 'crawl-state.json', 'source-health.json', 'liveness-guard.json', 'probation-state.json', 'jd-failed.json', 'board-labels.json', 'title-release-extra.json', 'backoff-state.json'];

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** Bytes of a file from `offset` to its end (the file may grow meanwhile: only what exists now). */
function readFrom(file, offset, { align = false } = {}) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    if (size <= offset) return { text: '', end: size };
    const buf = Buffer.allocUnsafe(size - offset);
    let got = 0;
    while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, offset + got); if (n <= 0) break; got += n; }
    // only whole lines: a line being appended right now is left for the next snapshot
    const s = buf.subarray(0, got).toString('utf8');
    const cut = s.lastIndexOf('\n') + 1;
    return { text: s.slice(0, cut), end: offset + Buffer.byteLength(s.slice(0, cut)) };
  } finally { closeSync(fd); }
}

export function takeSnapshot({ data, raw, routing, out, keep = 10, companies = null, overlay = null, extra = [], log = console.log, now = Date.now }) {
  mkdirSync(out, { recursive: true });
  const stFile = join(out, 'snap-state.json');
  let st = {};
  try { st = JSON.parse(readFileSync(stFile, 'utf8')); } catch {}
  const lastNew = join(data, 'last-new.json');
  if (!existsSync(lastNew)) { log('snap: no last-new.json, nothing to do'); return null; }
  const postMs = statSync(lastNew).mtimeMs;
  if (st.post_ms && postMs <= st.post_ms) { log(`snap: last-new.json unchanged since ${new Date(st.post_ms).toISOString()}, nothing to do`); return null; }
  // last-new.json is also rewritten by later cycle steps (the geo step adds places): a change with no new triage row is not a crawl
  const triFile = join(data, 'logs', 'crawl-triage.jsonl');
  if (st.triage_off != null && existsSync(triFile) && statSync(triFile).size === st.triage_off) { log(`snap: last-new.json changed but no new triage row (not a crawl write, e.g. the geo step); skipped`); return null; }
  const t0 = now();
  const dir = join(out, stamp(postMs));
  mkdirSync(join(dir, 'lifecycle'), { recursive: true });
  const meta = { schema: 'own-snap/v1', post_ms: postMs, post: new Date(postMs).toISOString(), prev_post_ms: st.post_ms ?? null, taken: new Date(t0).toISOString(), linked: [], copied: [], missing: [] };
  for (const f of LINKED) {
    const src = join(data, f);
    if (!existsSync(src)) { meta.missing.push(f); continue; }
    try { linkSync(src, join(dir, f)); meta.linked.push(f); } catch (e) { copyFileSync(src, join(dir, f)); meta.copied.push(`${f} (link failed: ${e.code})`); }
  }
  for (const f of COPIED) {
    const src = join(data, f);
    if (!existsSync(src)) { meta.missing.push(f); continue; }
    copyFileSync(src, join(dir, f)); meta.copied.push(f);
  }
  // the page-fill caches of the sitemap-style sources (providers.mjs setCacheDir: replaced by rename, so hard links keep this cycle's copy)
  meta.page_caches = 0;
  mkdirSync(join(dir, 'page-cache'), { recursive: true });
  for (const f of readdirSync(data)) if (/^sitemap-cache-[0-9a-f]+\.json$/.test(f)) { try { linkSync(join(data, f), join(dir, 'page-cache', f)); meta.page_caches++; } catch {} }
  // the EURES lane's answers (crawler/eures-lane.mjs writes them by rename; the crawl reads them instead of europa.eu): hard links
  meta.lane_answers = 0;
  const lane = join(data, 'eures-lane');
  if (existsSync(lane)) {
    mkdirSync(join(dir, 'eures-lane'), { recursive: true });
    for (const f of readdirSync(lane)) if (/^[0-9a-f]{16}\.json\.gz$/.test(f)) { try { linkSync(join(lane, f), join(dir, 'eures-lane', f)); meta.lane_answers++; } catch {} }
  }
  // extra inputs a site-side source reads (e.g. the StartupMap lane's feed, written by rename): hard links under extra/<name>
  meta.extra = [];
  for (const { name, path } of extra) {
    if (!existsSync(path)) continue;
    mkdirSync(join(dir, 'extra'), { recursive: true });
    try { linkSync(path, join(dir, 'extra', name)); } catch { copyFileSync(path, join(dir, 'extra', name)); }
    meta.extra.push(name);
  }
  if (routing && existsSync(routing)) { copyFileSync(routing, join(dir, 'routing.json')); meta.copied.push('routing.json'); }
  if (companies && existsSync(companies)) { copyFileSync(companies, join(dir, 'companies.json')); meta.copied.push('companies.json'); }
  if (overlay && existsSync(overlay)) { copyFileSync(overlay, join(dir, 'companies-overlay.json')); meta.copied.push('companies-overlay.json'); }
  // triage rows since the previous snapshot (crawl-triage.jsonl is rotated to .1 at 20 MB: a smaller file than the offset = rotated)
  const tri = join(data, 'logs', 'crawl-triage.jsonl');
  if (existsSync(tri)) {
    let off = st.triage_off ?? Math.max(0, statSync(tri).size - 2e6);
    if (statSync(tri).size < off) off = 0;
    const { text, end } = readFrom(tri, off, { align: st.triage_off == null });
    writeFileSync(join(dir, 'triage.jsonl'), text);
    meta.triage_rows = text ? text.split('\n').length - 1 : 0;
    st.triage_off = end;
  }
  // raw-capture index rows since the previous snapshot, across day files
  const idx = join(raw, 'index');
  if (existsSync(idx)) {
    const days = readdirSync(idx).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    const fromDay = st.raw_day ?? days.at(-1);
    const parts = [];
    for (const d of days) {
      if (d < fromDay) continue;
      const off = d === st.raw_day ? st.raw_off ?? 0 : (st.raw_day ? 0 : Math.max(0, statSync(join(idx, d)).size - 4e6));
      const { text, end } = readFrom(join(idx, d), off, { align: !st.raw_day });
      parts.push(text);
      st.raw_day = d; st.raw_off = end;
    }
    const all = parts.join('');
    writeFileSync(join(dir, 'raw-index.jsonl'), all);
    meta.raw_rows = all ? all.split('\n').length - 1 : 0;
  }
  // lifecycle event files written since the previous snapshot (append-only, one per cycle: hard links)
  const evRoot = join(data, 'lifecycle', 'events');
  meta.lifecycle_events = [];
  if (existsSync(evRoot)) {
    for (const d of readdirSync(evRoot).sort().slice(-2)) {
      for (const f of readdirSync(join(evRoot, d))) {
        const p = join(evRoot, d, f), m = statSync(p).mtimeMs;
        if (m > (st.post_ms ?? postMs - 3600e3) && m <= postMs + 1000) { linkSync(p, join(dir, 'lifecycle', f)); meta.lifecycle_events.push(`${d}/${f}`); }
      }
    }
  }
  // descriptions written since the previous snapshot (new files and in-place header fixes): copied, with their birth time
  const jd = join(data, 'jd');
  const jdIndex = {};
  if (existsSync(jd)) {
    const since = st.post_ms ?? postMs - 3600e3;
    mkdirSync(join(dir, 'jd'), { recursive: true });
    for (const f of readdirSync(jd)) {
      let s; try { s = statSync(join(jd, f)); } catch { continue; }
      if (s.mtimeMs > since && s.mtimeMs <= postMs + 1000) {
        copyFileSync(join(jd, f), join(dir, 'jd', f));
        jdIndex[f] = { mtime: s.mtimeMs, birth: s.birthtimeMs || null, created: s.birthtimeMs ? s.birthtimeMs > since : null };
      }
    }
  }
  writeFileSync(join(dir, 'jd-index.json'), JSON.stringify(jdIndex));
  meta.jd_files = Object.keys(jdIndex).length;
  meta.ms = now() - t0;
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 1) + '\n');
  st.post_ms = postMs; st.last = dir;
  writeFileSync(`${stFile}.tmp`, JSON.stringify(st, null, 1) + '\n'); renameSync(`${stFile}.tmp`, stFile);
  // retention: the newest `keep` snapshot folders of this root (names are UTC stamps); nothing outside <out> is touched
  const snaps = readdirSync(out).filter((f) => /^\d{8}T\d{6}Z$/.test(f)).sort();
  for (const old of snaps.slice(0, Math.max(0, snaps.length - keep))) { log(`snap: retention removes ${join(out, old)}`); rmSync(join(out, old), { recursive: true, force: true }); }
  log(`snap: ${dir}: linked ${meta.linked.length}, copied ${meta.copied.length}, missing ${meta.missing.join(',') || '-'}, triage ${meta.triage_rows ?? 0} rows, raw ${meta.raw_rows ?? 0} rows, jd ${meta.jd_files}, lifecycle events ${meta.lifecycle_events.length}, ${meta.ms} ms`);
  return { dir, meta };
}

if (/core[\/]legacy[\/]snap\.mjs$/.test(process.argv[1] ?? '')) {
  const a = process.argv.slice(2), opt = (n, d) => (a.includes(`--${n}`) ? a[a.indexOf(`--${n}`) + 1] : d);
  if (a.includes('--help') || !opt('data') || !opt('out')) { console.log('usage: node core/legacy/snap.mjs --data <scan dir> --raw <raw dir> --routing <routing.json> --out <snaps root> [--keep 10] [--companies <file>] [--overlay <file>] [--extra name=path,...]'); process.exit(a.includes('--help') ? 0 : 2); }
  const ts = () => new Date().toISOString();
  try { takeSnapshot({ data: resolve(opt('data')), raw: resolve(opt('raw', '')), routing: opt('routing'), out: resolve(opt('out')), keep: Number(opt('keep', 10)), companies: opt('companies'), overlay: opt('overlay'), extra: (opt('extra') ?? '').split(',').filter(Boolean).map((x) => { const [name, ...p] = x.split('='); return { name, path: p.join('=') }; }), log: (m) => console.log(`${ts()} ${m}`) }); }
  catch (e) { console.error(`${ts()} snap: FAILED ${e?.stack ?? e}`); process.exit(1); }
}
