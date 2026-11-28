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
  const { argv: _a, env: _e, cwd, maxOutputBytes: _m, ...meta } = cfg;
  return {
    ...meta, kind: 'exec', timeoutMs,
    run(items) { return runExec({ argv, envNames, cwd, timeoutMs, maxOut, id: cfg.id }, items); },
  };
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
      const byId = new Map();
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { reject(new StageError(`exec ${id}: stdout line is not JSON: ${scrub(line.slice(0, 120), envNames)}`)); return; }
        if (o && typeof o.id === 'string') byId.set(o.id, o);
      }
      resolve(items.map((it) => {
        const o = byId.get(it.id);
        if (!o) return { error: `exec ${id}: no output line for ${it.id}` };
        if (o.error != null) return { error: scrub(String(o.error), envNames).slice(0, TAIL) };
        if (o.skip != null) return { skip: String(o.skip) };
        if (!('v' in o)) return { error: `exec ${id}: output line for ${it.id} has no "v"` };
        return { v: o.v, ...(o.conf != null ? { conf: o.conf } : {}), ...(o.evidence != null ? { evidence: o.evidence } : {}) };
      }));
    }));
    const payload = items.map((it) => JSON.stringify({ id: it.id, input: it.input, upstream: it.upstream ?? {} })).join('\n') + '\n';
    child.stdin.end(payload);
  });
}
