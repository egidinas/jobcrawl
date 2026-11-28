// The LLM client (row 2B.3; docs/LLM_HOOKS.md; design §3.8 (2)). Provider-agnostic: an OpenAI-compatible chat endpoint (llama.cpp
// llama-server, vLLM, LM Studio, Ollama's /v1 route, hosted APIs of that shape). No vendor SDK, no dependency: the model is always an external
// endpoint, never code in this process.
//
//   config  { url, model, revision?, authEnv?, authHeader?, timeoutMs (60000), maxTokens (800), allowRemote (false), allowPrivate (false),
//             cooldownMs (60000) }
//   url     the server's base URL (".../v1/chat/completions" is appended unless the path already ends in /chat/completions).
//
// Egress policy (checked before EVERY request, the name resolved again each time):
//   * default: loopback only. Every address the host resolves to must be 127.0.0.0/8 or ::1 (or ::ffff:127.x). `localhost` is resolved
//     like any name; a literal IP is checked as is.
//   * a non-loopback endpoint is refused unless `allowRemote: true` (CLI --llm-allow-remote). With it, the fetch guard's rules apply
//     (core/fetch/ssrf.mjs isPrivateAddress): only public addresses, unless the operator also sets `allowPrivate: true` (a LAN server).
//     Link-local / metadata addresses (169.254.0.0/16, fe80::/10) are refused even then.
//   * an auth token is never sent in cleartext to a non-loopback host (http:// plus authEnv to a remote host is refused).
//   * redirects are refused (redirect: 'error'), so neither the prompt nor the token can be bounced to another host.
//   * the request goes through the fetch UNDER the engine guard (guard.mjs baseFetch), because the guard refuses loopback by design; this
//     client's own policy above replaces it. Rebinding: the name is resolved before each request; the connection is not pinned (same open
//     risk as the fetch guard). Prefer an IP literal (the default http://127.0.0.1:8091 is one).
// Auth: the NAME of an environment variable holds the token; it is sent as a header and never logged, stored or put in an error.
// Failure classes (LlmError.outcome): refused (policy), endpoint-down (connection, timeout, HTTP 429/5xx; opens a circuit for cooldownMs so the
// next calls fail fast), http-error (other non-2xx), bad-response (not JSON, no content, schema mismatch), auth-missing.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPrivateAddress, parseIPv4, parseIPv6 } from '../fetch/ssrf.mjs';
import { baseFetch } from '../fetch/guard.mjs';
import { validate } from '../schema/validate.mjs';

export class LlmError extends Error {
  constructor(outcome, message) { super(message); this.name = 'LlmError'; this.outcome = outcome; }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const bare = (h) => String(h).replace(/^\[|\]$/g, '').toLowerCase();

export function isLoopback(ip) {
  const s = bare(ip).replace(/%.*$/, '');
  if (isIP(s) === 4) return parseIPv4(s)?.[0] === 127;
  if (isIP(s) === 6) {
    const b = parseIPv6(s);
    if (!b) return false;
    if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true;                                    // ::1
    if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return b[12] === 127;      // ::ffff:127.x.y.z
  }
  return false;
}
const linkLocal = (ip) => {
  const s = bare(ip).replace(/%.*$/, '');
  if (isIP(s) === 4) { const b = parseIPv4(s); return b[0] === 169 && b[1] === 254; }
  if (isIP(s) === 6) { const b = parseIPv6(s); if (!b) return true; if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return b[12] === 169 && b[13] === 254; }
  return false;
};

/** Checks a config and fills in defaults. Throws LlmError('refused') naming the problem (no network). */
export function llmConfig(c = {}) {
  const bad = (m) => { throw new LlmError('refused', `llm config: ${m}`); };
  if (!c || typeof c !== 'object') bad('an object is required');
  let url;
  try { url = new URL(String(c.url ?? 'http://127.0.0.1:8091')); } catch { bad('"url" must be an http(s) URL'); }
  if (!/^https?:$/.test(url.protocol)) bad('only http(s) endpoints are accepted');
  if (url.username || url.password) bad('credentials in the URL are refused; use authEnv (the NAME of an environment variable)');
  if (!/\/chat\/completions\/?$/.test(url.pathname)) url = new URL(`${url.pathname.replace(/\/+$/, '')}/v1/chat/completions`.replace(/\/v1\/v1\//, '/v1/'), url);
  if (!MODEL_RE.test(String(c.model ?? ''))) bad('"model" is required (the endpoint\'s model id)');
  if (c.authEnv != null && !ENV_NAME.test(String(c.authEnv))) bad('authEnv must be an environment variable NAME, not the secret');
  const authHeader = c.authHeader ?? 'Authorization';
  if (!HEADER_NAME.test(authHeader)) bad('bad authHeader name');
  const int = (k, d, lo, hi) => { const v = c[k] ?? d; if (!Number.isInteger(v) || v < lo || v > hi) bad(`${k} must be an integer ${lo}..${hi}`); return v; };
  return {
    url: url.href, model: String(c.model), revision: c.revision == null ? null : String(c.revision), authEnv: c.authEnv ?? null, authHeader,
    timeoutMs: int('timeoutMs', 60000, 100, 600000), maxTokens: int('maxTokens', 800, 16, 32768), cooldownMs: int('cooldownMs', 60000, 0, 3600000),
    allowRemote: c.allowRemote === true, allowPrivate: c.allowPrivate === true, temperature: 0,
  };
}

/** The egress check of one endpoint URL: 'loopback' | 'remote', or throws LlmError('refused'). */
export async function vetEndpoint(urlStr, { allowRemote = false, allowPrivate = false, authed = false, lookupImpl = lookup } = {}) {
  const u = new URL(urlStr);
  const host = bare(u.hostname);
  let addrs;
  try { addrs = isIP(host) ? [host] : (await lookupImpl(host, { all: true, verbatim: true })).map((a) => a.address); }
  catch (e) { throw new LlmError('endpoint-down', `llm endpoint ${host} does not resolve (${e?.code ?? e?.message ?? e})`); }
  if (!addrs?.length) throw new LlmError('endpoint-down', `llm endpoint ${host} does not resolve`);
  if (addrs.every(isLoopback)) return 'loopback';
  if (!allowRemote) throw new LlmError('refused', `llm endpoint ${host} is not a loopback address (${addrs.join(', ')}); a non-local endpoint needs allowRemote (--llm-allow-remote)`);
  for (const a of addrs) {
    if (isLoopback(a)) continue;
    if (linkLocal(a)) throw new LlmError('refused', `llm endpoint ${host} resolves to a link-local/metadata address (${a})`);
    if (isPrivateAddress(a) && !allowPrivate) throw new LlmError('refused', `llm endpoint ${host} resolves to a non-public address (${a}); a LAN endpoint needs allowPrivate as well`);
  }
  if (authed && u.protocol === 'http:') throw new LlmError('refused', `llm endpoint ${host}: refusing to send the token over cleartext http to a non-loopback host (use https)`);
  return 'remote';
}

const scrub = (text, secret) => { let t = String(text ?? ''); if (secret && secret.length >= 4) t = t.split(secret).join('[redacted]'); return t; };

/** The first JSON object in a model answer (code fences and prose around it tolerated). */
export function parseAnswer(content) {
  const s = String(content ?? '').trim();
  try { return JSON.parse(s); } catch { /* try the embedded object */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new LlmError('bad-response', 'the model answer holds no JSON object');
  try { return JSON.parse(s.slice(a, b + 1)); } catch { throw new LlmError('bad-response', 'the model answer is not valid JSON'); }
}

export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 3.5);

/**
 * createLlmClient(config, { fetchImpl, lookupImpl, env, now }) -> { model, ref, config, complete({ system, user, schema, maxTokens }) }.
 * complete() resolves { json, usage: { prompt, completion, total }, ms } or throws LlmError. It never retries (budgets count each try).
 * schema goes to the endpoint (response_format); check (default: schema) is what the answer is validated against here.
 */
export function createLlmClient(cfg, { fetchImpl = null, lookupImpl = lookup, env = process.env, now = Date.now } = {}) {
  const c = llmConfig(cfg);
  let downUntil = 0, downWhy = '';
  return {
    config: c, model: c.model, revision: c.revision, ref: `${c.model}${c.revision ? `@${c.revision}` : ''}`,
    async vet() { return vetEndpoint(c.url, { allowRemote: c.allowRemote, allowPrivate: c.allowPrivate, authed: !!c.authEnv, lookupImpl }); },
    async complete({ system, user, schema, check = schema, maxTokens = c.maxTokens, name = 'answer' }) {
      if (now() < downUntil) throw new LlmError('endpoint-down', `llm endpoint down (circuit open ${Math.ceil((downUntil - now()) / 1000)} s more: ${downWhy})`);
      const secret = c.authEnv ? env[c.authEnv] ?? null : null;
      if (c.authEnv && !secret) throw new LlmError('auth-missing', `llm: environment variable ${c.authEnv} is not set`);
      await vetEndpoint(c.url, { allowRemote: c.allowRemote, allowPrivate: c.allowPrivate, authed: !!secret, lookupImpl });
      const headers = { 'content-type': 'application/json', accept: 'application/json' };
      if (secret) headers[c.authHeader.toLowerCase()] = c.authHeader.toLowerCase() === 'authorization' ? `Bearer ${secret}` : secret;
      const body = JSON.stringify({ model: c.model, temperature: 0, max_tokens: Math.min(maxTokens, c.maxTokens),
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        ...(schema ? { response_format: { type: 'json_schema', json_schema: { name, schema, strict: false } } } : {}) });
      const t0 = now();
      const down = (why) => { downUntil = now() + c.cooldownMs; downWhy = why; return new LlmError('endpoint-down', `llm endpoint down: ${why}`); };
      let res;
      try { res = await (fetchImpl ?? baseFetch())(c.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(c.timeoutMs) }); }
      catch (e) {
        const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        if (!timedOut && /redirect/i.test(String(e?.message ?? '') + String(e?.cause?.message ?? ''))) throw new LlmError('refused', 'llm endpoint answered with a redirect (refused)');
        throw down(timedOut ? `no answer within ${c.timeoutMs} ms` : scrub(e?.cause?.code ?? e?.message ?? e, secret).slice(0, 200));
      }
      if (res.status >= 300 && res.status < 400) { try { await res.body?.cancel(); } catch { /* dropped */ } throw new LlmError('refused', `llm endpoint answered with a redirect (HTTP ${res.status}, refused)`); }
      if (res.status === 429 || res.status >= 500) { try { await res.body?.cancel(); } catch { /* dropped */ } throw down(`HTTP ${res.status}`); }
      if (!res.ok) { const t = scrub((await res.text().catch(() => '')).slice(0, 200), secret); throw new LlmError('http-error', `llm HTTP ${res.status}${t ? `: ${t}` : ''}`); }
      let j;
      try { j = await res.json(); } catch { throw new LlmError('bad-response', 'llm: the response is not JSON'); }
      const content = j?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) throw new LlmError('bad-response', 'llm: the response has no choices[0].message.content');
      const json = parseAnswer(content);
      if (check) {
        const errs = validate(json, check, '$');
        if (errs.length) throw Object.assign(new LlmError('bad-response', `llm: the answer does not match the schema (${errs.slice(0, 3).join('; ')})`), { json });
      }
      const u = j.usage ?? {};
      const prompt = Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : estimateTokens(system) + estimateTokens(user);
      const completion = Number.isFinite(u.completion_tokens) ? u.completion_tokens : estimateTokens(content);
      const total = Number.isFinite(u.total_tokens) ? u.total_tokens : prompt + completion;
      return { json, usage: { prompt, completion, total }, ms: now() - t0 };
    },
  };
}

/**
 * An LLM config file: { "llm": { url, model, revision?, authEnv?, timeoutMs?, maxTokens?, allowRemote?, allowPrivate?, mode?, budget? } } or
 * the bare object. Returns the raw object (llmConfig checks it); `allowRemote` from the CLI flag is OR-ed in by the caller.
 */
export async function loadLlmFile(file) {
  const { readFileSync } = await import('node:fs');
  let j;
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new LlmError('refused', `llm config ${file}: ${e.message}`); }
  const c = j && typeof j === 'object' && j.llm && typeof j.llm === 'object' ? j.llm : j;
  llmConfig(c);
  return c;
}
