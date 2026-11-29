// Vector storage of the SQLite store (row 2B.2; docs/EMBED.md). Created on first use by the stage runner (no store schema change).
//
//   vectors (id, stage, cache_key, model, dim, dtype, blob, t)
//     primary key (stage, id, key): the KNN scan is a keyset range over one stage in id order; the id index serves purge and the older-key delete.
//     one current row per (posting id, stage): the runner writes it in the same transaction as the stage_outputs row and removes the rows of
//     older cache keys, so a model change replaces every vector and an unchanged posting keeps its own. `model` is "<name>@<revision>".
//     dtype f32 | f16 | int8; the blob holds the FULL vector (Matryoshka truncation happens when it is read, see decodeVector).
//     int8 blob = 4 bytes float32 scale (little endian) + dim signed bytes; value = byte * scale.
//
// Purge: the hook below deletes the vectors of purged ids inside the purge transaction (docs/PURGE.md). Retention: vectors are NOT text, so
// they are deliberately not registered with closedTextHooks: `compact --closed-days` keeps them (a closed posting can still be a neighbour).
import { purgeHooks } from '../state/retention.mjs';

export const VECTOR_DDL = `
CREATE TABLE IF NOT EXISTS vectors (id TEXT NOT NULL, stage TEXT NOT NULL, cache_key TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
  dtype TEXT NOT NULL, blob BLOB NOT NULL, t TEXT NOT NULL, PRIMARY KEY (stage, id, cache_key)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS vectors_id ON vectors (id);
-- narrow covering index: the staleness check of the optional sqlite-vec index (count and newest t per stage/model/dim) must not read the blobs
CREATE INDEX IF NOT EXISTS vectors_sm ON vectors (stage, model, dim, t);
`;
export const DTYPES = Object.freeze(['f32', 'f16', 'int8']);
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const ph = (n) => Array.from({ length: n }, () => '?').join(',');

export function ensureVectorTables(db) { db.exec(VECTOR_DDL); }

// ---- float16 ------------------------------------------------------------------------------------------------------------------------
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** float32 -> IEEE half bits (round to nearest even; overflow -> infinity, tiny -> subnormal/zero). */
export function toHalf(x) {
  f32[0] = x;
  const b = u32[0], sign = (b >>> 16) & 0x8000, e = (b >>> 23) & 0xff, m = b & 0x7fffff;
  if (e === 0xff) return sign | 0x7c00 | (m ? 0x200 : 0);               // inf / nan
  let he = e - 127 + 15;
  if (he >= 0x1f) return sign | 0x7c00;
  if (he <= 0) {
    if (he < -10) return sign;
    const mm = (m | 0x800000) >> (1 - he);
    const rounded = (mm + 0xfff + ((mm >> 13) & 1)) >> 13;
    return sign | rounded;
  }
  let hm = m >> 13;
  const rest = m & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && (hm & 1))) { hm++; if (hm === 0x400) { hm = 0; he++; if (he >= 0x1f) return sign | 0x7c00; } }
  return sign | (he << 10) | hm;
}
export function fromHalf(h) {
  const sign = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return sign * m * 2 ** -24;
  if (e === 0x1f) return m ? NaN : sign * Infinity;
  return sign * (1 + m / 1024) * 2 ** (e - 15);
}

let HALF = null;   // 65536-entry half -> float32 table (256 KB), built on first decode: the scan decodes millions of values
const halfTable = () => { if (!HALF) { HALF = new Float32Array(65536); for (let i = 0; i < 65536; i++) HALF[i] = fromHalf(i); } return HALF; };

// ---- codec --------------------------------------------------------------------------------------------------------------------------
/** L2-normalises in place (a zero vector is left as it is) and returns the vector. */
export function normalise(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  if (s > 0) { const k = 1 / Math.sqrt(s); for (let i = 0; i < v.length; i++) v[i] *= k; }
  return v;
}

/** Float32Array (or number[]) -> Buffer in the given dtype. */
export function encodeVector(vec, dtype = 'f16') {
  const n = vec.length;
  if (dtype === 'f32') { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) b.writeFloatLE(vec[i], i * 4); return b; }
  if (dtype === 'f16') { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeUInt16LE(toHalf(vec[i]), i * 2); return b; }
  if (dtype === 'int8') {
    let max = 0;
    for (let i = 0; i < n; i++) { const a = Math.abs(vec[i]); if (a > max) max = a; }
    const scale = max > 0 ? max / 127 : 1;
    const b = Buffer.alloc(4 + n);
    b.writeFloatLE(scale, 0);
    for (let i = 0; i < n; i++) b.writeInt8(Math.max(-127, Math.min(127, Math.round(vec[i] / scale))), 4 + i);
    return b;
  }
  throw new Error(`unknown vector dtype "${dtype}" (f32, f16 or int8)`);
}

/** Byte length of a stored vector of dim values. */
export const blobBytes = (dtype, dim) => (dtype === 'f32' ? dim * 4 : dtype === 'f16' ? dim * 2 : 4 + dim);

/**
 * Buffer -> Float32Array. dims (optional, < dim): Matryoshka truncation, the first `dims` values, re-normalised to unit length (cosine on the
 * truncated vector). into: an optional Float32Array of at least the output length to write into (no allocation per row).
 */
export function decodeVector(raw, dtype, dim, { dims = null, into = null } = {}) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);   // node:sqlite hands blobs out as Uint8Array
  if (buf.length !== blobBytes(dtype, dim)) throw new Error(`vector blob has ${buf.length} bytes, expected ${blobBytes(dtype, dim)} for ${dtype}[${dim}]`);
  const n = dims && dims < dim ? dims : dim;
  const out = into ? into.subarray(0, n) : new Float32Array(n);
  if (dtype === 'f32') for (let i = 0; i < n; i++) out[i] = buf.readFloatLE(i * 4);
  else if (dtype === 'f16') { const H = halfTable(); for (let i = 0, o = 0; i < n; i++, o += 2) out[i] = H[buf[o] | (buf[o + 1] << 8)]; }
  else if (dtype === 'int8') { const s = buf.readFloatLE(0); for (let i = 0; i < n; i++) out[i] = buf.readInt8(4 + i) * s; }
  else throw new Error(`unknown vector dtype "${dtype}"`);
  if (n < dim) normalise(out);
  return out;
}

export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/** Cosine of two vectors of equal length (0 when one is zero). */
export function cosine(a, b) {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x > 0 && y > 0 ? d / Math.sqrt(x * y) : 0;
}

// ---- storage ------------------------------------------------------------------------------------------------------------------------
/** rows: [id, stage, cache_key, model, dim, dtype, Buffer, t]. Replaces the row of the same key; the caller removes older keys. */
export function writeVectorRows(db, rows) {
  if (!rows.length) return;
  const ins = db.prepare('INSERT OR REPLACE INTO vectors (id, stage, cache_key, model, dim, dtype, blob, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) ins.run(...r);
}
export function dropOtherKeys(db, id, stage, keepKey) { db.prepare('DELETE FROM vectors WHERE id = ? AND stage = ? AND cache_key <> ?').run(id, stage, keepKey); }

/** The purge hook: removes the vectors of the purged ids (idempotent; a store without the table is left alone). */
export function purgeVectors({ db, ids }) {
  if (!ids?.length || !hasTable(db, 'vectors')) return 0;
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) { const g = ids.slice(i, i + 500); n += Number(db.prepare(`DELETE FROM vectors WHERE id IN (${ph(g.length)})`).run(...g).changes); }
  return n;
}
if (!purgeHooks.includes(purgeVectors)) purgeHooks.push(purgeVectors);

/** Counts per stage, model, dtype and dim. */
export function vectorCounts(store) {
  return store.readTransaction((db) => (hasTable(db, 'vectors')
    ? db.prepare('SELECT stage, model, dtype, dim, COUNT(*) AS n FROM vectors GROUP BY stage, model, dtype, dim ORDER BY stage, model').all().map((r) => ({ ...r, n: Number(r.n), dim: Number(r.dim) }))
    : []));
}
