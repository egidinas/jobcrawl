// The LLM ledger (row 2B.3; docs/LLM_HOOKS.md): budgets, recorded verdicts and the audit trail of every model call.
//
//   llm_budget    (day UTC, scope) -> calls, tokens. Scopes: "global" and "board:<board>". A call is RESERVED (calls + 1, tokens + estimate)
//                 in one committed BEGIN IMMEDIATE transaction before the request goes out, so a worker killed mid-call has still paid;
//                 settle() moves the token count to the real usage afterwards. Failed calls count as calls.
//   llm_verdicts  req_hash -> hook, hook version, model, posting id, board, time, the model's response (JSON), the verdict the deterministic
//                 checks reached, usage. Replays read this table (or a JSONL export of it) and never call the model. The response can quote
//                 posting text (evidence spans), so: purge deletes a posting's verdicts (purgeHooks), and `compact --closed-days` drops the
//                 verdicts of postings open nowhere (closedTextHooks). Prompts are never stored.
//   llm_audit     one row per hook invocation: time, hook, model, req_hash, scope, outcome (ok | recorded | budget | endpoint-down | refused |
//                 bad-response | replay-miss | off), reason, tokens, ms. No posting text.
//
// The tables live in the SQLite store file and are created on first use, like the stage tables: store user_version stays 2.
// The stage worker and the CLI open their own connection to the same file (WAL, busy_timeout); the MCP server, which holds the store
// read-only, uses MemoryLedger (budgets and verdicts for that session only).
import { readFileSync, writeFileSync } from 'node:fs';
import { purgeHooks, closedTextHooks } from '../state/retention.mjs';

export const LLM_DDL = `
CREATE TABLE IF NOT EXISTS llm_budget (day TEXT NOT NULL, scope TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, scope)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS llm_verdicts (req_hash TEXT PRIMARY KEY, hook TEXT NOT NULL, hook_version TEXT NOT NULL, model TEXT NOT NULL, posting_id TEXT, board TEXT,
  t TEXT NOT NULL, response TEXT NOT NULL, verdict TEXT, usage TEXT) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS llm_verdicts_posting ON llm_verdicts (posting_id) WHERE posting_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS llm_audit (n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, hook TEXT NOT NULL, model TEXT, req_hash TEXT, scope TEXT,
  outcome TEXT NOT NULL, reason TEXT, tokens INTEGER, ms INTEGER);
`;

export const DEFAULT_BUDGET = Object.freeze({ global: { callsPerDay: 500, tokensPerDay: 1_000_000 }, perBoard: { callsPerDay: 50, tokensPerDay: 100_000 } });

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const posInt = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);

/** Budget config with defaults: { global: { callsPerDay, tokensPerDay }, perBoard: { ... } }. */
export function budgetOf(b = {}) {
  const one = (x = {}, d) => ({ callsPerDay: posInt(x.callsPerDay, d.callsPerDay), tokensPerDay: posInt(x.tokensPerDay, d.tokensPerDay) });
  return { global: one(b?.global, DEFAULT_BUDGET.global), perBoard: one(b?.perBoard, DEFAULT_BUDGET.perBoard) };
}
/** The scopes one call is charged to. */
export function scopesFor(budget, board = null) {
  const b = budgetOf(budget);
  return [{ scope: 'global', ...b.global }, ...(board ? [{ scope: `board:${String(board).slice(0, 200)}`, ...b.perBoard }] : [])];
}

function verdictRow(r) {
  return r ? { req_hash: r.req_hash, hook: r.hook, hook_version: r.hook_version, model: r.model, posting_id: r.posting_id ?? null, board: r.board ?? null, t: r.t,
    response: typeof r.response === 'string' ? JSON.parse(r.response) : r.response, verdict: r.verdict == null ? null : (typeof r.verdict === 'string' ? JSON.parse(r.verdict) : r.verdict),
    usage: r.usage == null ? null : (typeof r.usage === 'string' ? JSON.parse(r.usage) : r.usage) } : null;
}

/** A ledger over a node:sqlite DatabaseSync (the store file). Owns the connection only when opened with openLedger. */
export class SqliteLedger {
  constructor(db, { now = Date.now, own = false } = {}) {
    this.db = db; this.now = now; this.own = own; this.kind = 'sqlite';
    this._tx(() => db.exec(LLM_DDL));
  }
  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* none */ } throw e; }
  }
  /** Reserve one call and `estTokens` on every scope, or refuse naming the first scope that is spent. */
  reserve(scopes, estTokens) {
    const day = dayOf(this.now());
    return this._tx(() => {
      const get = this.db.prepare('SELECT calls, tokens FROM llm_budget WHERE day = ? AND scope = ?');
      for (const s of scopes) {
        const r = get.get(day, s.scope) ?? { calls: 0, tokens: 0 };
        if (r.calls + 1 > s.callsPerDay) return { ok: false, reason: `budget: ${s.scope} calls ${r.calls}/${s.callsPerDay} today (${day})` };
        if (r.tokens + estTokens > s.tokensPerDay) return { ok: false, reason: `budget: ${s.scope} tokens ${r.tokens}+${estTokens} over ${s.tokensPerDay} today (${day})` };
      }
      const up = this.db.prepare('INSERT INTO llm_budget (day, scope, calls, tokens) VALUES (?, ?, 1, ?) ON CONFLICT (day, scope) DO UPDATE SET calls = calls + 1, tokens = tokens + excluded.tokens');
      for (const s of scopes) up.run(day, s.scope, estTokens);
      return { ok: true, day, scopes: scopes.map((s) => s.scope), est: estTokens };
    });
  }
  /** Move a reservation's token count to the real usage (failed calls: 0 tokens, the call stays counted). */
  settle(res, tokens) {
    if (!res?.ok) return;
    const d = Math.trunc((Number.isFinite(tokens) ? tokens : 0) - res.est);
    if (!d) return;
    this._tx(() => { const up = this.db.prepare('UPDATE llm_budget SET tokens = MAX(0, tokens + ?) WHERE day = ? AND scope = ?'); for (const s of res.scopes) up.run(d, res.day, s); });
  }
  getVerdict(hash) { return verdictRow(this.db.prepare('SELECT * FROM llm_verdicts WHERE req_hash = ?').get(hash)); }
  putVerdict(v) {
    this._tx(() => this.db.prepare(`INSERT INTO llm_verdicts (req_hash, hook, hook_version, model, posting_id, board, t, response, verdict, usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (req_hash) DO UPDATE SET response = excluded.response, verdict = excluded.verdict, usage = excluded.usage, t = excluded.t, posting_id = excluded.posting_id, board = excluded.board`)
      .run(v.req_hash, v.hook, String(v.hook_version), v.model, v.posting_id ?? null, v.board ?? null, v.t ?? new Date(this.now()).toISOString(),
        JSON.stringify(v.response ?? null), v.verdict == null ? null : JSON.stringify(v.verdict), v.usage == null ? null : JSON.stringify(v.usage)));
  }
  setVerdict(hash, verdict) { this._tx(() => this.db.prepare('UPDATE llm_verdicts SET verdict = ? WHERE req_hash = ?').run(JSON.stringify(verdict ?? null), hash)); }
  audit(a) {
    this._tx(() => this.db.prepare('INSERT INTO llm_audit (t, hook, model, req_hash, scope, outcome, reason, tokens, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(new Date(this.now()).toISOString(), a.hook, a.model ?? null, a.req_hash ?? null, a.scope ?? null, a.outcome, a.reason == null ? null : String(a.reason).slice(0, 500), a.tokens ?? null, a.ms ?? null));
  }
  /** The board of a posting (for per-board budgets), from the store's postings table when this ledger sits in a store file. */
  boardOf(id) {
    try { return this.db.prepare("SELECT board FROM postings WHERE id = ? ORDER BY status = 'open' DESC, board LIMIT 1").get(id)?.board ?? null; } catch { return null; }
  }
  status({ day = dayOf(this.now()) } = {}) {
    return {
      day, budget: this.db.prepare('SELECT scope, calls, tokens FROM llm_budget WHERE day = ? ORDER BY scope').all(day).map((r) => ({ ...r })),
      verdicts: this.db.prepare('SELECT hook, model, COUNT(*) AS n FROM llm_verdicts GROUP BY hook, model ORDER BY hook, model').all().map((r) => ({ ...r })),
      audit: this.db.prepare('SELECT hook, outcome, COUNT(*) AS n FROM llm_audit WHERE t >= ? GROUP BY hook, outcome ORDER BY hook, outcome').all(new Date(this.now() - 864e5).toISOString()).map((r) => ({ ...r })),
    };
  }
  exportVerdicts({ hook = null } = {}) {
    return (hook ? this.db.prepare('SELECT * FROM llm_verdicts WHERE hook = ? ORDER BY req_hash').all(hook) : this.db.prepare('SELECT * FROM llm_verdicts ORDER BY req_hash').all()).map(verdictRow);
  }
  auditRows() { return this.db.prepare('SELECT * FROM llm_audit ORDER BY n').all().map((r) => ({ ...r })); }
  close() { if (this.own) { try { this.db.close(); } catch { /* closed */ } } }
}

/** A ledger in memory (MCP sessions, tests, runs without a store). Same API; nothing persists. */
export class MemoryLedger {
  constructor({ now = Date.now, verdicts = [] } = {}) {
    this.now = now; this.kind = 'memory';
    this.budget = new Map(); this.verdicts = new Map(); this.rows = [];
    for (const v of verdicts) this.verdicts.set(v.req_hash, verdictRow(v));
  }
  reserve(scopes, estTokens) {
    const day = dayOf(this.now());
    for (const s of scopes) {
      const r = this.budget.get(`${day}\t${s.scope}`) ?? { calls: 0, tokens: 0 };
      if (r.calls + 1 > s.callsPerDay) return { ok: false, reason: `budget: ${s.scope} calls ${r.calls}/${s.callsPerDay} today (${day})` };
      if (r.tokens + estTokens > s.tokensPerDay) return { ok: false, reason: `budget: ${s.scope} tokens ${r.tokens}+${estTokens} over ${s.tokensPerDay} today (${day})` };
    }
    for (const s of scopes) { const k = `${day}\t${s.scope}`; const r = this.budget.get(k) ?? { calls: 0, tokens: 0 }; this.budget.set(k, { calls: r.calls + 1, tokens: r.tokens + estTokens }); }
    return { ok: true, day, scopes: scopes.map((s) => s.scope), est: estTokens };
  }
  settle(res, tokens) {
    if (!res?.ok) return;
    const d = Math.trunc((Number.isFinite(tokens) ? tokens : 0) - res.est);
    for (const s of res.scopes) { const k = `${res.day}\t${s}`; const r = this.budget.get(k); if (r) r.tokens = Math.max(0, r.tokens + d); }
  }
  getVerdict(hash) { const v = this.verdicts.get(hash); return v ? structuredClone(v) : null; }
  putVerdict(v) { this.verdicts.set(v.req_hash, verdictRow({ ...v, t: v.t ?? new Date(this.now()).toISOString() })); }
  setVerdict(hash, verdict) { const v = this.verdicts.get(hash); if (v) v.verdict = structuredClone(verdict ?? null); }
  audit(a) { this.rows.push({ t: new Date(this.now()).toISOString(), ...a }); }
  boardOf() { return null; }
  status({ day = dayOf(this.now()) } = {}) {
    return { day, budget: [...this.budget.entries()].filter(([k]) => k.startsWith(`${day}\t`)).map(([k, r]) => ({ scope: k.split('\t')[1], ...r })), verdicts: [...this.verdicts.values()].length, audit: this.rows.length };
  }
  exportVerdicts({ hook = null } = {}) { return [...this.verdicts.values()].filter((v) => !hook || v.hook === hook).sort((a, b) => a.req_hash.localeCompare(b.req_hash)).map((v) => structuredClone(v)); }
  auditRows() { return this.rows.map((r) => ({ ...r })); }
  close() {}
}

/** Opens (and creates the tables of) a ledger in a SQLite file, with its own connection. */
export async function openLedger(file, { now = Date.now, busyMs = 5000 } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=${busyMs}`);
  try { db.exec('PRAGMA journal_mode=WAL'); } catch { /* another process is switching it; WAL is persistent */ }
  return new SqliteLedger(db, { now, own: true });
}

/** Recorded verdicts as JSONL (one row per line), for replay fixtures and transport between stores. */
export const verdictsToJsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
export function readVerdictsJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => {
    let r;
    try { r = JSON.parse(l); } catch (e) { throw new Error(`${file}:${i + 1}: not JSON (${e.message})`); }
    if (!/^lr1_[0-9a-f]{64}$/.test(String(r?.req_hash)) || typeof r.hook !== 'string' || typeof r.model !== 'string') throw new Error(`${file}:${i + 1}: a verdict row needs req_hash (lr1_...), hook and model`);
    return r;
  });
}
export const writeVerdictsJsonl = (file, rows) => writeFileSync(file, verdictsToJsonl(rows));

// ---- purge and retention (the responses can quote posting text) -------------------------------------------------------------------
export function purgeLlmVerdicts({ db, ids }) {
  if (!ids?.length || !hasTable(db, 'llm_verdicts')) return 0;
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) { const g = ids.slice(i, i + 500); n += Number(db.prepare(`DELETE FROM llm_verdicts WHERE posting_id IN (${g.map(() => '?').join(',')})`).run(...g).changes); }
  return n;
}
if (!purgeHooks.includes(purgeLlmVerdicts)) purgeHooks.push(purgeLlmVerdicts);

export const closedLlmText = {
  candidates(db) {
    if (!hasTable(db, 'llm_verdicts')) return [];
    return db.prepare("SELECT DISTINCT v.posting_id AS id FROM llm_verdicts v WHERE v.posting_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM postings p WHERE p.id = v.posting_id AND p.status = 'open')").all().map((r) => r.id);
  },
  drop({ db, ids }) { return purgeLlmVerdicts({ db, ids }); },
};
if (!closedTextHooks.includes(closedLlmText)) closedTextHooks.push(closedLlmText);
