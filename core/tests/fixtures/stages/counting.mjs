// Test stage factory (stages.test.mjs): a configurable JS stage. options: { id, version, deps, corpus, inputs, timeoutMs, batch, mode, match, dir, delayMs, textOutput }
//   mode ok (default) | throw (on titles matching `match`) | hang (busy loop) | exit (process.exit) | purge (purges the first item's id in
//   the store at `dir`, through its own connection, then answers normally)
export default function counting(o = {}) {
  return {
    id: o.id ?? 'count', version: o.version ?? '1', deps: o.deps ?? [], corpus: o.corpus === true, inputs: o.inputs ?? ['title'],
    timeoutMs: o.timeoutMs ?? 10000, batch: o.batch ?? 100, ...(o.textOutput != null ? { textOutput: o.textOutput } : {}),
    async run(items, ctx) {
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs * items.length));
      if (o.mode === 'hang') for (;;) { /* never answers */ }
      if (o.mode === 'exit') process.exit(7);
      if (o.mode === 'purge' && items.length) {
        const { openSqliteStore } = await import('../../../state/sqlite-store.mjs');
        const s = await openSqliteStore(o.dir);
        s.purge({ id: items[0].id, reason: 'test: takedown during a stage batch' });
        s.close();
      }
      return items.map((it) => {
        if (o.mode === 'throw' && new RegExp(o.match ?? '.').test(it.input.title ?? '')) throw new Error(`boom on ${it.input.title}`);
        return { v: { n: String(it.input.title ?? '').length, by: `${o.id}@${o.version}`, d: it.input.description == null ? null : String(it.input.description).length, x: it.input.excerpt == null ? null : String(it.input.excerpt).length, up: it.upstream, corpus: ctx.corpusVersion ?? null } };
      });
    },
  };
}
