// The `embed` stage (row 2B.2; docs/EMBED.md): one vector per posting from a pluggable encoder backend, stored in the `vectors` table.
//
//   { "use": "embed", "options": { "model": "granite-embedding-107m", "revision": "int8-1", "dim": 384, "backend": "http", "http": { "url": ... } } }
//
// Options (everything but backend settings goes into the cache key, so a change re-embeds exactly what it must):
//   id ('embed')            stage id; one per space (a store may hold several, e.g. title and posting vectors)
//   model, revision         REQUIRED. The model id and its revision/quantisation. Together they are the stage's `model` (name@revision) and so part
//                           of every cache key: a new model or revision re-embeds every posting, nothing else does.
//   version ('1')           bump to force a re-embed without changing the model
//   dim                     REQUIRED: the encoder's output size; a response of another size is an error for that posting
//   storeDim                optional Matryoshka truncation WHEN WRITING (first storeDim values, re-normalised); omit to keep the full vector and
//                           truncate at query time (`similar --dims`)
//   dtype ('f16')           f32 | f16 | int8 (per-vector scale)
//   normalise (true)        L2-normalise before storing
//   kind ('posting')        passed to the encoder (posting | query | title) for models with prefixes
//   fields (['title','description'])   what is embedded: posting-view fields (title, company, location, excerpt, description) and/or
//                           "<stage>.<key>" values of an upstream stage (e.g. "shape_text.text", which adds that stage to deps). Non-empty ones are
//                           joined with a blank line and cut at maxChars (4000). A posting with no text at all is skipped, not embedded.
//   backend: 'http' | 'exec', with http: {...} or exec: {...} (embed-backends.mjs); batchSize (32); timeoutMs (derived from the backend)
//                           http.format "atlas" speaks the Atlas encoder service (embed-backends.mjs); it chunks to 32 texts per request itself
//
// The stage is a plain JS stage that runs in the stage worker; the backend is the only thing that touches a network or a model.
import { createHash } from 'node:crypto';
import { StageError, INPUT_FIELDS } from '../contract.mjs';
import { httpBackend, execBackend } from '../embed-backends.mjs';
import { encodeVector, normalise, DTYPES } from '../vectors.mjs';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,79}$/;
const REV_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function embedText(item, fields, maxChars) {
  const parts = [];
  for (const f of fields) {
    let v;
    if (INPUT_FIELDS.includes(f)) v = item.input?.[f];
    else { const [dep, ...path] = f.split('.'); v = item.upstream?.[dep]; for (const p of path) v = v?.[p]; }
    if (typeof v === 'string' && v.trim()) parts.push(v.trim());
  }
  return parts.join('\n\n').slice(0, maxChars);
}

/** Builds the stage definition. backendFactory: tests inject an object { embed, close } instead of building one from the options. */
export default function embedStage(o = {}, { backendFactory = null } = {}) {
  const bad = (m) => { throw new StageError(`embed: ${m}`); };
  if (!NAME_RE.test(String(o.model ?? ''))) bad('"model" is required (the model id, e.g. granite-embedding-107m)');
  if (!REV_RE.test(String(o.revision ?? ''))) bad('"revision" is required (the model revision or quantisation, e.g. int8-1): it is part of the cache key');
  if (!Number.isInteger(o.dim) || o.dim < 1 || o.dim > 8192) bad('"dim" is required (integer 1..8192, the encoder output size)');
  const dtype = o.dtype ?? 'f16';
  if (!DTYPES.includes(dtype)) bad(`dtype must be one of ${DTYPES.join(', ')}`);
  if (o.storeDim != null && (!Number.isInteger(o.storeDim) || o.storeDim < 1 || o.storeDim > o.dim)) bad('storeDim must be an integer 1..dim');
  const fields = o.fields ?? ['title', 'description'];
  if (!Array.isArray(fields) || !fields.length || fields.some((f) => typeof f !== 'string' || !/^[a-z][a-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(f))) bad('fields must be a non-empty list of field names or "<stage>.<key>"');
  const inputs = fields.filter((f) => INPUT_FIELDS.includes(f));
  const deps = [...new Set(fields.filter((f) => !INPUT_FIELDS.includes(f)).map((f) => f.split('.')[0]))];
  const id = o.id ?? 'embed';
  const maxChars = Number.isInteger(o.maxChars) ? o.maxChars : 4000;
  const batchSize = Number.isInteger(o.batchSize) && o.batchSize > 0 ? o.batchSize : 32;
  const normaliseOut = o.normalise !== false;
  const kind = o.kind ?? 'posting';
  // everything that changes the stored bytes or the text fed in is in the version, hence in the key; endpoints, timeouts and batch sizes are not
  const cfgHash = sha(JSON.stringify({ dim: o.dim, storeDim: o.storeDim ?? null, dtype, normalise: normaliseOut, kind, maxChars, space: o.space ?? null })).slice(0, 8);
  const version = `${o.version ?? '1'}-${cfgHash}`;

  let backend = null;
  const get = () => {
    if (backend) return backend;
    if (backendFactory) return (backend = backendFactory());
    if (o.backend === 'http') return (backend = httpBackend(o.http, { model: o.model, revision: o.revision, dim: o.dim }));
    if (o.backend === 'exec') return (backend = execBackend(o.exec, { model: o.model, revision: o.revision, dim: o.dim, id }));
    return bad('"backend" must be "http" or "exec" (there is no in-process model)');
  };
  get();                                                      // validates the backend options when the stage is loaded (no network, no process)
  // http: one request per batch, except format atlas, which splits a batch into requests of at most maxBatch (32) texts and maxBodyBytes (worst case
  // 3 UTF-8 bytes per character): the stage timeout covers every request of a batch with its retries
  const per = Math.min(batchSize, o.http?.maxBatch ?? 32);
  const reqs = o.backend === 'http' && o.http?.format === 'atlas' ? Math.ceil(batchSize / per) * Math.max(1, Math.ceil(((maxChars * 3 + 8) * per + 64) / (o.http?.maxBodyBytes ?? 262144))) : 1;
  const hTimeout = o.backend === 'http' ? (o.http?.timeoutMs ?? 30000) * ((Number.isInteger(o.http?.retries) ? o.http.retries : 2) + 1) * reqs + 8000 : null;
  const timeoutMs = o.timeoutMs ?? (o.backend === 'exec' ? (o.exec?.timeoutMs ?? 60000) + (o.exec?.startupMs ?? 120000) + 5000 : hTimeout ?? 120000);

  return {
    id, version, description: `${o.model}@${o.revision} ${dtype}[${o.storeDim ?? o.dim}] over ${fields.join('+')}`,
    inputs, deps, model: `${o.model}@${o.revision}`, basis: `model:${o.model}@${o.revision}`,
    sink: 'vectors', textOutput: false, timeoutMs, batch: batchSize,
    output: { type: 'object', required: ['model', 'dim', 'dtype'], properties: { model: { type: 'string' }, dim: { type: 'integer' }, dtype: { type: 'string' }, normalised: { type: 'boolean' } } },
    async run(items) {
      const texts = items.map((it) => embedText(it, fields, maxChars));
      const idx = texts.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
      const out = items.map(() => ({ skip: 'no text to embed' }));
      if (!idx.length) return out;
      const vecs = await get().embed(idx.map((i) => texts[i]), { kind });
      idx.forEach((i, j) => {
        let v = vecs[j];
        if (v.length !== o.dim) { out[i] = { error: `encoder returned ${v.length} values, the stage declares dim ${o.dim}` }; return; }
        if (!v.every(Number.isFinite)) { out[i] = { error: 'encoder returned a non-finite value' }; return; }
        if (o.storeDim && o.storeDim < v.length) v = v.slice(0, o.storeDim);
        if (normaliseOut) normalise(v);
        out[i] = { v: { model: `${o.model}@${o.revision}`, dim: v.length, dtype, normalised: normaliseOut }, blob: encodeVector(v, dtype).toString('base64') };
      });
      return out;
    },
    close() { backend?.close?.(); backend = null; },
  };
}
