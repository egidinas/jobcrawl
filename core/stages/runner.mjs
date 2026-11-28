// The stage runner (row 2B.1; docs/STAGES.md): runs the configured stages over resolved postings, after the resolver, out of process.
//
//   input       the resolved/v1 stream of a SQLite store (core/resolve/resolver.mjs), from the consumer's cursor (stage_meta
//               "cursor:<consumer>", a resolver seq). Each record names a posting id; the stage input is that posting's CURRENT view
//               (postingView: the resolver group and its representative member, the stored text), not the record body, so a replay and
//               a reconcile see the same input. Only postings whose resolver status is in `statuses` (default open) are staged.
//   reconcile   `all: true` walks every current resolver group instead of the stream (this is how a version or corpus bump is applied, and
//               how a store bootstrapped from imported postings, which has no resolved records for them, gets staged). The cursor stays.
//   isolation   stages run in a worker child process (worker.mjs). A batch that throws is re-sent item by item (each with its own
//               timeout); a stage that throws fails its postings (recorded as error rows, retried
//               by the next reconcile); one that hangs is killed after its timeoutMs (+2 s) and the worker restarted; one that exits the
//               process is the same. The runner never dies of a stage.
//   cache       per (posting, stage) the cache key (contract.mjs cacheKey); an ok row with the same key is a hit and is not re-run. The
//               keys chain: a stage's key holds its upstream stages' keys, so a version or corpus bump re-runs that stage and its dependents.
//   checkpoint  stages run first (no transaction held while they run), then ONE short BEGIN IMMEDIATE transaction per batch writes the
//               outputs and moves the cursor (compare-and-swap) under the runner's lease (fenced). A crash before the commit redoes the
//               batch from the old cursor; outputs already committed are cache hits. Ids purged meanwhile (tombstoned or gone from the
//               resolver) are not written, so a takedown during a batch is never undone.
//   packs       (row 2B.4; docs/PACKS.md) a stage from a pack, or one that declares packs, runs only when each pack is pinned in the
//               consumer's lock and its installed copy verifies (core/packs/pack.mjs). The worker's loader checks before it imports any pack
//               code, the runner checks the declared packs of every loaded stage again. A stage that fails is REFUSED: it and its dependents
//               are left out of the run (logged as stage-refused, listed under `refused` in the result), the other stages run, and the
//               stream cursor does not move, so the refused stages see the same postings once their pack is installed.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { StateError } from '../state/board-store.mjs';
import { hashId } from '../state/retention.mjs';
import { ensureResolverTables, resolvedRecords } from '../resolve/resolver.mjs';
import { validate } from '../schema/validate.mjs';
import { plan, contentHash, cacheKey, provenance, pickInputs, StageError } from './contract.mjs';
import { ensureStageTables, metaGet, metaSet } from './outputs.mjs';
import { writeVectorRows, dropOtherKeys } from './vectors.mjs';
import { verifyInstalled } from '../packs/pack.mjs';

const WORKER = new URL('./worker.mjs', import.meta.url);
const GRACE_MS = 2000;
export class LeaseLost extends StateError {}

// ---- the worker process -------------------------------------------------------------------------------------------------------------
/** One stage worker child process: start() -> metas, run(meta, items, ctx) -> results (never throws for a stage failure), close(). */
export class StageWorker {
  constructor(refs, baseDir, { log = () => {}, execArgv = ['--no-warnings'], packs = null } = {}) {
    this.refs = refs; this.baseDir = baseDir; this.log = log; this.execArgv = execArgv; this.packs = packs;
    this.child = null; this.pending = null; this.metas = null; this.restarts = 0;
  }
  async start() {
    const child = fork(WORKER, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: this.execArgv, serialization: 'json' });
    this.child = child;
    for (const s of [child.stdout, child.stderr]) {
      s.setEncoding('utf8');
      s.on('data', (d) => { for (const l of String(d).split('\n')) if (l.trim()) this.log(`[stage-worker] ${l.slice(0, 500)}`); });
    }
    child.on('message', (m) => { if (m?.type === 'done' && this.pending?.rid === m.rid) { const p = this.pending; this.pending = null; clearTimeout(p.timer); p.resolve(m.results ?? { batchError: m.error ?? 'batch failed' }); } });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.pending && this.pending.child === child) { const p = this.pending; this.pending = null; clearTimeout(p.timer); p.resolve(p.items.map(() => ({ error: `stage worker exited (${code ?? signal}) while running ${p.stage}` }))); }
    });
    this.metas = await new Promise((resolve, reject) => {
      const t = setTimeout(() => { this._kill(child); reject(new StageError('stage worker did not start within 30 s')); }, 30000);
      const onMsg = (m) => {
        if (m?.type === 'ready') { clearTimeout(t); child.off('message', onMsg); resolve(m.stages); }
        else if (m?.type === 'init-error') { clearTimeout(t); child.off('message', onMsg); this._kill(child); reject(new StageError(m.error)); }
      };
      child.on('message', onMsg);
      child.once('exit', (c) => { clearTimeout(t); reject(new StageError(`stage worker exited (${c}) before it was ready`)); });
      child.send({ type: 'init', refs: this.refs, baseDir: this.baseDir, packs: this.packs });
    });
    return this.metas;
  }
  _kill(child = this.child) { if (!child) return; try { child.kill('SIGKILL'); } catch { /* gone */ } if (this.child === child) this.child = null; }
  /** Runs one batch of one stage -> one result per item, or { batchError } when run() threw on the batch. A timeout kills the worker
   *  (the next call starts a fresh one) and fails the batch's items. */
  async run(meta, items, ctx) {
    if (!this.child) { this.restarts++; await this.start(); }
    const child = this.child;
    const rid = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending?.rid !== rid) return;
        this.pending = null;
        this.log(`[stages] stage-timeout: ${provenance(meta)} did not answer within ${meta.timeoutMs} ms (+${GRACE_MS} ms grace) for ${items.length} posting(s); worker killed`);
        this._kill(child);
        resolve(items.map(() => ({ error: `timeout after ${meta.timeoutMs} ms`, timeout: true })));
      }, meta.timeoutMs + GRACE_MS);
      this.pending = { rid, resolve, timer, items, stage: meta.id, child };
      try { child.send({ type: 'run', rid, stage: meta.id, items, ctx }); }
      catch (e) { clearTimeout(timer); this.pending = null; this._kill(child); resolve(items.map(() => ({ error: `stage worker unreachable: ${e.message}` }))); }
    });
  }
  close() {
    const c = this.child;
    this.child = null;
    if (!c) return;
    try { c.disconnect(); } catch { /* already */ }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, 2000);
    t.unref?.();
    c.once('exit', () => clearTimeout(t));
  }
}

// ---- the posting view --------------------------------------------------------------------------------------------------------------
const ph = (n) => Array.from({ length: n }, () => '?').join(',');
const byFirst = (a, b) => (a.first_seen < b.first_seen ? -1 : a.first_seen > b.first_seen ? 1 : a.board < b.board ? -1 : 1);

/**
 * The current views of the given posting ids: Map(id -> { id, url, title, company, location, first_seen, status, boards, excerpt,
 * description, content_hash }). The representative member is the resolver's (open and kept first, then open, then any; earliest first);
 * the text is the stored posting_text row whose content_hash is the representative board's current description hash.
 */
export function postingViews(db, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const g = ids.slice(i, i + 500);
    const groups = new Map(db.prepare(`SELECT id, rec FROM resolver_groups WHERE id IN (${ph(g.length)})`).all(...g).map((r) => [r.id, JSON.parse(r.rec)]));
    const members = new Map();
    for (const r of db.prepare(`SELECT id, rec FROM resolver_members WHERE id IN (${ph(g.length)})`).all(...g)) { if (!members.has(r.id)) members.set(r.id, []); members.get(r.id).push(JSON.parse(r.rec)); }
    const dh = new Map();
    for (const r of db.prepare(`SELECT board, id, rec FROM postings WHERE id IN (${ph(g.length)})`).all(...g)) { try { dh.set(`${r.board}\u0000${r.id}`, JSON.parse(r.rec).dh ?? null); } catch { /* unreadable */ } }
    const texts = new Map();
    for (const r of db.prepare(`SELECT id, content_hash, excerpt, description FROM posting_text WHERE id IN (${ph(g.length)})`).all(...g)) { if (!texts.has(r.id)) texts.set(r.id, []); texts.get(r.id).push(r); }
    for (const id of g) {
      const grp = groups.get(id);
      if (!grp) continue;
      const ms = (members.get(id) ?? []).filter((m) => (grp.members ?? []).includes(m.board));
      const m = ms.filter((x) => x.status === 'open' && x.kept).sort(byFirst)[0] ?? ms.filter((x) => x.status === 'open').sort(byFirst)[0] ?? [...ms].sort(byFirst)[0] ?? null;
      const h = m ? dh.get(`${m.board}\u0000${id}`) ?? null : null;
      const tx = (texts.get(id) ?? []).find((t) => t.content_hash === (h ?? '')) ?? null;
      out.set(id, {
        id, url: m?.url ?? null, title: m?.title ?? null, company: m?.company ?? null, location: m?.location || null,
        first_seen: grp.first_open ?? m?.first_seen ?? null, status: grp.status ?? null,
        boards: ms.filter((x) => x.status === 'open').map((x) => x.board).sort(),
        excerpt: tx?.excerpt ?? m?.ex ?? null, description: tx?.description ?? null, content_hash: h,
      });
    }
  }
  return out;
}

// ---- lease -------------------------------------------------------------------------------------------------------------------------
const leaseBoard = (consumer) => `stages:${consumer}`;
/**
 * Whether a live lease's holder is a dead process on this host: owner "<host>:<pid>:stages" with host = ours, pid not ours, and
 * process.kill(pid, 0) failing with ESRCH (EPERM means the process exists under another user: alive). Holders on other hosts keep their
 * lease until it expires.
 */
export function holderDead(owner, { host = hostname(), probe = (pid) => process.kill(pid, 0) } = {}) {
  const m = /^(.*):(\d+):stages$/.exec(String(owner ?? ''));
  if (!m || m[1] !== host) return false;
  const pid = Number(m[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { probe(pid); return false; } catch (e) { return e?.code === 'ESRCH'; }
}

export function acquireLease(store, consumer, ttlMs, now, log = () => {}) {
  const token = randomUUID(), board = leaseBoard(consumer);
  const ok = store.withTransaction((db) => {
    const cur = db.prepare('SELECT owner, expires FROM leases WHERE board = ?').get(board);
    if (cur && cur.expires > now()) {
      if (!holderDead(cur.owner)) return false;
      log(`[stages] lease-takeover: "${board}" was held by ${cur.owner} (process gone on this host; lease would expire ${new Date(Number(cur.expires)).toISOString()}); taken now`);
    }
    db.prepare('INSERT INTO leases (board, token, owner, expires) VALUES (?, ?, ?, ?) ON CONFLICT (board) DO UPDATE SET token = excluded.token, owner = excluded.owner, expires = excluded.expires')
      .run(board, token, `${hostname()}:${process.pid}:stages`, now() + ttlMs);
    return true;
  });
  if (!ok) return null;
  const fence = (db) => { const l = db.prepare('SELECT token FROM leases WHERE board = ?').get(board); if (!l || l.token !== token) throw new LeaseLost(`stage runner lease "${board}" lost (another runner took it): nothing committed`); };
  return {
    token, fence,
    renew: () => store.withTransaction((db) => { fence(db); db.prepare('UPDATE leases SET expires = ? WHERE board = ? AND token = ?').run(now() + ttlMs, board, token); }),
    release: () => { try { store.withTransaction((db) => db.prepare('DELETE FROM leases WHERE board = ? AND token = ?').run(board, token)); } catch { /* best effort */ } },
  };
}

// ---- the run -----------------------------------------------------------------------------------------------------------------------
/**
 * The stages to leave out of a run: Map(id -> reason) for metas the loader refused (pack not verified), metas whose declared packs do not
 * verify here, and every stage that depends on one of those (transitively).
 */
export function refusedStages(metas, packs) {
  const out = new Map();
  for (const m of metas) if (m.refused) out.set(m.id, m.refused);
  for (const m of metas) {
    if (out.has(m.id)) continue;
    for (const p of m.packs ?? []) {
      const v = verifyInstalled({ dataDir: packs?.dataDir ?? null, lockFile: packs?.lockFile ?? null, ref: p });
      if (!v.ok) { out.set(m.id, v.reason); break; }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const m of metas) {
      const d = !out.has(m.id) && m.deps.find((x) => out.has(x));
      if (d) { out.set(m.id, `depends on refused stage ${d}`); changed = true; }
    }
  }
  return out;
}

/**
 * One stage run. opts:
 *   refs, baseDir            stage refs (load.mjs) and the folder they resolve against
 *   packs (null)             { dataDir, lockFile }: where packs are installed (<data>/packs) and the lock that pins them (docs/PACKS.md)
 *   consumer ('stages')      the cursor name; all (false) reconcile over every current group instead of the stream
 *   only (null)              stage ids: run those (and their upstream) only; the cursor does not move
 *   statuses (['open'])      resolver statuses that are staged
 *   corpusVersion (null)     a new corpus version (stored in stage_meta); null keeps the stored one ('0' at first)
 *   batch (200), leaseMs (10 min), maxPostings (null), now () => Date, log, hooks { beforeCommit(n) } (test seam, inside the n-th commit)
 * Returns { consumer, mode, from, cursor, postings, batches, corpus_version, stages: { id: { version, run, hit, ok, skipped, error, timeout, blocked } }, failures, skipped? }.
 */
export async function runStages(store, opts = {}) {
  const { refs, baseDir = process.cwd(), consumer = 'stages', all = false, only = null, statuses = ['open'], corpusVersion = null, batch = 200,
    leaseMs = 10 * 60e3, maxPostings = null, now = () => new Date(), log = () => {}, hooks = {}, worker: injected = null, packs = null } = opts;
  if (!store || store.kind !== 'sqlite' || typeof store.withTransaction !== 'function') throw new StateError('stages need the SQLite store (resolver tables, transactions): use --store sqlite');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(consumer)) throw new StageError(`consumer name "${consumer}" must be [A-Za-z0-9_.-], up to 64 characters`);
  ensureResolverTables(store);
  ensureStageTables(store);
  const clock = () => now().getTime();
  const t0 = Date.now();
  const resolverRan = store.readTransaction((db) => !!db.prepare("SELECT 1 FROM resolver_meta WHERE k = 'bookmark'").get());
  if (!resolverRan) { log('[stages] skipped: the resolver has not run on this store (jobcrawl resolve)'); return { skipped: 'the resolver has not run on this store' }; }
  if (corpusVersion != null) store.withTransaction((db) => metaSet(db, 'corpus_version', String(corpusVersion)));
  const corpus = String(store.readTransaction((db) => metaGet(db, 'corpus_version', '0')));

  const worker = injected ?? new StageWorker(refs, baseDir, { log, packs });
  let lease = null;
  try {
    const metas = worker.metas ?? await worker.start();
    const refused = refusedStages(metas, packs);
    for (const [id, why] of refused) log(`[stages] stage-refused: ${id}: ${why}; it is not run and the stream cursor is held`);
    const usable = metas.filter((m) => !refused.has(m.id));
    const onlyOk = only?.length ? only.filter((s) => !refused.has(s)) : null;
    const order = onlyOk && !onlyOk.length ? [] : plan(usable, onlyOk);
    const refusedOut = refused.size ? { refused: Object.fromEntries(refused) } : {};
    if (!order.length) {
      log('[stages] result: no stage to run (every configured stage was refused)');
      return { consumer, mode: all ? 'reconcile' : 'stream', from: null, cursor: null, postings: 0, batches: 0, corpus_version: corpus, stages: {}, failures: 0, ...refusedOut };
    }
    const ttl = Math.max(leaseMs, Math.max(...order.map((m) => m.timeoutMs), 0) + GRACE_MS + 60e3);
    lease = acquireLease(store, consumer, ttl, clock, log);
    if (!lease) { log(`[stages] skipped: lease "${leaseBoard(consumer)}" held by another run`); return { skipped: `stage runner lease held by another run (${consumer})` }; }
    const moveCursor = !all && !only?.length && !refused.size;
    const cursorKey = `cursor:${consumer}`;
    const from = store.readTransaction((db) => metaGet(db, cursorKey, 0));
    let cursor = from;                               // the persisted cursor (moves only when every stage runs)
    let readPos = from;                              // the stream read position (always moves)
    const stats = Object.fromEntries(order.map((m) => [m.id, { version: m.version, run: 0, hit: 0, ok: 0, skipped: 0, error: 0, timeout: 0, blocked: 0 }]));
    const head = store.readTransaction((db) => Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM resolved').get().m));
    log(`[stages] start: consumer ${consumer}, ${all ? 'reconcile over every current posting' : `stream from resolved seq ${from} (head ${head})`}, stages ${order.map(provenance).join(' -> ')}, corpus ${corpus}, statuses ${statuses.join(',')}`);
    let postings = 0, batches = 0, failures = 0, lastId = '';
    const want = new Set(statuses);

    for (;;) {
      if (maxPostings != null && postings >= maxPostings) break;
      const lim = maxPostings != null ? Math.min(batch, maxPostings - postings) : batch;
      let ids, nextCursor = cursor;
      if (all) {
        ids = store.readTransaction((db) => db.prepare(`SELECT id FROM resolver_groups WHERE id > ? AND status IN (${ph(statuses.length)}) ORDER BY id LIMIT ?`).all(lastId, ...statuses, lim).map((r) => r.id));
        if (!ids.length) break;
        lastId = ids.at(-1);
      } else {
        const recs = resolvedRecords(store, { after: readPos, limit: lim });
        if (!recs.length) break;
        nextCursor = recs.at(-1).seq;
        readPos = nextCursor;
        ids = [...new Set(recs.map((r) => r.id))];
      }
      const bt = Date.now();
      const views = store.readTransaction((db) => postingViews(db, ids));
      const work = [...views.values()].filter((v) => want.has(v.status));
      const rows = [];                                   // [id, stage, key, status, value, prov, basis, error, t, text_output, input_hash]
      const vrows = [], vdrop = [];                      // vectors (sink 'vectors'): rows to write, [id, stage, key] whose older vectors go
      const keyOf = new Map();                           // `${stage}\u0000${id}` -> key (only for ok results: dependents need it)
      const valOf = new Map();                           // same -> v
      const line = [];
      for (const m of order) {
        const s = stats[m.id];
        const cand = [];
        for (const v of work) {
          if (m.deps.some((d) => !keyOf.has(`${d}\u0000${v.id}`))) { s.blocked++; continue; }
          const upstreamKeys = Object.fromEntries(m.deps.map((d) => [d, keyOf.get(`${d}\u0000${v.id}`)]));
          const content = contentHash(m, v);
          cand.push({ v, content, key: cacheKey(m, { content, upstreamKeys, corpusVersion: corpus }) });
        }
        if (!cand.length) { line.push(`${m.id} 0`); continue; }
        // cache hits: ok rows with the same key
        const hits = new Map();
        store.readTransaction((db) => {
          for (let i = 0; i < cand.length; i += 500) {
            const g = cand.slice(i, i + 500);
            for (const r of db.prepare(`SELECT id, cache_key, value FROM stage_outputs WHERE stage = ? AND status = 'ok' AND id IN (${ph(g.length)})`).all(m.id, ...g.map((c) => c.v.id))) hits.set(`${r.id}\u0000${r.cache_key}`, r.value);
          }
        });
        const miss = [];
        for (const c of cand) {
          const h = hits.get(`${c.v.id}\u0000${c.key}`);
          if (h !== undefined) { s.hit++; keyOf.set(`${m.id}\u0000${c.v.id}`, c.key); valOf.set(`${m.id}\u0000${c.v.id}`, h ? JSON.parse(h).v : null); }
          else miss.push(c);
        }
        for (let i = 0; i < miss.length; i += m.batch) {
          const chunk = miss.slice(i, i + m.batch);
          lease.renew();
          const items = chunk.map((c) => ({ id: c.v.id, input: pickInputs(m, c.v), upstream: Object.fromEntries(m.deps.map((d) => [d, valOf.get(`${d}\u0000${c.v.id}`) ?? null])) }));
          const ctx = { stage: provenance(m), corpusVersion: m.corpus ? corpus : null, storeFile: store.file ?? null };   // storeFile: model stages keep their ledger there (core/ai/ledger.mjs)
          let res = await worker.run(m, items, ctx);
          if (!Array.isArray(res)) {
            // the batch threw: each item alone, each with its own timeout, so one bad posting fails alone
            log(`[stages] ${provenance(m)} batch of ${items.length} failed (${String(res.batchError).slice(0, 200)}); retrying item by item`);
            res = [];
            for (const it of items) {
              if (items.length > 1) lease.renew();
              const r1 = await worker.run(m, [it], ctx);
              res.push(Array.isArray(r1) ? r1[0] : { error: r1.batchError });
            }
          }
          s.run += chunk.length;
          const errs = [];
          chunk.forEach((c, j) => {
            let r = res[j] ?? { error: 'no result' };
            if (r.error == null && r.skip == null) {
              const bad = m.output ? validate(r.v, m.output, '$.v') : [];
              if (bad.length) r = { error: `output invalid: ${bad.slice(0, 3).join('; ')}` };
            }
            const t = now().toISOString();
            if (r.error != null) {
              const st = r.timeout ? 'timeout' : 'error';
              s[st]++; failures++;
              rows.push([c.v.id, m.id, c.key, st, null, provenance(m), m.basis, String(r.error).slice(0, 2048), t, m.textOutput ? 1 : 0, c.content]);
              if (errs.length < 3) errs.push(`${c.v.id}: ${String(r.error).slice(0, 200)}`);
            } else if (r.skip != null) {
              s.skipped++;
              // a transient skip (a model stage that fell back: endpoint down, budget) keeps the stored vector and, for the outbox, the value
              // sent before, as long as the inputs are unchanged (row 2B.3); any other skip means "no value any more"
              const transient = r.transient === true;
              if (m.sink === 'vectors' && !transient) vdrop.push([c.v.id, m.id, '']);   // no text any more: no vector either
              rows.push([c.v.id, m.id, c.key, 'skipped', JSON.stringify({ skip: String(r.skip), ...(transient ? { transient: true } : {}) }), provenance(m), m.basis, null, t, m.textOutput ? 1 : 0, c.content]);
            } else {
              s.ok++;
              if (m.sink === 'vectors') {
                const vm = r.v ?? {};
                if (typeof r.blob !== 'string' || !vm.model || !Number.isInteger(vm.dim) || !vm.dtype) {
                  s.ok--; s.error++; failures++;
                  rows.push([c.v.id, m.id, c.key, 'error', null, provenance(m), m.basis, 'vector result needs a base64 blob and v.{model,dim,dtype}', t, 0, c.content]);
                  return;
                }
                vrows.push([c.v.id, m.id, c.key, String(vm.model), vm.dim, String(vm.dtype), Buffer.from(r.blob, 'base64'), t]);
              }
              const val = { v: r.v ?? null, ...(r.conf != null ? { conf: r.conf } : {}), ...(r.evidence != null ? { evidence: r.evidence } : {}) };
              rows.push([c.v.id, m.id, c.key, 'ok', JSON.stringify(val), provenance(m), m.basis, null, t, m.textOutput ? 1 : 0, c.content]);
              keyOf.set(`${m.id}\u0000${c.v.id}`, c.key); valOf.set(`${m.id}\u0000${c.v.id}`, val.v);
            }
          });
          if (errs.length) log(`[stages] stage-failed: ${provenance(m)} ${s.error + s.timeout} failure(s) so far; e.g. ${errs.join(' | ')}`);
        }
        line.push(`${m.id} run ${miss.length} hit ${cand.length - miss.length}`);
      }
      // the checkpoint: outputs + cursor, one short transaction, fenced by the lease
      const expect = cursor;
      const n = batches;
      store.withTransaction((db) => {
        lease.fence(db);
        if (moveCursor && metaGet(db, cursorKey, 0) !== expect) throw new StateError(`stage cursor "${consumer}" moved (store ${metaGet(db, cursorKey, 0)}, this batch was built on ${expect}): nothing committed`);
        const gone = new Set();
        const live = db.prepare('SELECT 1 FROM resolver_groups WHERE id = ?'), dead = db.prepare('SELECT 1 FROM purged WHERE h = ?');
        for (const id of new Set(rows.map((r) => r[0]))) if (!live.get(id) || dead.get(hashId(id))) gone.add(id);
        const ins = db.prepare(`INSERT INTO stage_outputs (id, stage, cache_key, status, value, provenance, basis, error, t, text_output, input_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id, stage, cache_key) DO UPDATE SET status = excluded.status, value = excluded.value, provenance = excluded.provenance, basis = excluded.basis,
          error = excluded.error, t = excluded.t, text_output = excluded.text_output, input_hash = excluded.input_hash, attempts = stage_outputs.attempts + 1`);
        const drop = db.prepare('DELETE FROM stage_outputs WHERE id = ? AND stage = ? AND cache_key <> ?');
        for (const r of rows) {
          if (gone.has(r[0])) continue;
          ins.run(...r);
          if (r[3] === 'ok') drop.run(r[0], r[1], r[2]);
        }
        writeVectorRows(db, vrows.filter((r) => !gone.has(r[0])));
        for (const r of vrows) if (!gone.has(r[0])) dropOtherKeys(db, r[0], r[1], r[2]);
        for (const [id, stage, key] of vdrop) if (!gone.has(id)) dropOtherKeys(db, id, stage, key);
        if (moveCursor) metaSet(db, cursorKey, nextCursor);
        metaSet(db, `last_run:${consumer}`, { t: now().toISOString(), cursor: moveCursor ? nextCursor : expect, mode: all ? 'reconcile' : 'stream' });
        db.prepare('UPDATE leases SET expires = ? WHERE board = ? AND token = ?').run(clock() + ttl, leaseBoard(consumer), lease.token);
        hooks.beforeCommit?.(n);
        if (gone.size) log(`[stages] ${gone.size} posting(s) purged or gone during the batch: their outputs were not written`);
      });
      if (moveCursor) cursor = nextCursor;
      batches++; postings += work.length;
      const el = (Date.now() - t0) / 1000;
      log(`[stages] batch ${batches}: ${work.length} posting(s) staged of ${ids.length} id(s)${all ? ` (to id ${lastId})` : ` (to seq ${nextCursor} of ${head})`}; ${line.join(', ')}; ${((Date.now() - bt) / 1000).toFixed(1)} s, ${postings} total, ${(postings / Math.max(el, 0.001)).toFixed(0)}/s`);
    }
    const res = { consumer, mode: all ? 'reconcile' : 'stream', from, cursor, postings, batches, corpus_version: corpus, stages: stats, failures, worker_restarts: worker.restarts, ...refusedOut };
    log(`[stages] result: ${postings} posting(s) in ${batches} batch(es), ${Object.entries(stats).map(([k, s]) => `${k}@${s.version} run ${s.run} hit ${s.hit} ok ${s.ok}${s.skipped ? ` skipped ${s.skipped}` : ''}${s.error ? ` error ${s.error}` : ''}${s.timeout ? ` timeout ${s.timeout}` : ''}${s.blocked ? ` blocked ${s.blocked}` : ''}`).join('; ')}${moveCursor ? `; cursor ${from} -> ${cursor}` : ''}; ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return res;
  } finally {
    lease?.release();
    if (!injected) worker.close();
  }
}
