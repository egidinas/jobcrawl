// Content fingerprint of a SQLite store: per table the row count and a sha256 over all rows (every column, ordered by all columns).
// Shared by make-fixture.mjs (old code) and store-compat.test.mjs (current code), so it uses only plain SQL and node built-ins.
import { createHash } from 'node:crypto';

export function dumpTables(db, { skip = [] } = {}) {
  const out = {};
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  for (const t of names) {
    if (skip.includes(t)) continue;
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => `"${c.name}"`);
    const rows = db.prepare(`SELECT ${cols.join(', ')} FROM "${t}" ORDER BY ${cols.join(', ')}`).all()
      .map((r) => JSON.stringify(Object.values(r).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : typeof v === 'bigint' ? Number(v) : v))));
    out[t] = { n: rows.length, sha256: createHash('sha256').update(rows.join('\n')).digest('hex') };
  }
  return out;
}
