// Alert actions for unattended runs (ROADMAP R6, docs/HEADLESS.md "Alerts"). A wrapper around the run's logger: it passes every log call
// through unchanged, watches for three conditions and fires the configured actions, each at most once per run and condition:
//   run-failed       a fatal error, a store error, or a cycle where at least `failed_share` of the boards that ran failed (at least `min_boards` ran)
//   breaker-open     a circuit breaker opened (run --due: a host or a provider stopped being asked)
//   guard-refusals   at least `refusals` board reads were refused by the egress guard in this run (non-public address, loopback name, ...):
//                    a spike usually means a resolver or a configuration problem, not many hostile boards
// Actions (any combination):
//   webhook   POST application/json to an http(s) URL (the operator's own endpoint: local addresses are allowed, redirects are not followed)
//   exec      run a program with an argv list, never a shell; the alert JSON is on its stdin and in JOBCRAWL_ALERT_JSON, the kind in JOBCRAWL_ALERT_EVENT
//   flag_file write the alert JSON to a file (atomic replace); the next run that ends without any alert removes it
// A failing action is logged (`alert-delivery-failed`) and never changes the run's exit code. Call `flush()` before the process exits.
import { writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { baseFetch } from '../fetch/guard.mjs';

export const ALERT_EVENTS = Object.freeze(['run-failed', 'breaker-open', 'guard-refusals']);
export const ALERT_SCHEMA = 'jobcrawl-alert/v1';
const GUARD_REFUSAL = /resolves to a non-public address|is a loopback name|URLs with credentials are refused|only http and https are allowed|more than \d+ redirects|does not resolve/;

export class AlertConfigError extends Error {}

/** Validates an `alerts` object (profile.json "alerts" or the --alerts file) and returns it with the defaults filled in. Throws AlertConfigError. */
export function parseAlerts(raw) {
  if (raw == null) return null;
  const bad = (m) => { throw new AlertConfigError(`alerts: ${m}`); };
  if (typeof raw !== 'object' || Array.isArray(raw)) bad('must be an object');
  const known = new Set(['on', 'failed_share', 'min_boards', 'refusals', 'webhook', 'exec', 'flag_file', 'timeout_ms']);
  for (const k of Object.keys(raw)) if (!known.has(k)) bad(`unknown key "${k}"`);
  const on = raw.on ?? [...ALERT_EVENTS];
  if (!Array.isArray(on) || on.some((e) => !ALERT_EVENTS.includes(e))) bad(`"on" must be a list of ${ALERT_EVENTS.join(', ')}`);
  const num = (k, d, min) => { const v = raw[k] ?? d; if (typeof v !== 'number' || !(v >= min)) bad(`"${k}" must be a number >= ${min}`); return v; };
  const out = { on, failedShare: num('failed_share', 0.5, 0), minBoards: num('min_boards', 3, 1), refusals: num('refusals', 5, 1), timeoutMs: num('timeout_ms', 10000, 100),
    webhook: null, exec: null, flagFile: null };
  if (out.failedShare > 1) bad('"failed_share" must be between 0 and 1');
  if (raw.webhook != null) {
    const w = raw.webhook;
    if (typeof w !== 'object' || Array.isArray(w) || typeof w.url !== 'string') bad('webhook needs { "url": "http(s)://..." }');
    let u; try { u = new URL(w.url); } catch { bad('webhook.url is not a URL'); }
    if (!/^https?:$/.test(u.protocol)) bad('webhook.url must be http or https');
    if (w.headers != null && (typeof w.headers !== 'object' || Object.values(w.headers).some((v) => typeof v !== 'string'))) bad('webhook.headers must map names to strings');
    out.webhook = { url: u.href, headers: w.headers ?? {} };
  }
  if (raw.exec != null) {
    const x = raw.exec;
    if (typeof x !== 'object' || Array.isArray(x) || !Array.isArray(x.argv) || !x.argv.length || x.argv.some((a) => typeof a !== 'string') || !x.argv[0]) bad('exec needs { "argv": ["program", "arg", ...] } (a list, never a shell string)');
    out.exec = { argv: x.argv };
  }
  if (raw.flag_file != null) { if (typeof raw.flag_file !== 'string' || !raw.flag_file) bad('"flag_file" must be a path'); out.flagFile = raw.flag_file; }
  if (!out.webhook && !out.exec && !out.flagFile) bad('configure at least one of webhook, exec, flag_file');
  return out;
}

/**
 * Wraps `log` (a logger from core/headless/log.mjs). Returns { log, flush, fired }. `context` goes into every alert (data folder, profile name, ...).
 * Seams for tests: fetchImpl, spawnImpl, now.
 */
export function createAlerter(cfg, log, { context = {}, fetchImpl = null, spawnImpl = spawn, now = () => new Date() } = {}) {
  const fired = [];                    // { event, key } already fired in this run
  const pending = [];                  // delivery promises
  const refused = [];                  // boards refused by the guard
  let ended = false, flagWritten = false;

  const payload = (event, details) => ({ schema: ALERT_SCHEMA, event, at: now().toISOString(), host: hostname(), ...context, ...details });

  async function deliver(alert) {
    const body = JSON.stringify(alert);
    const fail = (sink, e) => log.warn('alert-delivery-failed', { sink, alert: alert.event, error: String(e?.message ?? e).slice(0, 200) });
    const jobs = [];
    if (cfg.webhook) jobs.push((async () => {
      try {
        const f = fetchImpl ?? baseFetch();
        const res = await f(cfg.webhook.url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...cfg.webhook.headers }, body, signal: AbortSignal.timeout(cfg.timeoutMs) });
        await res.body?.cancel().catch(() => {});
        if (res.status >= 300) fail('webhook', `HTTP ${res.status}`);
      } catch (e) { fail('webhook', e); }
    })());
    if (cfg.exec) jobs.push(new Promise((ok) => {
      try {
        const [prog, ...args] = cfg.exec.argv;
        const child = spawnImpl(prog, args, { shell: false, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
          env: { ...process.env, JOBCRAWL_ALERT_EVENT: alert.event, JOBCRAWL_ALERT_JSON: body } });
        const t = setTimeout(() => { fail('exec', `no exit within ${cfg.timeoutMs} ms, stopped`); try { child.kill(); } catch { /* gone */ } ok(); }, cfg.timeoutMs);
        child.once('error', (e) => { clearTimeout(t); fail('exec', e); ok(); });
        child.once('exit', (code) => { clearTimeout(t); if (code) fail('exec', `exit ${code}`); ok(); });
        child.stdin?.on('error', () => {});
        child.stdin?.end(body);
      } catch (e) { fail('exec', e); ok(); }
    }));
    if (cfg.flagFile) { try { mkdirSync(dirname(cfg.flagFile), { recursive: true }); const tmp = `${cfg.flagFile}.tmp-${process.pid}`; writeFileSync(tmp, body + '\n'); renameSync(tmp, cfg.flagFile); flagWritten = true; } catch (e) { fail('flag_file', e); } }
    await Promise.all(jobs);
  }

  function fire(event, key, details) {
    if (!cfg.on.includes(event) || fired.some((f) => f.event === event && f.key === key)) return;
    fired.push({ event, key });
    const alert = payload(event, details);
    log.warn('alert', { alert: event, ...details });
    pending.push(deliver(alert));
  }

  const wrapped = {
    format: log.format, file: log.file,
    info: (e, f = {}) => { log.info(e, f); observe('info', e, f); },
    warn: (e, f = {}) => { log.warn(e, f); observe('warn', e, f); },
    error: (e, f = {}) => { log.error(e, f); observe('error', e, f); },
  };

  function observe(level, event, f) {
    if (event === 'alert' || event === 'alert-delivery-failed') return;
    if (event === 'breaker-open') fire('breaker-open', f.key ?? '', { key: f.key, until: f.until, failures: f.failures });
    else if (event === 'fatal') fire('run-failed', 'fatal', { reason: 'fatal', error: String(f.error ?? '').split('\n')[0].slice(0, 300) });
    else if (event === 'exit' && f.code === 4) fire('run-failed', 'store', { reason: 'exit-4', error: 'state store error' });
    else if (event === 'store-error') fire('run-failed', 'store', { reason: 'store-error', board: f.board ?? null, error: String(f.error ?? '').slice(0, 300) });
    else if ((event === 'board' || event === 'board-timeout') && f.ok === false && GUARD_REFUSAL.test(String(f.error ?? ''))) {
      refused.push(f.board);
      if (refused.length >= cfg.refusals) fire('guard-refusals', '', { count: refused.length, threshold: cfg.refusals, boards: refused.slice(0, 20), sample: String(f.error).slice(0, 160) });
    } else if (event === 'cycle-end' || event === 'due-end') {
      ended = true;
      const ran = event === 'cycle-end' ? (f.done ?? 0) : (f.ran ?? 0);
      const failed = (event === 'cycle-end' ? f.failed : (f.failed ?? 0) + (f.timed_out ?? 0)) ?? 0;
      if (ran >= cfg.minBoards && failed / ran >= cfg.failedShare) {
        fire('run-failed', 'share', { reason: 'boards-failed', ran, failed, share: Math.round((failed / ran) * 100) / 100, boards: (f.failed_boards ?? []).slice(0, 20) });
      }
    }
  }

  async function flush() {
    await Promise.allSettled(pending);
    // a run that ended (a cycle or a due pass finished) without any alert takes the flag down: the flag means "the last run needed a look"
    if (ended && !fired.length && cfg.flagFile && !flagWritten) { try { unlinkSync(cfg.flagFile); log.info('alert-flag-cleared', {}); } catch { /* none */ } }
  }
  return { log: wrapped, flush, fired };
}
