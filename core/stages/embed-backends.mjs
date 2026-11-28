// Encoder backends of the embed stage (row 2B.2; docs/EMBED.md). They run inside the stage worker process, never in the runner:
//
//   http   POST { model, input: [texts], kind, ...extra } to a configured endpoint (our encoder service, or any OpenAI-compatible
//          /embeddings route); the response is { data: [{ embedding, index? }] } | { embeddings: [...] } | { vectors: [...] }, each vector an
//          array of numbers or a base64 string of float32 little-endian values. Auth: the NAME of an environment variable holds the token; it
//          is sent as a header and never logged, stored or put in an error message. No redirects are followed (so the header cannot leak to
//          another host). The endpoint is operator-configured, so private and loopback addresses are allowed on purpose (a local encoder).
//          format "atlas" (row 2B.4): the request/response of the Atlas encoder service (its POST /embed contract):
//          POST { "texts": [...], "dim": 256|768|..., "kind": "doc"|"query" } (nothing else), at most 32 texts and maxBodyBytes (256 KiB, the
//          service's --max-body) per request, chunked here; answer { vectors, dim, model_id, tokens, ms }. The answer's model_id must equal the
//          configured modelId (default: the stage's model) and its dim the requested one, else the batch fails and nothing is stored. The
//          stage kind "posting" is sent as "doc" (the service truncates at 2048 tokens), "query"/"title" as "query" (512 tokens).
//   exec   a persistent program (ExecProcess, exec.mjs) speaking JSON lines: request {"req", "op": "embed", "model", "revision", "kind", "dim",
//          "texts": [...]}, response {"req", "vectors": [...]} (same vector forms) or {"req", "error"}. examples/embed/encoder.py is a reference.
//
// A backend is { embed(texts, { kind }) -> Promise<Float32Array[]>, close() }. There is no in-process ONNX or model code here: anything heavy
// lives behind one of these two boundaries.
import { StageError } from './contract.mjs';
import { ExecProcess } from './exec.mjs';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
export const HTTP_FORMATS = Object.freeze(['openai', 'atlas']);
export const ATLAS_DIMS = Object.freeze([128, 256, 384, 512, 768]);
export const ATLAS_MAX_TEXTS = 32;
const permanent = (m) => Object.assign(new StageError(m), { permanent: true });

/** Splits texts into requests of at most maxTexts texts and maxBytes of JSON body (bodyOf(chunk) -> string). A text too big alone is an error. */
export function chunkTexts(texts, { maxTexts, maxBytes, bodyOf }) {
  // body bytes = bytes of bodyOf([]) + the JSON bytes of each text + one comma between texts (JSON.stringify writes no spaces)
  const base = Buffer.byteLength(bodyOf([]));
  const out = [];
  let cur = [], bytes = base;
  for (const t of texts) {
    const b = Buffer.byteLength(JSON.stringify(t));
    if (base + b > maxBytes) throw permanent(`embed http: one text needs a body over ${maxBytes} bytes (lower maxChars)`);
    const add = b + (cur.length ? 1 : 0);
    if (cur.length && (cur.length + 1 > maxTexts || bytes + add > maxBytes)) { out.push(cur); cur = [t]; bytes = base + b; }
    else { cur.push(t); bytes += add; }
  }
  if (cur.length) out.push(cur);
  return out;
}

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

export function httpBackend(cfg, { model, revision, dim = null, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const h = cfg ?? {};
  const format = h.format ?? 'openai';
  if (!HTTP_FORMATS.includes(format)) throw new StageError(`embed http: format must be one of ${HTTP_FORMATS.join(', ')}`);
  const reqDim = dim;
  const expectModel = h.modelId ?? model;
  if (format === 'atlas') {
    if (!ATLAS_DIMS.includes(reqDim)) throw new StageError(`embed http (atlas): dim must be one of ${ATLAS_DIMS.join(', ')} (got ${reqDim})`);
    if (typeof expectModel !== 'string' || !expectModel) throw new StageError('embed http (atlas): modelId (or the stage model) is required: the answer\'s model_id is checked against it');
    if (h.kind != null && !['doc', 'query'].includes(h.kind)) throw new StageError('embed http (atlas): kind must be "doc" or "query" (default: doc for the posting kind, query otherwise)');
    if (h.maxBatch != null && (!Number.isInteger(h.maxBatch) || h.maxBatch < 1 || h.maxBatch > ATLAS_MAX_TEXTS)) throw new StageError(`embed http (atlas): maxBatch must be 1..${ATLAS_MAX_TEXTS}`);
  }
  const maxBatch = format === 'atlas' ? (h.maxBatch ?? ATLAS_MAX_TEXTS) : Infinity;
  const maxBytes = Number.isInteger(h.maxBodyBytes) && h.maxBodyBytes > 0 ? h.maxBodyBytes : (format === 'atlas' ? 262144 : Infinity);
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
  const check = (json, n) => {
    if (format !== 'atlas') return vectorsOf(json, n);
    if (json?.model_id !== expectModel) throw permanent(`embed http (atlas): the service answers with model_id ${JSON.stringify(json?.model_id ?? null)}, the stage expects ${JSON.stringify(expectModel)}: nothing stored`);
    if (json?.dim !== reqDim) throw permanent(`embed http (atlas): the service answers with dim ${json?.dim}, requested ${reqDim}`);
    if (!Array.isArray(json?.vectors)) throw permanent('embed http (atlas): the answer has no vectors');
    return vectorsOf({ vectors: json.vectors }, n);
  };
  async function post(body, n, headers, secret) {
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, Math.min(4000, 400 * 2 ** (attempt - 1))));
      try {
        const res = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 429 || res.status >= 500) { last = new StageError(`embed http: HTTP ${res.status}`); continue; }
        if (!res.ok) { const t = scrubSecret((await res.text().catch(() => '')).slice(0, 200), secret); throw permanent(`embed http: HTTP ${res.status}${t ? `: ${t}` : ''}`); }
        let json;
        try { json = await res.json(); } catch { throw permanent('embed http: the response is not JSON'); }
        try { return check(json, n); } catch (e) { e.permanent = true; throw e; }
      } catch (e) {
        if (e?.permanent) throw e;
        const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        last = new StageError(`embed http: ${timedOut ? `no answer within ${timeoutMs} ms` : scrubSecret(e?.cause?.code ?? e?.message ?? e, secret)}`);
        if (timedOut) last.timeout = true;
      }
    }
    throw last;
  }
  return {
    kind: 'http', format,
    async embed(texts, { kind = 'posting' } = {}) {
      const secret = secretOf();
      if (h.authEnv && !secret) throw new StageError(`embed http: environment variable ${h.authEnv} is not set`);
      const headers = { 'content-type': 'application/json', accept: 'application/json' };
      if (secret) headers[authHeader.toLowerCase()] = scheme ? `${scheme} ${secret}` : secret;
      const atlasKind = h.kind ?? (kind === 'posting' ? 'doc' : 'query');
      const bodyOf = format === 'atlas'
        ? (t) => JSON.stringify({ texts: t, dim: reqDim, kind: atlasKind })
        : (t) => JSON.stringify({ ...extra, model: h.modelId ?? model, ...(revision ? { revision } : {}), input: t, kind });
      const chunks = Number.isFinite(maxBatch) || Number.isFinite(maxBytes) ? chunkTexts(texts, { maxTexts: maxBatch, maxBytes, bodyOf }) : [texts];
      const out = [];
      for (const c of chunks) out.push(...await post(bodyOf(c), c.length, headers, secret));
      return out;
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
