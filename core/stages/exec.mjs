// The exec stage adapter (row 2B.1; docs/STAGES.md): a stage implemented by an external program, e.g. the Atlas Python `shape_text`.
//
//   argv only     the program and its arguments are a list of strings, passed to spawn() with shell: false. Nothing is ever interpreted by a
//                 shell: `$(...)`, `;`, `|`, backticks and quotes reach the program literally. A string command or a `shell` option is
//                 refused. (On Windows, Node refuses .bat/.cmd files without a shell: point argv[0] at the interpreter, e.g. python.exe.)
//   protocol      one process per batch. stdin: one JSON line per posting {"id", "input", "upstream"}, then EOF. stdout: one JSON line
//                 per posting {"id", "v", "conf"?, "evidence"?} | {"id", "skip"} | {"id", "error"}, any order. Exit 0. stderr is diagnostics.
//   environment   only an allowlist reaches the program: BASE_ENV (PATH, TEMP, locale, ...) plus the names the stage lists in `env`.
//                 Values are never logged; values of the stage's own `env` names are scrubbed from stderr tails before they are logged
//                 or stored.
//   persistent    `persistent: true` keeps ONE long-lived program per stage per run (ExecProcess below) instead of one per batch: JSON lines both
//                 ways, every request carries an id, a crash restarts the program on the next request, every request has its own timeout.
//                 The program must exit when its stdin closes (that is how it dies when the runner's worker does).
//   limits        its own timeout (kills the program by handle: no orphan when the runner then kills the worker), stdout capped at
//                 maxOutputBytes, stderr tail capped at 2 KB.
import { spawn } from 'node:child_process';
import { StageError } from './contract.mjs';

export const BASE_ENV = Object.freeze(['PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TAIL = 2048;

/** Validates an argv list; throws StageError. */
export function checkArgv(argv) {
  if (typeof argv === 'string') throw new StageError('exec: argv must be a list of strings, not a command line (no shell is ever used)');
  if (!Array.isArray(argv) || !argv.length) throw new StageError('exec: argv must be a non-empty list of strings');
  for (const a of argv) if (typeof a !== 'string' || a.includes('\u0000')) throw new StageError('exec: every argv element must be a string without NUL');
  if (!argv[0].trim()) throw new StageError('exec: argv[0] (the program) is empty');
  return [...argv];
}

/** The environment the program gets: the allowlisted names present in `from`, nothing else. */
export function execEnv(names, from = process.env) {
  const env = {};
  for (const n of [...BASE_ENV, ...names]) if (Object.hasOwn(from, n) && from[n] != null) env[n] = String(from[n]);
  return env;
}

/** Replaces the values of the given env names in a text (stderr tail) by [redacted:NAME]. */
export function scrub(text, names, from = process.env) {
  let t = String(text ?? '');
  for (const n of names) { const v = from[n]; if (v && String(v).length >= 4) t = t.split(String(v)).join(`[redacted:${n}]`); }
  return t;
}

/**
 * Builds a stage definition (contract.mjs) from an exec config:
 *   { id, version, argv: [...], inputs, deps, corpus, packs, model, basis, output, timeoutMs, batch, env: [names], cwd, maxOutputBytes }
 */
export function execStage(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new StageError('exec: config object required');
  if ('shell' in cfg) throw new StageError(`exec stage ${cfg.id}: "shell" is not an option (argv is passed to the program literally, never to a shell)`);
  if ('command' in cfg) throw new StageError(`exec stage ${cfg.id}: use argv: [program, ...args], not command`);
  const argv = checkArgv(cfg.argv);
  const envNames = cfg.env ?? [];
  if (!Array.isArray(envNames) || envNames.some((n) => typeof n !== 'string' || !ENV_NAME.test(n))) throw new StageError(`exec stage ${cfg.id}: env must be a list of variable names`);
  const timeoutMs = cfg.timeoutMs ?? 30000;
  const maxOut = cfg.maxOutputBytes ?? 64 * 1024 * 1024;
  const { argv: _a, env: _e, cwd, maxOutputBytes: _m, persistent, startupMs, maxRestarts, ...meta } = cfg;
  if (persistent) {
    let proc = null;
    return {
      ...meta, kind: 'exec', timeoutMs,
      async run(items) {
        proc ??= new ExecProcess({ argv, envNames, cwd, timeoutMs, startupMs, maxLineBytes: maxOut, maxRestarts, id: cfg.id });
        const resp = await proc.request({ items: items.map((it) => ({ id: it.id, input: it.input, upstream: it.upstream ?? {} })) });
        if (resp.error != null) throw new StageError(`exec ${cfg.id}: ${scrub(String(resp.error), envNames).slice(0, TAIL)}`);
        if (!Array.isArray(resp.results)) throw new StageError(`exec ${cfg.id}: the response has no "results" list`);
        const byId = new Map();
        for (const o of resp.results) if (o && typeof o.id === 'string') byId.set(o.id, o);
        return mapOutputs(items, byId, cfg.id, envNames);
      },
      close() { proc?.close(); proc = null; },
    };
  }
  return {
    ...meta, kind: 'exec', timeoutMs,
    run(items) { return runExec({ argv, envNames, cwd, timeoutMs, maxOut, id: cfg.id }, items); },
  };
}

function parseLines(out, envNames, id) {
  const byId = new Map();
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { throw new StageError(`exec ${id}: stdout line is not JSON: ${scrub(line.slice(0, 120), envNames)}`); }
    if (o && typeof o.id === 'string') byId.set(o.id, o);
  }
  return byId;
}

/** One result per item from the program's output objects (by id): { v, conf?, evidence? } | { skip } | { error }. */
function mapOutputs(items, byId, id, envNames) {
  return items.map((it) => {
    const o = byId.get(it.id);
    if (!o) return { error: `exec ${id}: no output line for ${it.id}` };
    if (o.error != null) return { error: scrub(String(o.error), envNames).slice(0, TAIL) };
    if (o.skip != null) return { skip: String(o.skip) };
    if (!('v' in o)) return { error: `exec ${id}: output line for ${it.id} has no "v"` };
    return { v: o.v, ...(o.conf != null ? { conf: o.conf } : {}), ...(o.evidence != null ? { evidence: o.evidence } : {}) };
  });
}

// ---- the persistent program ---------------------------------------------------------------------------------------------------------
const LIVE = new Set();
let exitHook = false;
function killAllAtExit() {
  if (exitHook) return;
  exitHook = true;
  process.on('exit', () => { for (const p of LIVE) { try { (p.child ?? p.ending)?.kill('SIGKILL'); } catch { /* gone */ } } });
}

/**
 * One long-lived program speaking JSON lines: request(obj) writes {"req": "<id>", ...obj} and resolves with the response line that carries the
 * same "req" (lines without a matching req, e.g. {"ready":true}, are ignored). Same rules as the per-batch adapter: argv only, env allowlist,
 * secrets scrubbed from stderr tails. Failure handling:
 *   crash / exit    the pending request rejects (StageError, stderr tail); the next request starts a fresh program (counted in `starts`)
 *   timeout         the program is killed by handle, the request rejects with .timeout = true; the first request after a start also gets
 *                   `startupMs` (model loading), later ones only `timeoutMs`
 *   restart storm   more than maxRestarts restarts in this ExecProcess's life: every request rejects, the stage fails fast
 *   bad output      a stdout line that is not JSON, or a line over maxLineBytes, kills the program (the protocol is broken)
 * One request is in flight at a time (requests queue).
 */
export class ExecProcess {
  constructor({ argv, envNames = [], cwd, timeoutMs = 30000, startupMs = 120000, maxLineBytes = 64 * 1024 * 1024, maxRestarts = 20, id = 'exec', env = process.env }) {
    this.argv = checkArgv(argv); this.envNames = envNames; this.cwd = cwd; this.timeoutMs = timeoutMs; this.startupMs = startupMs ?? 120000;
    this.maxLineBytes = maxLineBytes; this.maxRestarts = maxRestarts ?? 20; this.id = id; this.envFrom = env;
    this.child = null; this.starts = 0; this.pending = null; this.seq = 0; this.queue = Promise.resolve(); this.closed = false;
  }
  get restarts() { return Math.max(0, this.starts - 1); }
  request(payload, { timeoutMs } = {}) {
    const run = () => this._request(payload, timeoutMs);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
  _spawn() {
    if (this.closed) throw new StageError(`exec ${this.id}: closed`);
    if (this.starts > this.maxRestarts) throw new StageError(`exec ${this.id}: restarted more than ${this.maxRestarts} times; giving up for this run`);
    const st = { tail: '', buf: '', fresh: true };
    let child;
    try { child = spawn(this.argv[0], this.argv.slice(1), { shell: false, cwd: this.cwd || undefined, env: execEnv(this.envNames, this.envFrom), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { throw new StageError(`exec ${this.id}: cannot start ${this.argv[0]}: ${e.message}`); }
    this.starts++;
    child.st = st;
    this.child = child; LIVE.add(this); killAllAtExit();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => this._data(child, d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { st.tail = (st.tail + d).slice(-TAIL * 2); });
    child.stdin.on('error', () => { /* EPIPE: the exit status says why */ });
    child.on('error', (e) => this._lost(child, `${e.code === 'ENOENT' ? `program not found: ${this.argv[0]}` : e.message}`));
    child.on('close', (code, signal) => this._lost(child, `exited (${code ?? signal})`));
    return child;
  }
  _tail(child) { const t = scrub((child.st?.tail ?? '').slice(-TAIL), this.envNames, this.envFrom).trim(); return t ? `; stderr: ${t}` : ''; }
  _data(child, d) {
    if (child !== this.child) return;
    const st = child.st;
    st.buf += d;
    let nl;
    while ((nl = st.buf.indexOf('\n')) >= 0) {
      const line = st.buf.slice(0, nl); st.buf = st.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { this._drop(child, new StageError(`exec ${this.id}: stdout line is not JSON: ${scrub(line.slice(0, 120), this.envNames, this.envFrom)}`)); return; }
      const p = this.pending;
      if (o && p && p.child === child && o.req === p.rid) { this.pending = null; clearTimeout(p.timer); st.fresh = false; p.resolve(o); }
    }
    if (st.buf.length > this.maxLineBytes) this._drop(child, new StageError(`exec ${this.id}: stdout line over ${this.maxLineBytes} bytes`));
  }
  _lost(child, why) { if (child !== this.child) return; this._drop(child, new StageError(`exec ${this.id}: ${why}${this._tail(child)}`), false); }
  _drop(child, err, kill = true) {
    if (this.child === child) { this.child = null; LIVE.delete(this); }
    if (kill) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    const p = this.pending;
    if (p && p.child === child) { this.pending = null; clearTimeout(p.timer); p.reject(err); }
  }
  async _request(payload, timeoutMs) {
    const child = this.child ?? this._spawn();
    const rid = `r${++this.seq}`;
    const wait = (timeoutMs ?? this.timeoutMs) + (child.st.fresh ? this.startupMs : 0);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.rid !== rid) return;
        const e = new StageError(`exec ${this.id}: killed (timeout after ${wait} ms)${this._tail(child)}`);
        e.timeout = true;
        this._drop(child, e);
      }, wait);
      this.pending = { rid, resolve, reject, timer, child };
      try { child.stdin.write(`${JSON.stringify({ req: rid, ...payload })}\n`); }
      catch (e) { this._drop(child, new StageError(`exec ${this.id}: cannot write to the program: ${e.message}`)); }
    });
  }
  /** Ends the program: stdin closes (it should exit), SIGKILL after 2 s. Safe to call twice. */
  close() {
    this.closed = true;
    const c = this.child;
    this.child = null; LIVE.delete(this);
    const p = this.pending;
    if (p) { this.pending = null; clearTimeout(p.timer); p.reject(new StageError(`exec ${this.id}: closed`)); }
    if (!c) return;
    try { c.stdin.end(); } catch { /* gone */ }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, 2000);
    t.unref?.();
    c.once('close', () => clearTimeout(t));
  }
}

function runExec({ argv, envNames, cwd, timeoutMs, maxOut, id }, items) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(argv[0], argv.slice(1), { shell: false, cwd: cwd || undefined, env: execEnv(envNames), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { reject(new StageError(`exec ${id}: cannot start ${argv[0]}: ${e.message}`)); return; }
    let out = '', outBytes = 0, err = '', done = false, killedFor = null;
    const fin = (fn) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const kill = (why) => { killedFor = why; try { child.kill('SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => kill(`timeout after ${timeoutMs} ms`), timeoutMs);
    // readers first, then the writes: a program that answers before reading everything must not block on a full pipe
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { outBytes += Buffer.byteLength(d); if (outBytes > maxOut) { kill(`stdout over ${maxOut} bytes`); return; } out += d; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { err = (err + d).slice(-TAIL * 2); });
    child.stdin.on('error', () => { /* EPIPE: the program exited early; its exit status says why */ });
    child.on('error', (e) => fin(() => reject(new StageError(`exec ${id}: ${e.code === 'ENOENT' ? `program not found: ${argv[0]}` : e.message}`))));
    child.on('close', (code, signal) => fin(() => {
      const tail = scrub(err.slice(-TAIL), envNames).trim();
      if (killedFor) { const e = new StageError(`exec ${id}: killed (${killedFor})${tail ? `; stderr: ${tail}` : ''}`); e.timeout = /^timeout/.test(killedFor); reject(e); return; }
      if (code !== 0) { reject(new StageError(`exec ${id}: exit ${code ?? signal}${tail ? `; stderr: ${tail}` : ''}`)); return; }
      let byId;
      try { byId = parseLines(out, envNames, id); } catch (e) { reject(e); return; }
      resolve(mapOutputs(items, byId, id, envNames));
    }));
    const payload = items.map((it) => JSON.stringify({ id: it.id, input: it.input, upstream: it.upstream ?? {} })).join('\n') + '\n';
    child.stdin.end(payload);
  });
}
