// Packs (row 2B.4; docs/PACKS.md): versioned bundles of stage code and reference data, installed and verified against an EXTERNALLY pinned
// hash (design §3.12; review item 7: pack hashes pinned outside the pack).
//
//   a pack       a folder or a tar(.gz) with pack.json at its root and nothing else but the files that pack.json lists:
//                { "pack": 1, "name", "version", "description", "licence", "attribution", "source_url"?, "built_by"?, "stage_api": 1,
//                  "stages": { "<id>": { "module": "stages/x.mjs" } | { "use": "<built-in>", "options": {...} } },
//                  "sinks": { "<name>": {...} }?,
//                  "files": [{ "path", "sha256", "bytes" }] }
//   its digest   "sha256:" + sha256 of the pack.json BYTES. pack.json lists the sha256 of every other file, so the digest covers all of it,
//                whether the pack came as a folder or a tarball (tarball bytes differ with gzip settings; the digest does not).
//   the pin      the consumer's lock file (packs.lock.json beside profile.json): { "lock": 1, "packs": { "atlas@0.1.2": "sha256:..." } }.
//                The pin lives with the consumer, never inside the pack: a pack cannot vouch for itself.
//   installed    <data>/packs/<name>/<version>/ (a copy; immutable per name@version).
//
// verifyInstalled() is the gate: the lock pins name@version, the installed pack.json has that digest, every listed file is present with its
// size and sha256, no unlisted file and no link is there. It re-hashes on every call (a run verifies at start; packs are small).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, lstatSync, renameSync, statSync } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import { readTar, writeTarGz, safeRelPath, TarError } from './tar.mjs';

export const PACK_FILE = 'pack.json';
export const LOCK_FILE = 'packs.lock.json';
export const PACK_FORMAT = 1;
const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const VER_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HEX = /^[0-9a-f]{64}$/;

export class PackError extends Error { constructor(m, code = 'PACK') { super(m); this.name = 'PackError'; this.code = code; } }

const sha = (b) => createHash('sha256').update(b).digest('hex');
export const digestOf = (packJsonBytes) => `sha256:${sha(packJsonBytes)}`;

/** "name@version" -> { name, version }; throws on a bad ref. */
export function parseRef(ref) {
  const m = /^([^@\s]+)@([^@\s]+)$/.exec(String(ref ?? ''));
  if (!m || !NAME_RE.test(m[1]) || !VER_RE.test(m[2])) throw new PackError(`bad pack ref "${ref}" (name@version, name [a-z][a-z0-9_-])`, 'BAD_REF');
  return { name: m[1], version: m[2] };
}

/** Checks a parsed pack.json; returns it. Throws PackError naming the problem. */
export function validateManifest(m) {
  const bad = (x) => { throw new PackError(`pack.json: ${x}`, 'BAD_MANIFEST'); };
  if (!m || typeof m !== 'object' || Array.isArray(m)) bad('not an object');
  if (m.pack !== PACK_FORMAT) bad(`"pack" must be ${PACK_FORMAT} (the pack format)`);
  if (!NAME_RE.test(String(m.name ?? ''))) bad('"name" must match [a-z][a-z0-9_-]{0,39}');
  if (!VER_RE.test(String(m.version ?? ''))) bad('"version" is required');
  for (const k of ['licence', 'attribution']) if (typeof m[k] !== 'string' || !m[k].trim()) bad(`"${k}" is required (shown by \`jobcrawl packs list\`)`);
  if (!Array.isArray(m.files)) bad('"files" must be a list');
  const paths = new Set();
  for (const f of m.files) {
    let p;
    try { p = safeRelPath(f?.path); } catch (e) { bad(`files: ${e.message}`); }
    if (p === PACK_FILE) bad('files: pack.json lists itself');
    if (paths.has(p)) bad(`files: "${p}" listed twice`);
    paths.add(p);
    if (!HEX.test(String(f.sha256 ?? ''))) bad(`files: "${p}" needs a lowercase hex sha256`);
    if (!Number.isInteger(f.bytes) || f.bytes < 0) bad(`files: "${p}" needs bytes`);
  }
  const stages = m.stages ?? {};
  if (typeof stages !== 'object' || Array.isArray(stages)) bad('"stages" must be an object');
  for (const [id, s] of Object.entries(stages)) {
    if (!ID_RE.test(id)) bad(`stages: "${id}" is not a stage id`);
    if (!s || typeof s !== 'object') bad(`stages.${id}: must be an object`);
    if ((s.module != null) === (s.use != null)) bad(`stages.${id}: exactly one of "module" (a file of the pack) or "use" (a built-in stage with preset options)`);
    if (s.module != null && !paths.has(String(s.module))) bad(`stages.${id}: module "${s.module}" is not a listed file`);
    if (s.options != null && (typeof s.options !== 'object' || Array.isArray(s.options))) bad(`stages.${id}: options must be an object`);
  }
  if (m.sinks != null && (typeof m.sinks !== 'object' || Array.isArray(m.sinks))) bad('"sinks" must be an object');
  return m;
}

/** Checks files (Map path -> Buffer, pack.json excluded) against the manifest: every listed file present with its size and sha256, nothing else. */
function checkFiles(m, files, where) {
  const listed = new Map(m.files.map((f) => [f.path, f]));
  for (const p of files.keys()) if (!listed.has(p)) throw new PackError(`${where}: "${p}" is not listed in pack.json (a pack holds only its listed files)`, 'UNLISTED');
  for (const [p, f] of listed) {
    const b = files.get(p);
    if (!b) throw new PackError(`${where}: "${p}" is missing`, 'MISSING_FILE');
    if (b.length !== f.bytes || sha(b) !== f.sha256) throw new PackError(`${where}: "${p}" does not match its sha256 in pack.json (changed or corrupted)`, 'FILE_HASH');
  }
}

/** Every file below dir as Map(rel path -> Buffer); links and anything but files/folders are refused. */
function readTree(dir) {
  const out = new Map();
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name, full = join(d, e.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new PackError(`${full}: links are not allowed in a pack`, 'LINK');
      if (st.isDirectory()) walk(full, p);
      else if (st.isFile()) out.set(p, readFileSync(full));
      else throw new PackError(`${full}: only files and folders are allowed in a pack`, 'NOT_FILE');
    }
  };
  walk(dir, '');
  return out;
}

/** A pack from a folder or a .tar/.tar.gz file: { manifest, digest, packJson (bytes), files (Map without pack.json) }, all files checked. */
export function readPack(source) {
  const src = resolve(String(source));
  if (!existsSync(src)) throw new PackError(`pack source not found: ${src}`, 'NOT_FOUND');
  let tree;
  if (statSync(src).isDirectory()) tree = readTree(src);
  else {
    try { tree = new Map(readTar(readFileSync(src)).map((e) => [e.path, e.data])); } catch (e) { throw new PackError(`${src}: ${e instanceof TarError ? e.message : `not a readable tarball (${e.message})`}`, 'BAD_TAR'); }
  }
  const pj = tree.get(PACK_FILE);
  if (!pj) throw new PackError(`${src}: no pack.json at the root`, 'NO_MANIFEST');
  tree.delete(PACK_FILE);
  let m;
  try { m = JSON.parse(pj.toString('utf8')); } catch (e) { throw new PackError(`${src}: pack.json is not JSON (${e.message})`, 'BAD_MANIFEST'); }
  validateManifest(m);
  checkFiles(m, tree, src);
  return { manifest: m, digest: digestOf(pj), packJson: pj, files: tree, ref: `${m.name}@${m.version}` };
}

// ---- the lock (the consumer's pins) ----------------------------------------------------------------------------------------------------
export function readLock(lockFile) {
  if (!lockFile || !existsSync(lockFile)) return { lock: 1, packs: {} };
  let j;
  try { j = JSON.parse(readFileSync(lockFile, 'utf8')); } catch (e) { throw new PackError(`${lockFile}: not JSON (${e.message})`, 'BAD_LOCK'); }
  const packs = j?.packs ?? {};
  if (typeof packs !== 'object' || Array.isArray(packs)) throw new PackError(`${lockFile}: "packs" must be an object`, 'BAD_LOCK');
  for (const [ref, d] of Object.entries(packs)) {
    parseRef(ref);
    if (!/^sha256:[0-9a-f]{64}$/.test(String(d))) throw new PackError(`${lockFile}: ${ref} must pin "sha256:<64 hex>"`, 'BAD_LOCK');
  }
  return { lock: 1, packs };
}

/** Adds a pin. An existing different pin for the same name@version is never overwritten (edit the lock file by hand to change it). */
export function pin(lockFile, ref, digest) {
  parseRef(ref);
  const l = readLock(lockFile);
  if (l.packs[ref] && l.packs[ref] !== digest) throw new PackError(`${lockFile} pins ${ref} to ${l.packs[ref]}, not ${digest}: refused (a pin is changed only by editing the lock file)`, 'PIN_MISMATCH');
  if (l.packs[ref] === digest) return false;
  l.packs = Object.fromEntries(Object.entries({ ...l.packs, [ref]: digest }).sort(([a], [b]) => (a < b ? -1 : 1)));
  mkdirSync(dirname(resolve(lockFile)), { recursive: true });
  writeFileSync(lockFile, JSON.stringify(l, null, 1) + '\n');
  return true;
}

export const packsDir = (dataDir) => join(resolve(dataDir), 'packs');
export function installedDir(dataDir, ref) { const { name, version } = parseRef(ref); return join(packsDir(dataDir), name, version); }

/**
 * Installs a pack from a folder or tarball into <data>/packs/<name>/<version>/. The lock must pin its name@version to its digest; with
 * pinIt and no pin yet, the pin is written first (an explicit trust decision, printed by the CLI). Refused: no pin, a different pin, a bad
 * file, an installed copy with other content. Returns { ref, digest, dir, installed: bool, pinned: bool }.
 */
export function installPack({ source, dataDir, lockFile, pinIt = false }) {
  if (!dataDir) throw new PackError('install needs a data folder', 'NO_DATA');
  if (!lockFile) throw new PackError('install needs a lock file (packs.lock.json of the profile)', 'NO_LOCK');
  const p = readPack(source);
  const lock = readLock(lockFile);
  let pinned = false;
  const want = lock.packs[p.ref];
  if (!want) {
    if (!pinIt) throw new PackError(`${p.ref} is not pinned in ${lockFile}; its digest is ${p.digest}. Check it against the publisher's, then re-run with --pin (or add the pin by hand)`, 'NOT_PINNED');
    pinned = pin(lockFile, p.ref, p.digest);
  } else if (want !== p.digest) throw new PackError(`${p.ref}: digest ${p.digest} does not match the pin ${want} in ${lockFile}: refused`, 'PIN_MISMATCH');
  const dir = installedDir(dataDir, p.ref);
  if (existsSync(dir)) {
    const cur = verifyInstalled({ dataDir, lockFile, ref: p.ref });
    if (cur.ok) return { ref: p.ref, digest: p.digest, dir, installed: false, pinned };
    throw new PackError(`${dir} exists but does not verify (${cur.reason}); packs are immutable per name@version: move it away by hand, then install again`, 'INSTALLED_DIFFERS');
  }
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(tmp, { recursive: true });
  for (const [rel, b] of [[PACK_FILE, p.packJson], ...p.files]) {
    const out = join(tmp, ...rel.split('/'));
    if (!out.startsWith(tmp + sep)) throw new PackError(`unsafe path ${rel}`, 'UNSAFE');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, b);
  }
  renameSync(tmp, dir);
  const v = verifyInstalled({ dataDir, lockFile, ref: p.ref });
  if (!v.ok) throw new PackError(`installed copy does not verify: ${v.reason}`, 'VERIFY');
  return { ref: p.ref, digest: p.digest, dir, installed: true, pinned };
}

/**
 * The gate. { ok: true, ref, dir, digest, manifest } when the lock pins ref, the installed copy has that digest and every file checks out;
 * else { ok: false, ref, reason, code }. Never throws for a pack problem.
 */
export function verifyInstalled({ dataDir, lockFile, ref }) {
  try {
    parseRef(ref);
    if (!lockFile) return { ok: false, ref, code: 'NO_LOCK', reason: `no lock file configured: ${ref} cannot be verified (pin it in ${LOCK_FILE} beside profile.json)` };
    const want = readLock(lockFile).packs[ref];
    if (!want) return { ok: false, ref, code: 'NOT_PINNED', reason: `${ref} is not pinned in ${lockFile}` };
    if (!dataDir) return { ok: false, ref, code: 'NO_DATA', reason: `no data folder: ${ref} is installed under <data>/packs` };
    const dir = installedDir(dataDir, ref);
    if (!existsSync(join(dir, PACK_FILE))) return { ok: false, ref, code: 'NOT_INSTALLED', reason: `${ref} is not installed (jobcrawl packs install <dir|tar.gz> --data ${dataDir})` };
    const p = readPack(dir);
    if (p.ref !== ref) return { ok: false, ref, code: 'WRONG_PACK', reason: `${dir} holds ${p.ref}, not ${ref}` };
    if (p.digest !== want) return { ok: false, ref, code: 'PIN_MISMATCH', reason: `${ref}: installed digest ${p.digest} does not match the pin ${want}` };
    return { ok: true, ref, dir, digest: p.digest, manifest: p.manifest };
  } catch (e) {
    return { ok: false, ref, code: e?.code ?? 'ERROR', reason: String(e?.message ?? e) };
  }
}

/** Installed packs and pins: [{ ref, pinned, installed, ok, reason?, licence?, attribution?, stages? }]. */
export function listPacks({ dataDir, lockFile }) {
  const lock = readLock(lockFile);
  const refs = new Set(Object.keys(lock.packs));
  const root = dataDir ? packsDir(dataDir) : null;
  if (root && existsSync(root)) {
    for (const n of readdirSync(root, { withFileTypes: true })) if (n.isDirectory()) for (const v of readdirSync(join(root, n.name), { withFileTypes: true })) if (v.isDirectory() && !v.name.includes('.tmp-')) refs.add(`${n.name}@${v.name}`);
  }
  return [...refs].sort().map((ref) => {
    const v = verifyInstalled({ dataDir, lockFile, ref });
    const inst = dataDir ? existsSync(join(installedDir(dataDir, ref), PACK_FILE)) : false;
    return { ref, pinned: lock.packs[ref] ?? null, installed: inst, ok: v.ok, ...(v.ok ? { digest: v.digest, licence: v.manifest.licence, attribution: v.manifest.attribution, stages: Object.keys(v.manifest.stages ?? {}) } : { reason: v.reason }) };
  });
}

/**
 * Builds a pack from a source folder: lists every file but pack.json (sorted) with its sha256 and size into pack.json (other keys kept), and
 * optionally writes a deterministic tarball. Returns { ref, digest, files, tarball? }.
 */
export function buildPack(srcDir, { out = null } = {}) {
  const dir = resolve(srcDir);
  const pf = join(dir, PACK_FILE);
  if (!existsSync(pf)) throw new PackError(`${dir}: no pack.json`, 'NO_MANIFEST');
  const m = JSON.parse(readFileSync(pf, 'utf8'));
  const tree = readTree(dir);
  tree.delete(PACK_FILE);
  m.files = [...tree.keys()].sort().map((p) => ({ path: safeRelPath(p), sha256: sha(tree.get(p)), bytes: tree.get(p).length }));
  validateManifest(m);
  const bytes = Buffer.from(JSON.stringify(m, null, 1) + '\n', 'utf8');
  writeFileSync(pf, bytes);
  let tarball = null;
  if (out) { writeFileSync(out, writeTarGz([{ path: PACK_FILE, data: bytes }, ...[...tree].map(([path, data]) => ({ path, data }))])); tarball = resolve(out); }
  return { ref: `${m.name}@${m.version}`, digest: digestOf(bytes), files: m.files.length, tarball };
}
