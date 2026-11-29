# The embed stage and vector storage (row 2B.2)

`embed` is a built-in [stage](STAGES.md): one vector per posting, written to the SQLite store's `vectors` table, searched by brute-force cosine
(`jobcrawl similar`, the `similar_postings` MCP tool). Nothing runs by default; the stage runs when `jobcrawl stages run` is given a stages file that
names it. The core has no runtime dependency for this: the encoder is behind one of two boundaries (an HTTP endpoint or a program), never inside the
core process, and there is **no in-process ONNX or model code**.

> **One unified embedding space (project rule).** For the madenetwork / Atlas deployment every served vector comes from **our own encoder, through the
> `http` backend**, and one store holds one space. The `exec` backend with the granite-107m default below is for standalone users of jobcrawl. A store
> never mixes spaces: a query compares only vectors of the same stage and model, and a different encoder means a new `model@revision`, which re-embeds
> everything instead of mixing.

(The older Python `jobcrawl embed` command, which writes `match-vec.*` files for the site, is a separate pipeline and is not touched.)

## Configuring

```json
{ "stages": [ { "use": "embed", "options": {
  "model": "our-encoder", "revision": "2026-11-v3", "dim": 768, "dtype": "f16",
  "fields": ["title", "description"],
  "backend": "http", "batchSize": 16,
  "http": { "url": "https://encoder.internal.example/v1/embeddings", "authEnv": "ENCODER_TOKEN", "timeoutMs": 30000, "retries": 2 } } } ] }
```

`examples/embed/stages-http.json` and `examples/embed/stages.json` (exec) are ready to copy. Options:

| option | meaning |
|---|---|
| `model`, `revision` | **required.** Model id and revision / quantisation. Together `model@revision` is the stage's `model`, so part of every cache key. |
| `dim` | **required.** The encoder's output size; an answer of another size fails that posting. |
| `dtype` | `f16` (default), `f32`, `int8` (one float32 scale per vector). |
| `storeDim` | optional Matryoshka truncation **when writing** (first `storeDim` values, re-normalised). Leave it out to store the full vector and truncate when reading. |
| `normalise` | L2-normalise before storing (default true). |
| `fields` | what is embedded: posting-view fields (`title`, `company`, `location`, `excerpt`, `description`) and/or `"<stage>.<key>"` values of an upstream stage (e.g. `shape_text.text`, which adds that stage to `deps`). Non-empty ones are joined with a blank line and cut at `maxChars` (4000). Default `["title", "description"]`. A posting with no text is **skipped**, not embedded. `description` exists only in stores run with `--keep-description`; otherwise use `excerpt`. |
| `kind` | passed to the encoder (`posting`, `query`, `title`) for models that use prefixes. |
| `id`, `version` | stage id (default `embed`; one per space) and a manual version to force a re-embed. |
| `batchSize`, `timeoutMs` | machine settings, not in the key. The stage timeout is derived from the backend's when not given. |
| `backend`, `http`, `exec` | see below. |

The stage declares what it reads (`inputs` = the posting fields in `fields`), so the runner hashes only those.

## What re-embeds what

The runner's cache key (docs/STAGES.md) covers the stage id, its version, `model@revision`, the upstream stage keys and the **declared inputs**. The
stage version is `<version option>-<8 hex of the output settings>` (`dim`, `storeDim`, `dtype`, `normalise`, `kind`, `maxChars`, `space`). So:

| change | effect |
|---|---|
| `model` or `revision` | every posting is re-embedded; the old vectors are deleted in the same commit that writes the new ones |
| the title or description of one posting (a declared field) | that posting only |
| a field the stage does not declare | nothing |
| `dtype`, `dim`, `storeDim`, `normalise`, `maxChars`, `version` | every posting (the stored bytes change) |
| URL, timeouts, retries, `batchSize`, auth, argv | nothing (machine settings) |
| a posting that ends up with no text | its vector is removed (the stage skips it) |

A failed embedding (`error`, `timeout`) keeps the posting's previous vector; the next `--all` retries.

## Backends

**`http`.** `POST <url>` with `{"model", "revision", "input": [texts], "kind", ...http.extra}`. The answer is `{"data": [{"embedding", "index"?}]}` (OpenAI
style, re-ordered by `index`), `{"embeddings": [...]}` or `{"vectors": [...]}`; each vector is a list of numbers or a base64 string of little-endian
float32. `authEnv` is the **name** of an environment variable; its value goes in `Authorization: Bearer ...` (or `authHeader` / `authScheme`) and
**never** into a log line, an error message, a stored row or the URL (error text has the value replaced by `[redacted]`; a URL with credentials is
refused). Redirects are not followed (the header cannot leak to another host). 5xx, 429 and network errors are retried (`retries`, default 2, with
back-off); other 4xx fail at once. The endpoint is the operator's choice, so private and loopback addresses are allowed on purpose (a local encoder);
only public posting text is sent.

**`http` with `"format": "atlas"`** (row 2B.4): the request/response of the Atlas encoder service (its `POST /embed`
contract). `POST <url>` with exactly `{"texts": [...], "dim": <the stage dim>, "kind": "doc"|"query"}`; the stage
kind `posting` is sent as `doc` (2048-token truncation), `query`/`title` as `query` (512); `http.kind` overrides. The backend chunks each batch to at most
32 texts (`http.maxBatch`, 1..32) and `http.maxBodyBytes` (default 262,144, the service's `--max-body`; a single text over it fails permanently, lower
`maxChars`). The answer `{"vectors", "dim", "model_id", "tokens", "ms"}` must carry `model_id` equal to `http.modelId` (default: the stage's `model`) and
the requested `dim`: otherwise the batch fails, nothing is stored and nothing is retried. `dim` must be one the service serves (128, 256, 384, 512,
768). Auth as above (`authEnv`, bearer). The atlas pack's `embed_atlas` stage is a preset of this (docs/ATLAS_PACK.md). The default format is
unchanged.

**`exec`.** A persistent program (docs/STAGES.md "Persistent mode"): argv only, environment allowlist, one process for the run, restart on crash,
timeout per request with `startupMs` extra for the first one. Request `{"req", "op": "embed", "model", "revision", "kind", "dim", "texts": [...]}`,
response `{"req", "vectors": [...]}` or `{"req", "error"}`. `examples/embed/encoder.py` is a 40-line reference (sentence-transformers, copy it; it is not a
dependency). The default for standalone users is `ibm-granite/granite-embedding-107m-multilingual` (Apache-2.0), with `revision` naming the
quantisation you run. argv paths are relative to the process's working directory.

Both run inside the stage worker process, so the runner process stays small and a hung or crashing encoder fails its postings, never the run.

**systemd.** Run the stage runner with `node --max-old-space-size=32 --max-semi-space-size=1 .../jobcrawl.mjs stages run ...` (node arguments, not
`NODE_OPTIONS`): `examples/systemd/jobcrawl-stages.service` (+ `.timer`) does, and then exports the atlasdb outbox (docs/ATLAS_PACK.md).

## Storage

```
vectors (id, stage, cache_key, model, dim, dtype, blob, t)      PRIMARY KEY (stage, id, cache_key), WITHOUT ROWID, plus an index on id
```

- One current row per (posting, stage). The runner writes it in the **same checkpoint transaction** as the `stage_outputs` row and deletes older keys.
- `blob` is the full vector: `f32` = 4 x dim bytes; `f16` = 2 x dim (IEEE half, round to nearest even, error at most 2^-11 relative); `int8` = a float32
  scale then dim signed bytes (error at most half a step, max|x| / 254). The stage value in `stage_outputs` holds only `{model, dim, dtype, normalised}`.
- **Matryoshka**: `similar --dims n` (library `dims`) compares on the first `n` values, re-normalised, for models trained that way. Use `storeDim` only
  when you never want the full vector back.
- The store schema version is **unchanged** (the table is created on first use, like the stage tables): `user_version` stays 2.

**Purge and retention.** The table registers `purgeVectors` with `purgeHooks`: a takedown deletes the vectors of the purged ids in the purge
transaction (and a posting purged while a batch runs is not written by that batch). It is **not** registered with `closedTextHooks`: a vector is not
text, so `compact --closed-days` keeps the vectors of closed postings (they may still be neighbours; they cannot be turned back into the text). Only a
purge removes them. The `embed` stage declares `textOutput: false`, so its `stage_outputs` rows stay too.

## Searching

```
jobcrawl similar --data <dir> --id <posting id> [--k 10] [--stage embed] [--dims 256] [--status open|all|open,dup] [--json]
```

and the read-only MCP tool `similar_postings {id, k?, stage?, dims?, status?}` (docs/MCP.md). Both read stored vectors only: no encoder is called, no
network. The scan is brute force in JS (or, with a fresh optional sqlite-vec index, see Acceleration below), streamed in keyset pages of 500 rows (never all vectors in memory), keeping the best `k`; it compares only rows
of the same stage, model and dimension as the query posting (others are counted as `skipped_other_model`). Cost is linear in postings x dim; 10,000 x 384
f16 postings take about half a second per query (measured by `bench/embed-rss.mjs`, Windows laptop, Node 22). An id with no vector (not embedded yet, no text, purged) is an error, not an empty list.
Free-text queries need an encoder and are not part of this row.

### Acceleration (`sqlite-vec`, optional)

`jobcrawl similar` and the MCP tool `similar_postings` can use [sqlite-vec](https://github.com/asg017/sqlite-vec) when it is present. It is **never
required**: without it, or with no fresh index, the JS scan above answers, and the only difference is speed.

```
jobcrawl vec-index --data <dir> [--stage embed] [--rebuild] [--status] [--json]
jobcrawl similar   --data <dir> --id <posting id> [--accel auto|off] ...
```

* **Where the extension comes from:** `JOBCRAWL_SQLITE_VEC=<path to vec0.so / .dylib / .dll>`, else the npm package `sqlite-vec` (an
  `optionalDependencies` entry: `npm install` fetches the prebuilt binary for the platform, a failed install changes nothing), else the usual
  library folders (`/usr/local/lib`, `/usr/lib`, `~/.local/lib`, ...). `detectSqliteVec()` / `findSqliteVec()` report what was found.
* **The index is a rebuildable cache beside the store** (`<data>/vec-index.sqlite`, one vec0 table per stage, model and dimension, normalised f32).
  `store.sqlite` never loads an extension and never changes, so a store opens everywhere. `vec-index` builds it and updates it incrementally
  (new or changed vectors written, vectors gone from the store removed). The read paths (CLI `similar`, MCP) never build or write it; the MCP server
  stays read-only. A stale index (the store's count or newest vector time differs from the stamp taken at build time) is not used.
* **Same answer:** the index only chooses candidates (k plus slack, widened while the status filter leaves fewer than k). They are rescored
  exactly from the stored vectors with the scan's own cosine, so ids, order, scores and ties equal the scan's (`core/tests/vec-index.test.mjs` compares
  both on a mixed f32/f16/int8 corpus for several queries, k and status filters). The result of the CLI and `similarAuto` carries
  `accel: { used: 'sqlite-vec' | 'js', reason? }`.
* **Falls back to the scan** when the extension or the index is missing, the index is stale, the query uses Matryoshka `dims`, or `--accel off`.
* **Takedown:** `purge` deletes the sidecar (it holds copies of the vectors); rebuild with `jobcrawl vec-index`.
* **Memory:** the process stays small (peak RSS 139 MB at 1M vectors, the index pages live in the OS cache and in SQLite's page cache).

**Benchmark** (`node bench/vec-bench.mjs --n 1000000 --dim 384 --dtype f16 --queries 5 --k 10`; clustered synthetic unit vectors, 30 Nov 2026):

| | JS scan | sqlite-vec index |
|---|---|---|
| per query, 1M x 384 (f16 in the store) | 14.5 s | 1.9 s first pass, **1.5 s** warm (7.5x to 9.6x) |
| top-10 identical to the scan | | 5 of 5 queries |
| peak RSS of the process | | 139 MB |
| build from scratch / no-change update | | 64 s / 21 s |
| size on disk | store 1,102 MB | index 1,539 MB (f32) |

Machine: the NUC (Linux x64, Node 22.22, 8 cores, shared with other jobs: its load average was above 20 during the runs, so absolute times vary by
a factor of about two between runs; the ratio is the number to read). vec0 is an exact (flat) scan, so the gain is a lower constant per vector, not a
different complexity: the cost is still linear in the number of postings. A smaller reference run on a Windows laptop (20,000 x 64): 4.9x.

## Memory

The runner process streams: per batch it holds the posting views, the batch's base64 vectors and one transaction; nothing grows with the number of
postings (the JS heap after a 10,000-posting run is about 6 MB). `bench/embed-rss.mjs` measures it (`node bench/embed-rss.mjs --n 10000`): a 10k-posting
store, the fake encoder as an exec backend (f16, 384 dims), RSS sampled every 50 ms. Results are in the changelog entry; the encoder program and the
stage worker are separate processes with their own memory, by design.

## Tests

`core/tests/embed.test.mjs` with a deterministic fake encoder (`core/tests/fixtures/stages/fake-encoder*.mjs`): model change re-embeds all, text change
re-embeds one, an undeclared field re-embeds nothing, purge removes vectors, closed-days retention keeps them, KNN on a known set (mixed dtypes, other
models skipped, Matryoshka order flip, paging over more than one page), persistent child crash / restart / timeout / restart storm / broken protocol,
f16 and int8 round-trip bounds, half-float edge cases, Matryoshka truncation, the http backend against a local server (auth header, secret scrubbing,
retries, redirects, timeouts), CLI and MCP.
