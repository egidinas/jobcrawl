// The stage contract (design §3.1 Enricher + §3.10 Stage, merged: row 2B.1; docs/STAGES.md). A stage reads declared fields of a resolved
// posting (and the outputs of the stages it depends on) and returns one value per posting. Stages run after the resolver, out of process
// (core/stages/runner.mjs + worker.mjs), never inside a board job.
//
//   { id, version,                 bump the version = the stage (and every stage that depends on it) re-runs on stored postings
//     inputs: ['title', ...],      fields of the posting view it reads (INPUT_FIELDS); only these enter its content hash
//     deps: ['other_stage'],       stages whose outputs it reads (ctx: item.upstream[dep]); the planner orders stages by these
//     corpus: false,               true: the output depends on corpus state (boilerplate shared across a board, dedupe groups), so the
//                                  runner's corpus version enters the cache key and a corpus bump re-runs it (and its dependents)
//     packs: ['esco@1.2.1'],       reference data packs (§3.12) by name@version; model: 'name@version' for model stages
//     basis: 'derived' | 'declared' | 'model:<name+version>',   provenance written with every value
//     sink: 'vectors',             a result may carry `blob` (base64): the runner stores it in the `vectors` table (core/stages/vectors.mjs), not in
//                                  the value; the value must hold { model, dim, dtype }. Not in the key.
//     textOutput,                  true: the value carries posting text (cleaned text, spans), so closed_days retention drops it;
//                                  false: flags, codes, keys stay. Default true for exec stages, false for JS stages. Not in the key.
//     output: { JSON schema },     optional: the value is validated against it (core/schema/validate.mjs subset)
//     timeoutMs: 30000, batch: 100,
//     run(items, ctx) }            items [{ id, input, upstream }] -> one result per item, same order:
//                                  { v, conf?, evidence? } | { skip: 'reason', transient? } | { error: 'reason' }
//                                  transient: true marks a fallback (a model endpoint down, a budget spent): the vector store and the outbox
//                                  keep the previous value while the inputs are unchanged (row 2B.3)
//
// The cache key is computed by the runner, never by the stage:
//   sk1_ + sha256(stage id, version, the cache keys of its direct upstream stages (so a change anywhere upstream propagates), packs,
//                 model, the corpus version when the stage declares corpus dependence, sha256 of its declared inputs)
import { createHash } from 'node:crypto';

export const STAGE_API = 1;
/** The fields of the posting view (runner.mjs postingView) a stage may declare as inputs. */
export const INPUT_FIELDS = Object.freeze(['id', 'url', 'title', 'company', 'location', 'first_seen', 'status', 'boards', 'excerpt', 'description', 'content_hash']);
const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const VER_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/+-]{0,79}@[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;

export class StageError extends Error { constructor(m) { super(m); this.name = 'StageError'; } }

/** Canonical JSON: object keys sorted, so equal values hash equally whatever their key order. */
export function canonical(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

/**
 * Checks a stage definition and returns its metadata (everything but run), with defaults filled in. Throws StageError naming the problem.
 */
export function stageMeta(def) {
  const bad = (m) => { throw new StageError(`stage ${def?.id ?? '?'}: ${m}`); };
  if (!def || typeof def !== 'object') throw new StageError('a stage must be an object');
  if (!ID_RE.test(String(def.id ?? ''))) bad('id must match [a-z][a-z0-9_]{0,39}');
  if (!VER_RE.test(String(def.version ?? ''))) bad('version is required ([A-Za-z0-9._+-], up to 40 characters)');
  if (typeof def.run !== 'function') bad('run(items, ctx) is required');
  const list = (k) => { const v = def[k] ?? []; if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) bad(`${k} must be a list of strings`); return [...new Set(v)]; };
  const inputs = list('inputs'), deps = list('deps'), packs = list('packs');
  for (const f of inputs) if (!INPUT_FIELDS.includes(f)) bad(`unknown input "${f}" (one of ${INPUT_FIELDS.join(', ')})`);
  for (const d of deps) if (!ID_RE.test(d)) bad(`dependency "${d}" is not a stage id`);
  if (deps.includes(def.id)) bad('a stage cannot depend on itself');
  for (const p of packs) if (!REF_RE.test(p)) bad(`pack "${p}" must be name@version`);
  if (def.model != null && !REF_RE.test(String(def.model))) bad('model must be name@version');
  const basis = def.basis ?? (def.model ? `model:${def.model}` : 'derived');
  if (!['derived', 'declared'].includes(basis) && !/^model:\S+$/.test(basis)) bad('basis must be derived, declared or model:<name+version>');
  const num = (k, d, max) => { const v = def[k] ?? d; if (!Number.isInteger(v) || v < 1 || v > max) bad(`${k} must be an integer 1..${max}`); return v; };
  if (def.output != null && (typeof def.output !== 'object' || Array.isArray(def.output))) bad('output must be a JSON schema object');
  if (def.textOutput != null && typeof def.textOutput !== 'boolean') bad('textOutput must be true or false');
  if (def.sink != null && def.sink !== 'vectors') bad('sink must be "vectors" or absent');
  return {
    api: STAGE_API, id: def.id, version: String(def.version), inputs, deps, corpus: def.corpus === true, packs: packs.sort(), model: def.model ?? null,
    basis, output: def.output ?? null, timeoutMs: num('timeoutMs', 30000, 3600000), batch: num('batch', 100, 10000), kind: def.kind ?? 'js',
    textOutput: def.textOutput ?? (def.kind === 'exec'), sink: def.sink ?? null,
    description: typeof def.description === 'string' ? def.description : '',
  };
}

/**
 * Orders stage metas so every stage comes after its dependencies (stable: config order otherwise). Throws on a missing dependency or a cycle.
 * only: optional list of stage ids; the plan is then those stages plus everything they depend on (not their dependents).
 */
export function plan(metas, only = null) {
  const byId = new Map();
  for (const m of metas) { if (byId.has(m.id)) throw new StageError(`stage id "${m.id}" is defined twice`); byId.set(m.id, m); }
  for (const m of metas) for (const d of m.deps) if (!byId.has(d)) throw new StageError(`stage ${m.id} depends on "${d}", which is not configured`);
  let want = new Set(metas.map((m) => m.id));
  if (only?.length) {
    for (const s of only) if (!byId.has(s)) throw new StageError(`--stage ${s}: no such stage (configured: ${[...byId.keys()].join(', ')})`);
    want = new Set();
    const add = (id) => { if (want.has(id)) return; want.add(id); for (const d of byId.get(id).deps) add(d); };
    only.forEach(add);
  }
  const out = [], state = new Map();
  const visit = (id, path) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new StageError(`stage dependency cycle: ${[...path, id].join(' -> ')}`);
    state.set(id, 1);
    for (const d of byId.get(id).deps) visit(d, [...path, id]);
    state.set(id, 2);
    out.push(byId.get(id));
  };
  for (const m of metas) if (want.has(m.id)) visit(m.id, []);
  return out;
}

/** The declared inputs of a stage, picked from a posting view (missing fields are null, so absence hashes the same as null). */
export function pickInputs(meta, view) {
  const o = {};
  for (const f of meta.inputs) o[f] = view[f] ?? null;
  return o;
}

/** sha256 of a stage's declared inputs (the content part of the cache key). */
export const contentHash = (meta, view) => sha(canonical(pickInputs(meta, view)));

/**
 * The cache key of one stage on one posting. upstreamKeys: { depId: cacheKey } of its direct dependencies; corpusVersion: the runner's.
 */
export function cacheKey(meta, { content, upstreamKeys = {}, corpusVersion = null }) {
  const up = {};
  for (const d of meta.deps) {
    if (!upstreamKeys[d]) throw new StageError(`cacheKey ${meta.id}: no key for upstream stage ${d}`);
    up[d] = upstreamKeys[d];
  }
  return `sk1_${sha(canonical({ s: meta.id, v: meta.version, up, packs: meta.packs, model: meta.model, corpus: meta.corpus ? String(corpusVersion ?? '0') : null, content }))}`;
}

/** The provenance tag written with every value: "<id>@<version>". */
export const provenance = (meta) => `${meta.id}@${meta.version}`;
