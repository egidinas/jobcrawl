// Loading stage definitions from refs (row 2B.1; docs/STAGES.md). A ref is one of
//   "title_norm" | { use: "title_norm" }                              a built-in stage
//   { module: "./my-stage.mjs", export?: "default", options?: {} }    a module; an exported function is called with options
//   { exec: { id, version, argv: [...], ... } }                       an external program (exec.mjs)
//   { pack: "atlas@0.1.1", stage: "board_function", options?: {} }    a stage of an installed, pinned pack (row 2B.4; docs/PACKS.md)
// Relative module paths and the exec cwd resolve against baseDir (the folder of the stages file or profile).
// Loading runs stage module code: the runner does it only inside its worker process (worker.mjs); `stages list` does it in the CLI.
//
// Packs: a pack ref is verified (core/packs/pack.mjs verifyInstalled: pinned in the consumer's lock, installed copy matches the pin, every
// file re-hashed) BEFORE any of its code is imported. A pack `module` stage gets the pack in its `packs` (so the pack's name@version is in its
// cache key) and is called as factory(options, { packDir, pack: { name, version, digest } }); a pack `use` stage is a built-in with the pack's
// preset options under the ref's options (the pack is NOT in its key: a new pack version does not re-run it unless the options change).
// Every other stage that declares packs is checked the same way. A pack that does not verify: with refused: 'throw' (default) a StageError;
// with refused: 'mark' the stage comes back as { def: null, meta: { id, refused: reason, ... } } and the runner leaves it (and its
// dependents) out of the run.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StageError, stageMeta } from './contract.mjs';
import { execStage } from './exec.mjs';
import { verifyInstalled, parseRef } from '../packs/pack.mjs';

export const BUILTIN = Object.freeze({
  title_norm: new URL('./builtin/title-norm.mjs', import.meta.url).href,
  embed: new URL('./builtin/embed.mjs', import.meta.url).href,
  extract: new URL('./builtin/extract.mjs', import.meta.url).href,
});
export const DEFAULT_REFS = Object.freeze(['title_norm']);

/** Loads refs into [{ def, meta }] (meta = contract.mjs stageMeta). Throws StageError on a bad ref or definition. */
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
/** Preset options under user options: objects merge key by key (so a profile can set http.url and keep the pack's http.format), the rest replaces. */
export function mergeOptions(base, over) {
  if (!isObj(base)) return over === undefined ? base : over;
  if (!isObj(over)) return over === undefined ? { ...base } : over;
  const o = { ...base };
  for (const [k, v] of Object.entries(over)) o[k] = isObj(v) && isObj(base[k]) ? mergeOptions(base[k], v) : v;
  return o;
}

async function builtinDef(name, options) {
  const url = BUILTIN[name];
  if (!url) throw new StageError(`stages: no built-in stage "${name}" (built-in: ${Object.keys(BUILTIN).join(', ')})`);
  const mod = await import(url);
  return typeof mod.default === 'function' ? mod.default(options ?? {}) : mod.default;
}

const refusedMeta = (id, reason, pack = null) => ({ id, version: '-', inputs: [], deps: [], packs: pack ? [pack] : [], corpus: false, model: null, basis: 'derived',
  kind: 'refused', refused: String(reason), ...(pack ? { pack } : {}) });

/** A pack stage definition once its pack verified: { def, ref } or { refused, ref }. */
async function packDef(r, packs) {
  let ref;
  try { const p = parseRef(r.pack); ref = `${p.name}@${p.version}`; } catch (e) { throw new StageError(`stages: ${e.message}`); }
  if (typeof r.stage !== 'string' || !r.stage) throw new StageError(`stages: a pack ref needs "stage" (the stage id in ${ref})`);
  const v = verifyInstalled({ dataDir: packs?.dataDir ?? null, lockFile: packs?.lockFile ?? null, ref });
  if (!v.ok) return { refused: v.reason, ref };
  const entry = v.manifest.stages?.[r.stage];
  if (!entry) throw new StageError(`stages: pack ${ref} has no stage "${r.stage}" (it has: ${Object.keys(v.manifest.stages ?? {}).join(', ') || 'none'})`);
  let def;
  if (entry.use != null) def = await builtinDef(entry.use, mergeOptions(entry.options ?? {}, r.options ?? {}));
  else {
    const file = resolve(v.dir, ...String(entry.module).split('/'));
    const mod = await import(pathToFileURL(file).href);
    const x = mod[entry.export ?? 'default'];
    if (x == null) throw new StageError(`stages: ${ref} ${entry.module} has no export "${entry.export ?? 'default'}"`);
    def = typeof x === 'function' ? await x(mergeOptions(entry.options ?? {}, r.options ?? {}), { packDir: v.dir, pack: { name: v.manifest.name, version: v.manifest.version, digest: v.digest } }) : x;
    def = { ...def, packs: [...new Set([...(Array.isArray(def?.packs) ? def.packs : []), ref])] };
  }
  const want = r.options?.id ?? r.stage;
  if (def?.id !== want) throw new StageError(`stages: ${ref} stage "${r.stage}" defines id "${def?.id}", expected "${want}"`);
  return { def, ref };
}

export async function loadStages(refs, baseDir = process.cwd(), { packs = null, refused = 'throw' } = {}) {
  if (!Array.isArray(refs)) throw new StageError('stages: a list of stage refs is required');
  const out = [];
  const refuse = (id, reason, pack) => {
    if (refused !== 'mark') throw new StageError(`stage ${id} refused: ${reason}`);
    out.push({ def: null, meta: refusedMeta(id, reason, pack) });
  };
  for (const ref of refs) {
    let def, packRef = null;
    const r = typeof ref === 'string' ? { use: ref } : ref;
    if (!r || typeof r !== 'object') throw new StageError(`stages: bad ref ${JSON.stringify(ref)}`);
    if (r.pack != null) {
      const p = await packDef(r, packs);
      if (p.refused) { refuse(r.options?.id ?? r.stage, p.refused, p.ref); continue; }
      def = p.def; packRef = p.ref;
    } else if (r.use != null) {
      def = await builtinDef(r.use, r.options ?? {});
    } else if (r.module != null) {
      const file = resolve(baseDir, String(r.module));
      if (!existsSync(file)) throw new StageError(`stages: module not found: ${file}`);
      const mod = await import(pathToFileURL(file).href);
      const x = mod[r.export ?? 'default'];
      if (x == null) throw new StageError(`stages: ${file} has no export "${r.export ?? 'default'}"`);
      def = typeof x === 'function' ? await x(r.options ?? {}) : x;
    } else if (r.exec != null) {
      def = execStage({ ...r.exec, cwd: r.exec.cwd ? resolve(baseDir, String(r.exec.cwd)) : baseDir });
    } else throw new StageError(`stages: a ref needs use, module or exec, or pack (got ${JSON.stringify(ref).slice(0, 120)})`);
    const meta = stageMeta(def);
    // every declared pack must verify too (module and exec stages may declare data packs they read)
    const failed = meta.packs.map((p) => (p === packRef ? null : verifyInstalled({ dataDir: packs?.dataDir ?? null, lockFile: packs?.lockFile ?? null, ref: p }))).find((v) => v && !v.ok);
    if (failed) { try { def.close?.(); } catch { /* best effort */ } refuse(meta.id, failed.reason, failed.ref); continue; }
    out.push({ def, meta: packRef ? { ...meta, pack: packRef } : meta });
  }
  return out;
}

/**
 * The stage refs to use and the folder they resolve against: --stages <file.json> ({ "stages": [...] } or a bare list), else the profile's
 * profile.json "stages" key, else the built-in default (title_norm).
 */
export function stageConfig({ file = null, profileDir = null } = {}) {
  const read = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new StageError(`stages config ${f}: ${e.message}`); } };
  if (file) {
    const f = resolve(file);
    const j = read(f);
    return { refs: Array.isArray(j) ? j : (j.stages ?? []), baseDir: dirname(f), source: f };
  }
  if (profileDir) {
    const f = join(resolve(profileDir), 'profile.json');
    if (existsSync(f)) { const j = read(f); if (Array.isArray(j.stages)) return { refs: j.stages, baseDir: dirname(f), source: f }; }
  }
  return { refs: [...DEFAULT_REFS], baseDir: process.cwd(), source: 'default' };
}
