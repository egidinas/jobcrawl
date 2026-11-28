// Loading stage definitions from refs (row 2B.1; docs/STAGES.md). A ref is one of
//   "title_norm" | { use: "title_norm" }                              a built-in stage
//   { module: "./my-stage.mjs", export?: "default", options?: {} }    a module; an exported function is called with options
//   { exec: { id, version, argv: [...], ... } }                       an external program (exec.mjs)
// Relative module paths and the exec cwd resolve against baseDir (the folder of the stages file or profile).
// Loading runs stage module code: the runner does it only inside its worker process (worker.mjs); `stages list` does it in the CLI.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StageError, stageMeta } from './contract.mjs';
import { execStage } from './exec.mjs';

export const BUILTIN = Object.freeze({
  title_norm: new URL('./builtin/title-norm.mjs', import.meta.url).href,
  embed: new URL('./builtin/embed.mjs', import.meta.url).href,
});
export const DEFAULT_REFS = Object.freeze(['title_norm']);

/** Loads refs into [{ def, meta }] (meta = contract.mjs stageMeta). Throws StageError on a bad ref or definition. */
export async function loadStages(refs, baseDir = process.cwd()) {
  if (!Array.isArray(refs)) throw new StageError('stages: a list of stage refs is required');
  const out = [];
  for (const ref of refs) {
    let def;
    const r = typeof ref === 'string' ? { use: ref } : ref;
    if (!r || typeof r !== 'object') throw new StageError(`stages: bad ref ${JSON.stringify(ref)}`);
    if (r.use != null) {
      const url = BUILTIN[r.use];
      if (!url) throw new StageError(`stages: no built-in stage "${r.use}" (built-in: ${Object.keys(BUILTIN).join(', ')})`);
      const mod = await import(url);
      def = typeof mod.default === 'function' ? mod.default(r.options ?? {}) : mod.default;
    } else if (r.module != null) {
      const file = resolve(baseDir, String(r.module));
      if (!existsSync(file)) throw new StageError(`stages: module not found: ${file}`);
      const mod = await import(pathToFileURL(file).href);
      const x = mod[r.export ?? 'default'];
      if (x == null) throw new StageError(`stages: ${file} has no export "${r.export ?? 'default'}"`);
      def = typeof x === 'function' ? await x(r.options ?? {}) : x;
    } else if (r.exec != null) {
      def = execStage({ ...r.exec, cwd: r.exec.cwd ? resolve(baseDir, String(r.exec.cwd)) : baseDir });
    } else throw new StageError(`stages: a ref needs use, module or exec (got ${JSON.stringify(ref).slice(0, 120)})`);
    out.push({ def, meta: stageMeta(def) });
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
