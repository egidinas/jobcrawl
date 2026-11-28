// Encoder backends of the embed stage (row 2B.2; docs/EMBED.md). They run inside the stage worker process, never in the runner:
//
//   http   POST { model, input: [texts], kind, ...extra } to a configured endpoint (our encoder service, or any OpenAI-compatible
//          /embeddings route); the response is { data: [{ embedding, index? }] } | { embeddings: [...] } | { vectors: [...] }, each vector an
//          array of numbers or a base64 string of float32 little-endian values. Auth: the NAME of an environment variable holds the token; it
//          is sent as a header and never logged, stored or put in an error message. No redirects are followed (so the header cannot leak to
//          another host). The endpoint is operator-configured, so private and loopback addresses are allowed on purpose (a local encoder).
//   exec   a persistent program (ExecProcess, exec.mjs) speaking JSON lines: request {"req", "op": "embed", "model", "revision", "kind", "dim",
//          "texts": [...]}, response {"req", "vectors": [...]} (same vector forms) or {"req", "error"}. examples/embed/encoder.py is a reference.
//
// A backend is { embed(texts, { kind }) -> Promise<Float32Array[]>, close() }. There is no in-process ONNX or model code here: anything heavy
// lives behind one of these two boundaries.
import { StageError } from './contract.mjs';
import { ExecProcess } from './exec.mjs';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** One vector from a response entry: number[] or base64 float32 LE -> Float32Array. */
export function toVector(x) {
  if (typeof x === 'string') {
    const b = Buffer.from(x, 'base64');
    if (!b.length || b.length % 4) throw new StageError('embed: a base64 vector must hold float32 values (length a multiple of 4)');
    const v = new Float32Array(b.length / 4);
    for (let i = 0; i < v.length; i++) v[i] = b.readFloatLE(i * 4);
    return v;
  }
  if (Array.isArray(x) && x.length && x.every((n) => typeof n === 'number')) return Float32Array.from(x);
  throw new StageError('embed: a vector must be a non-empty list of numbers or a base64 string');
}

/** The vectors of a response body, in input order. */
export function vectorsOf(body, n) {
  let list = null;
  if (Array.isArray(body?.data)) {
    const d = [...body.data];
    if (d.every((e) => Number.isInteger(e?.index))) d.sort((a, b) => a.index - b.index);
    list = d.map((e) => e?.embedding);
  } else if (Array.isArray(body?.embeddings)) list = body.embeddings;
  else if (Array.isArray(body?.vectors)) list = body.vectors;
  else if (Array.isArray(body?.vectors_b64)) list = body.vectors_b64;
  if (!list) throw new StageError('embed: the response has no data[].embedding, embeddings or vectors');
  if (list.length !== n) throw new StageError(`embed: the response has ${list.length} vector(s) for ${n} text(s)`);
  return list.map(toVector);
}

function scrubSecret(text, secret) {
  let t = String(text ?? '');
  if (secret && secret.length >= 4) t = t.split(secret).join('[redacted]');
  return t;
}

export function httpBackend(cfg, { model, revision, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const h = cfg ?? {};
  let url;
  try { url = new URL(String(h.url ?? '')); } catch { throw new StageError('embed http: "url" is required (http or https)'); }
  if (!/^https?:$/.test(url.protocol)) throw new StageError('embed http: only http(s) URLs are accepted');
  if (url.username || url.password) throw new StageError('embed http: credentials in the URL are refused; use authEnv');
  if (h.authEnv != null && !ENV_NAME.test(String(h.authEnv))) throw new StageError('embed http: authEnv must be an environment variable NAME, not the secret');
  const authHeader = h.authHeader ?? 'Authorization';
  if (!HEADER_NAME.test(authHeader)) throw new StageError('embed http: bad authHeader name');
  const scheme = h.authScheme ?? (authHeader.toLowerCase() === 'authorization' ? 'Bearer' : '');
  const timeoutMs = h.timeoutMs ?? 30000;
  const retries = Number.isInteger(h.retries) ? h.retries : 2;
  const extra = h.extra && typeof h.extra === 'object' && !Array.isArray(h.extra) ? h.extra : {};
  const secretOf = () => (h.authEnv ? env[h.authEnv] ?? null : null);
  return {
    kind: 'http',
    async embed(texts, { kind = 'posting' } = {}) {
      const secret = secretOf();
      if (h.authEnv && !secret) throw new StageError(`embed http: environment variable ${h.authEnv} is not set`);
      const headers = { 'content-type': 'application/json', accept: 'application/json' };
      if (secret) headers[authHeader.toLowerCase()] = scheme ? `${scheme} ${secret}` : secret;
      const body = JSON.stringify({ ...extra, model: h.modelId ?? model, ...(revision ? { revision } : {}), input: texts, kind });
      let last;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, Math.min(4000, 400 * 2 ** (attempt - 1))));
        try {
          const res = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
          if (res.status === 429 || res.status >= 500) { last = new StageError(`embed http: HTTP ${res.status}`); continue; }
          if (!res.ok) { const t = scrubSecret((await res.text().catch(() => '')).slice(0, 200), secret); throw Object.assign(new StageError(`embed http: HTTP ${res.status}${t ? `: ${t}` : ''}`), { permanent: true }); }
          let json;
          try { json = await res.json(); } catch { throw Object.assign(new StageError('embed http: the response is not JSON'), { permanent: true }); }
          return vectorsOf(json, texts.length);
        } catch (e) {
          if (e?.permanent) throw e;
          const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
          last = new StageError(`embed http: ${timedOut ? `no answer within ${timeoutMs} ms` : scrubSecret(e?.cause?.code ?? e?.message ?? e, secret)}`);
          if (timedOut) last.timeout = true;
        }
      }
      throw last;
    },
    close() {},
  };
}

export function execBackend(cfg, { model, revision, dim, id = 'embed' } = {}) {
  const x = cfg ?? {};
  const envNames = x.env ?? [];
  if (!Array.isArray(envNames) || envNames.some((n) => typeof n !== 'string' || !ENV_NAME.test(n))) throw new StageError('embed exec: env must be a list of variable names');
  const proc = new ExecProcess({ argv: x.argv, envNames, cwd: x.cwd, timeoutMs: x.timeoutMs ?? 60000, startupMs: x.startupMs, maxRestarts: x.maxRestarts, id });
  return {
    kind: 'exec', proc,
    async embed(texts, { kind = 'posting' } = {}) {
      const resp = await proc.request({ op: 'embed', model, revision, kind, dim, texts });
      if (resp.error != null) throw new StageError(`embed exec: ${String(resp.error).slice(0, 500)}`);
      return vectorsOf(resp, texts.length);
    },
    close() { proc.close(); },
  };
}
