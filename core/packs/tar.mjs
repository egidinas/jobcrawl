// A minimal, strict tar(.gz) reader and a deterministic writer for packs (row 2B.4; docs/PACKS.md). No dependency.
//
// Read: ustar/GNU/pax headers; regular files and directories only. Refused: links (hard or symbolic), devices, FIFOs, GNU long-name
// entries, absolute paths, "..", backslashes, NUL, duplicate paths, a checksum mismatch, more than maxFiles entries or maxBytes of content.
// A pax "path" record overrides the next entry's name (other pax keys are ignored). One shared top-level folder is stripped when every
// entry sits below it (a tarball made with `tar czf x.tar.gz atlas/`).
// Write: ustar, sorted paths, mode 0644, uid/gid 0, mtime 0, no user names: the same files give the same bytes.
import { gunzipSync, gzipSync } from 'node:zlib';

export class TarError extends Error { constructor(m) { super(m); this.name = 'TarError'; } }

const BLOCK = 512;
const str = (b, o, n) => { const s = b.subarray(o, o + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString('utf8'); };
const oct = (b, o, n) => { const s = str(b, o, n).trim(); if (!s) return 0; if (!/^[0-7]+$/.test(s)) throw new TarError(`bad octal field "${s}"`); return parseInt(s, 8); };

/** A pack-relative path: forward slashes, no leading "/", no "." or ".." segment, a conservative character set. Returns it or throws. */
export function safeRelPath(p) {
  const s = String(p ?? '');
  if (!s || s.length > 240) throw new TarError(`bad path "${s.slice(0, 80)}"`);
  if (s.includes('\\') || s.includes('\0') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) throw new TarError(`unsafe path "${s}"`);
  const segs = s.split('/');
  if (segs.some((x) => !x || x === '.' || x === '..')) throw new TarError(`unsafe path "${s}"`);
  if (!/^[A-Za-z0-9._/+-]+$/.test(s)) throw new TarError(`path "${s}" has characters outside [A-Za-z0-9._/+-]`);
  return s;
}

function parsePax(data) {
  const o = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = Number(data.subarray(i, sp).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) throw new TarError('bad pax record');
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) o[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return o;
}

/** Entries [{ path, data }] of a tar or tar.gz buffer (regular files only; directories are dropped). */
export function readTar(buf, { maxFiles = 10000, maxBytes = 512 * 1024 * 1024 } = {}) {
  let b = Buffer.from(buf);
  if (b[0] === 0x1f && b[1] === 0x8b) {
    try { b = gunzipSync(b, { maxOutputLength: maxBytes + 64 * 1024 * 1024 }); } catch (e) { throw new TarError(`gunzip failed: ${e.message}`); }
  }
  const out = [], seen = new Set();
  let off = 0, total = 0, pax = null;
  while (off + BLOCK <= b.length) {
    const h = b.subarray(off, off + BLOCK);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== oct(h, 148, 8)) throw new TarError(`header checksum mismatch at offset ${off}`);
    const type = String.fromCharCode(h[156] || 0x30);
    const size = oct(h, 124, 12);
    const magic = str(h, 257, 6);
    let name = str(h, 0, 100);
    if (magic.startsWith('ustar')) { const pre = str(h, 345, 155); if (pre) name = `${pre}/${name}`; }
    const start = off + BLOCK;
    if (start + size > b.length) throw new TarError(`entry "${name}" is truncated`);
    const data = b.subarray(start, start + size);
    off = start + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') { pax = parsePax(data); continue; }
    if (type === 'g') continue;
    if (pax?.path) name = pax.path;
    pax = null;
    name = name.replace(/^(\.\/)+/, '');
    if (type === '5') { if (name.replace(/\/$/, '')) safeRelPath(name.replace(/\/$/, '')); continue; }
    if (type !== '0' && type !== '7') throw new TarError(`entry "${name}" has type "${type}": only regular files and folders are allowed (no links or devices)`);
    const p = safeRelPath(name);
    if (seen.has(p)) throw new TarError(`duplicate entry "${p}"`);
    seen.add(p);
    total += size;
    if (out.length >= maxFiles) throw new TarError(`more than ${maxFiles} files`);
    if (total > maxBytes) throw new TarError(`more than ${maxBytes} bytes of content`);
    out.push({ path: p, data: Buffer.from(data) });
  }
  // one shared top-level folder: strip it
  const tops = new Set(out.map((e) => e.path.split('/')[0]));
  if (out.length && tops.size === 1 && out.every((e) => e.path.includes('/'))) {
    const t = [...tops][0].length + 1;
    for (const e of out) e.path = e.path.slice(t);
  }
  return out;
}

function header(path, size) {
  const h = Buffer.alloc(BLOCK);
  let name = path, prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = path.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(path.slice(cut + 1)) > 100) throw new TarError(`path too long for ustar: ${path}`);
    prefix = path.slice(0, cut); name = path.slice(cut + 1);
  }
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 'ascii'); h.write('0000000\0', 108, 'ascii'); h.write('0000000\0', 116, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  h.write('00000000000\0', 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write('0', 156, 'ascii');
  h.write('ustar\0', 257, 'ascii'); h.write('00', 263, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}

/** A deterministic tar.gz of [{ path, data }] (sorted by path). */
export function writeTarGz(entries) {
  const parts = [];
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const p = safeRelPath(e.path);
    const d = Buffer.from(e.data);
    parts.push(header(p, d.length), d);
    if (d.length % BLOCK) parts.push(Buffer.alloc(BLOCK - (d.length % BLOCK)));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}
