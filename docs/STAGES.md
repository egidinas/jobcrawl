# Enrichment stages (row 2B.1)

A **stage** derives one value per posting (normalised title, language, cleaned text, skills, a vector) from the posting's fields and the
outputs of other stages. Stages run **after the resolver**, over the resolved/v1 stream, in a **worker process**, and never inside a board
job: a slow, crashing or memory-hungry stage cannot stall a crawl or the resolver. SQLite store only (`--store sqlite`). Nothing runs by
default; `jobcrawl stages run` is explicit.

The design's `Enricher` (§3.1) and `Stage` (§3.10) are one interface: this one. There is no inline `post-normalise` hook.

## The contract

A stage is a plain object (`core/stages/contract.mjs`):

```js
export default {
  id: 'title_norm',            // [a-z][a-z0-9_]{0,39}
  version: '1',                // bump it when the output changes: the stage and its dependents re-run on stored postings
  inputs: ['title'],           // fields of the posting view it reads (below); only these enter its content hash
  deps: [],                    // stages whose outputs it reads (item.upstream[dep])
  corpus: false,               // true when the output depends on corpus state, not on the posting alone (see "corpus version")
  packs: [],                   // reference data packs, name@version (§3.12)
  model: null,                 // name@version for a model stage; basis defaults to model:<model>
  basis: 'derived',            // derived | declared | model:<name+version>: written with every value
  textOutput: false,           // true: the value carries posting text (cleaned text, spans): closed_days retention drops it
                               //   default true for exec stages, false for JS stages; not part of the cache key
  output: { type: 'object' },  // optional JSON schema (core/schema/validate.mjs subset); a value that fails it is an error
  timeoutMs: 30000, batch: 100,
  run(items, ctx) {            // items: [{ id, input, upstream }]; ctx: { stage: 'id@version', corpusVersion }
    return items.map((it) => ({ v: it.input.title.trim() }));   // or { skip: 'reason' } or { error: 'reason' }, one per item, same order
  },
};
```

**Posting view** (the fields a stage may declare as `inputs`): `id`, `url`, `title`, `company`, `location`, `first_seen`, `status`,
`boards`, `excerpt`, `description`, `content_hash`. It is the posting's **current** state: the resolver group and its representative
member (the one the resolved stream speaks for), and the stored text whose content hash is that board's current description hash.
`description` is present only when the store keeps descriptions (`--keep-description`); `excerpt` when it stores text (default for
`run`/`crawl`).

**Values** are stored as `{ v, conf?, evidence? }` with the provenance `"<id>@<version>"` and the basis.

## Cache keys

The runner computes the key; a stage cannot override it.

```
sk1_ + sha256( stage id, version,
               the cache keys of its direct upstream stages,
               packs, model,
               the corpus version (only when the stage declares corpus: true),
               sha256 of its declared inputs )
```

- An `ok` row with the same key is a cache hit and is not re-run.
- Keys chain: a stage's key holds its upstream keys, so a change anywhere upstream (version, inputs, corpus) re-keys every dependent.
- Bump a version: that stage and its dependents re-run, nothing else.
- Change an input a stage does not declare: it stays a cache hit.
- Machine-specific things (argv, paths, timeouts) are not in the key.

**Corpus version.** `shape_text`'s boilerplate stripping (blocks shared by ≥ 50 % of a board's postings) and `dedupe_group` depend on the
corpus, not on the posting's content. Such a stage declares `corpus: true`. Its key then holds the store's corpus version (`stage_meta`
`corpus_version`, default `0`), set with `jobcrawl stages run --corpus-version <v>` and kept until changed. A corpus bump followed by a
reconcile (`--all`) re-runs the corpus stages and their dependents, and leaves every other stage cached. The corpus stage itself decides when
the corpus changed enough to bump it, e.g. by a hash of its per-board block table.

## The runner

```
jobcrawl stages run --data <dir> [--stages <file.json> | --profile <dir>] [--consumer stages]
                    [--since-bookmark | --all] [--stage <id>[,<id>]] [--corpus-version <v>] [--status open[,dup]] [--batch 200] [--max-postings <n>] [--json]
```

- **Stream** (`--since-bookmark`, the default): resolved records after the consumer's cursor (`stage_meta` `cursor:<consumer>`, a resolver
  seq, kept beside the outputs so it commits with them). Every id named there is staged once per batch with its current view.
- **Reconcile** (`--all`): every current resolver group with a status in `--status`. Use it after a version or corpus bump, to retry
  failures, and on a store bootstrapped from imported postings, whose baseline has no resolved records. The cursor does not move.
- **`--stage s`**: runs `s` and the stages it depends on (cache hits for those, normally), not its dependents. The cursor does not move.
- **Statuses**: only `open` postings by default; `--status open,dup` also stages duplicates.
- **Isolation**: stages run in a child process (`core/stages/worker.mjs`).
  - A stage that throws on a batch is retried item by item (each call with its own timeout), so one bad posting fails alone.
  - A stage that does not answer within `timeoutMs` (+2 s) has its worker killed and restarted, and its batch is recorded as `timeout`.
  - A stage that exits the process fails its batch the same way.
  - Dependents of a failed posting are `blocked` and wait.
  - The next `--all` retries every failure, because error rows are never cache hits.
- **Checkpoint**: stages run first, with no transaction open. Then one short `BEGIN IMMEDIATE` per batch writes the outputs and moves the
  cursor (compare-and-swap), fenced by the runner's lease (`leases` row `stages:<consumer>`, owner `<host>:<pid>:stages`).
  - A lease whose holder is a process on this host that no longer exists (`kill(pid, 0)` gives ESRCH) is taken over at once and logged
    (`lease-takeover`). A holder on another host keeps it until it expires (10 min or more).
  - A crash before the commit redoes the batch from the old cursor. Outputs committed earlier are cache hits.
  - An id purged while its batch was running (tombstoned, or gone from the resolver) is not written.
- **Feedback** on stderr: a `[stages] start:` line, one `[stages] batch n:` line per batch (postings, run/hit per stage, seconds, rate),
  `stage-timeout` / `stage-failed` lines, and a `[stages] result:` line. `--json` prints the result object on stdout.
- **Exit codes**: 0 ok; 1 some postings failed (recorded, retried by `--all`); 2 bad stage config, or a stage refused because its pack is
  not pinned/installed/verified (docs/PACKS.md; the other stages ran); 3 lease held by another run; 4 store error.
- **Memory**: under systemd, give the runner `node --max-old-space-size=32 --max-semi-space-size=1` as arguments (`examples/systemd/jobcrawl-stages.service`;
  row 2B.2 measured +25 MB RSS with them against +54 MB without). Not `NODE_OPTIONS`: the worker and exec programs would inherit it.

`jobcrawl stages status` shows the cursor, the lag behind the resolver, the corpus version and the output counts per stage, provenance and
status, with rows of older versions marked. `jobcrawl stages list` loads the configured stages and prints their metadata.

## Configuring stages

`--stages <file.json>`, else the `stages` key of `profile.json`, else the built-in `title_norm`:

```json
{ "stages": [
  "title_norm",
  { "module": "./stages/lang.mjs", "export": "default", "options": { "min_conf": 0.6 } },
  { "exec": { "id": "shape_text", "version": "3", "argv": ["/opt/atlas/venv/bin/python", "-m", "atlas.shape_text", "--jsonl"],
              "inputs": ["title", "description"], "corpus": true, "env": ["ATLAS_SPECIALIST_DIR"], "timeoutMs": 120000, "batch": 200 } }
] }
```

Relative module paths and the exec `cwd` resolve against the folder of that file. A module may export the stage object or a function
`(options) => stage`.

A ref `{ "pack": "atlas@0.1.1", "stage": "board_function", "options": {...} }` takes a stage from an installed [pack](PACKS.md). It runs only when
the pack is pinned in the consumer's `packs.lock.json` and its installed copy verifies; otherwise it and its dependents are **refused** (left out,
logged, CLI exit 2, cursor held) while the other stages run. The same check applies to any stage that declares `packs`.

## Exec stages (external programs)

`core/stages/exec.mjs` turns a program into a stage, e.g. the Atlas Python `shape_text`.

- **argv only**: `argv` is a list of strings passed to `spawn` with `shell: false`. `$(...)`, `;`, `|`, backticks, quotes and `%VAR%`
  reach the program literally. A string command, `command` or `shell` is refused. On Windows, Node does not start `.bat`/`.cmd` files
  without a shell: point `argv[0]` at the interpreter.
- **Protocol**: one process per batch.
  - stdin: one JSON line per posting, `{"id", "input", "upstream"}`, then EOF.
  - stdout: one line per posting, `{"id", "v", "conf"?, "evidence"?}`, `{"id", "skip"}` or `{"id", "error"}`, in any order; then exit 0.
  - A missing line, or a non-zero exit, is an error for those postings.
- **Environment**: only `PATH`, `PATHEXT`, `SystemRoot`/`WINDIR`, `TEMP`/`TMP`/`TMPDIR`, `HOME`/`USERPROFILE`, `LANG`/`LC_*` and `TZ`, plus
  the names listed in `env`. Values are never logged. The values of the `env` names are replaced by `[redacted:NAME]` in stderr tails
  before those are logged or stored.
- **Limits**: the adapter kills its program at `timeoutMs` (by handle, so nothing is orphaned when the runner then restarts the worker),
  caps stdout at `maxOutputBytes` (64 MB) and keeps a 2 KB stderr tail.

The test program `core/tests/fixtures/stages/exec-echo.mjs` is a minimal example of the protocol.

### Persistent mode (row 2B.2)

`"persistent": true` in the exec config keeps ONE program for the whole run (it lives in the stage worker, so it ends with it), for programs that load a
model slowly. Same rules as above (argv only, env allowlist, scrubbed stderr); the protocol is a request/response pair per batch, one JSON line each:

```
stdin   {"req": "r1", "items": [{"id": "jc1_...", "input": {...}, "upstream": {...}}, ...]}
stdout  {"req": "r1", "results": [{"id": "jc1_...", "v": ...}, {"id": "...", "skip": "why"}, {"id": "...", "error": "why"}]}   or   {"req": "r1", "error": "why"}
```

- Answers are matched by `req`; stdout lines without a matching `req` (a `{"ready": true}` banner, say) are ignored. One request is in flight at a time.
- **Crash or exit**: the pending request fails (stderr tail in the error), the next request starts a fresh program. The worker then retries a failed
  batch item by item, so one poison posting fails alone. After `maxRestarts` (default 20) restarts the stage fails fast for the rest of the run.
- **Timeout**: `timeoutMs` per request; the first request after a start gets `startupMs` (default 120000) more, for loading the model. A timeout kills
  the program by handle and fails the batch as `timeout`.
- **Bad output** (a line that is not JSON, or one over `maxOutputBytes`) kills the program.
- The program must **exit when its stdin closes**: that is how it ends when the worker is killed. A clean shutdown closes stdin; the process exit hook
  of the worker kills it outright as a backstop.
- Library: `import { ExecProcess } from '@egidinas/jobcrawl/core/stages/exec'` (`request(obj, {timeoutMs}) -> response object`, `close()`, `starts`, `restarts`).

## Storage and purge

The tables are created by the first `stages run`, beside the resolver's. The store schema version (`user_version` 2) does not change.

- `stage_outputs (id, stage, cache_key)` holds:
  - `status`: `ok`, `skipped`, `error` or `timeout`;
  - `input_hash`: the sha256 of the stage's declared inputs for that row (row 2B.3; added to older tables by `ALTER TABLE`, NULL for older
    rows). A skip result may carry `transient: true` (a model stage's fallback). Such a skip keeps a vector stage's stored vector, and the
    outbox keeps the value it sent while `input_hash` is unchanged;
  - `value` (`{v, conf?, evidence?}`), `provenance` (`id@version`), `basis`, `t`, `attempts`, `error`.
  - When a new key succeeds, the older rows of that posting and stage are deleted, so each posting holds one current value per stage.
- `stage_meta` holds the cursors, the corpus version and the last run of each consumer.
- Library: `stageValues(store, id)` (`core/stages/outputs.mjs`) returns a posting's current values.
- `jobcrawl purge` deletes a posting's stage outputs in the purge transaction (docs/PURGE.md). The hook is registered by
  `core/stages/outputs.mjs`, which the SQLite store always loads.
- `jobcrawl compact --closed-days n` (retention) drops the **text-bearing** outputs (`textOutput`, column `text_output`) of postings that closed
  more than n days ago and are open on no board, in the same transaction as their posting text; other outputs (flags, codes, keys) stay. The
  report counts them as `closed_derived_dropped`. A posting that reopens is re-staged by the next `--all`.
- Library: `import { runStages } from '@egidinas/jobcrawl/core/stages'`, plus `/core/stages/contract`, `/exec`, `/load`, `/outputs`, `/vectors`, `/similar`.
- A stage may declare `sink: 'vectors'` (the `embed` stage does): a result then carries `blob` (base64) beside `v`; the runner stores the blob in the
  `vectors` table in the same checkpoint transaction and keeps `v` ({ model, dim, dtype }) in `stage_outputs`. See docs/EMBED.md.

## Not yet

- The real stages: `lang`, `shape_text`, `fields`, `skills_occ`, `geo`, `company`, `dedupe_group`. (`embed` is built in since row 2B.2: docs/EMBED.md;
  `extract`, model fields with verbatim evidence, since row 2B.3: docs/LLM_HOOKS.md.)
- Downloading packs from release assets (`jobcrawl data add esco@1.2.1`, §3.12): packs install from a local folder or tarball (row 2B.4,
  docs/PACKS.md), and the generic data packs (ESCO, GeoNames, ...) are not built yet.
- Per-board corpus versions: decided with `shape_text` (2B.x). Today there is one corpus version per store.
