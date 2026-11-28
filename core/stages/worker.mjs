// The stage worker (row 2B.1): a child process of the runner (runner.mjs) that loads the stage definitions and runs them, so a stage that
// throws, hangs, leaks or exits takes down only this process. The runner kills it on a timeout and starts a fresh one.
//
// IPC: parent -> { type: 'init', refs, baseDir, packs } -> { type: 'ready', stages: [meta] } | { type: 'init-error', error }
//      (a stage whose pack does not verify comes back as a meta with `refused`; its code was never imported: load.mjs, docs/PACKS.md)
//      parent -> { type: 'run', rid, stage, items, ctx } -> { type: 'done', rid, results }
//      (results null + error: the batch threw; the runner re-sends its items one by one, each with its own timeout)
import { loadStages } from './load.mjs';

let stages = new Map();
const send = (m) => { try { process.send(m); } catch { /* parent gone */ } };
const msgOf = (e) => String(e?.message ?? e).slice(0, 2048);

async function runOne(def, items, ctx) {
  const res = await def.run(items, ctx);
  if (!Array.isArray(res) || res.length !== items.length) throw new Error(`run() returned ${Array.isArray(res) ? res.length : typeof res} results for ${items.length} items`);
  return res.map((r) => (r && typeof r === 'object' ? r : { error: `result is ${r === null ? 'null' : typeof r}, not an object` }));
}

process.on('message', async (m) => {
  if (m?.type === 'init') {
    try {
      const loaded = await loadStages(m.refs, m.baseDir, { packs: m.packs ?? null, refused: 'mark' });
      stages = new Map(loaded.filter((s) => s.def).map((s) => [s.meta.id, s.def]));
      send({ type: 'ready', stages: loaded.map((s) => s.meta) });
    } catch (e) { send({ type: 'init-error', error: msgOf(e) }); }
    return;
  }
  if (m?.type === 'run') {
    const def = stages.get(m.stage);
    if (!def) { send({ type: 'done', rid: m.rid, results: m.items.map(() => ({ error: `stage ${m.stage} not loaded` })) }); return; }
    const ctx = { ...m.ctx };
    try { send({ type: 'done', rid: m.rid, results: await runOne(def, m.items, ctx) }); }
    catch (e) {
      // one item, or a timeout inside the stage (exec): per-item errors; a batch that throws: the runner retries it item by item
      if (m.items.length === 1 || e?.timeout) send({ type: 'done', rid: m.rid, results: m.items.map(() => ({ error: msgOf(e), ...(e?.timeout ? { timeout: true } : {}) })) });
      else send({ type: 'done', rid: m.rid, results: null, error: msgOf(e) });
    }
  }
});
// a persistent stage (exec program, row 2B.2) is ended with the worker; the process 'exit' hook in exec.mjs is the backstop
process.on('disconnect', () => { for (const def of stages.values()) { try { def.close?.(); } catch { /* exiting */ } } process.exit(0); });
