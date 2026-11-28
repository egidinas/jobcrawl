# Packs (row 2B.4)

A **pack** is a versioned bundle of stage code and reference data (design §3.12): a folder or a `.tar.gz` with `pack.json` at its root and
nothing else but the files `pack.json` lists. A consumer installs a pack only when its own lock file pins the pack's digest, and the stage runner
refuses a stage whose pack is not installed and verified. Nothing here runs by default. `packs/atlas/` is the first pack (docs/ATLAS_PACK.md).

## Format

```jsonc
{ "pack": 1, "name": "atlas", "version": "0.1.1",
  "description": "...", "licence": "...", "attribution": "...",          // licence and attribution are required; `packs list` shows them
  "source_url": "...", "built_by": "...", "stage_api": 1,
  "stages": {
    "board_function": { "module": "stages/board-function.mjs" },        // a JS stage factory shipped in the pack
    "embed_atlas":    { "use": "embed", "options": { ... } } },          // a built-in stage with preset options
  "sinks": { "atlasdb": { "schema": "...", "stages": [...], "vectors": true } },   // presets for `jobcrawl outbox` (below)
  "files": [ { "path": "data/functions.json", "sha256": "936f...", "bytes": 19719 }, ... ] }
```

- **Digest**: `sha256:` + sha256 of the `pack.json` **bytes**. `pack.json` lists the sha256 and size of every other file, so the digest covers
  the whole pack, and it is the same whether the pack travels as a folder or a tarball (tarball bytes can differ with gzip settings; the digest
  cannot). `jobcrawl packs digest <dir|tar.gz>` prints it after checking every file.
- **Files**: paths are relative, `/`-separated, `[A-Za-z0-9._/+-]`, no `.` or `..` segment. A file that is not listed, a listed file that is
  missing or differs, a link, or anything but a regular file is a refusal.
- **Tarballs** (`core/packs/tar.mjs`, no dependency): regular files and folders only; links, devices, absolute paths, `..`, duplicates and bad
  header checksums are refused; a single shared top-level folder is stripped. `jobcrawl packs build` writes deterministic tarballs (sorted, mode
  0644, mtime 0).
- **Line endings**: the repo marks `packs/**` as `-text` in `.gitattributes`, so a Windows checkout (or the madenetwork.de subtree) does not
  turn LF into CRLF and break every hash.

## The pin (lock file)

The pin lives with the **consumer**, never inside the pack (a pack cannot vouch for itself; review item 7):

```json
{ "lock": 1, "packs": { "atlas@0.1.1": "sha256:a5d016e5...e13c" } }
```

`packs.lock.json` beside `profile.json` (`--profile`), or beside the stages file, or `--lock <file>`. `examples/atlas/packs.lock.json` pins the
atlas pack of this repo (a test keeps it in step).

## Commands

```
jobcrawl packs build <src dir> [--out <name-version.tar.gz>]     rewrite pack.json "files" (sha256 + size of every file), print the digest
jobcrawl packs digest <dir|tar.gz>                               check every file, print name@version and the digest
jobcrawl packs install <dir|tar.gz> --data <dir> (--profile <dir> | --lock <file>) [--pin]
jobcrawl packs verify [<name@version> ...] --data <dir> (--profile <dir> | --lock <file>)      exit 0 all ok, 2 otherwise
jobcrawl packs list --data <dir> (--profile <dir> | --lock <file>)
```

- **install** copies the pack to `<data>/packs/<name>/<version>/`, only when the lock pins `name@version` to the pack's digest. Without a pin it
  refuses and prints the digest: compare it with the publisher's, then add the pin by hand or re-run with `--pin` (an explicit trust decision:
  it writes a **missing** pin and never changes an existing one). A different pin, a bad file or an installed copy with other content is refused.
  A pack is immutable per `name@version`: a changed pack needs a new version.
- **verify** re-hashes every installed file against the installed `pack.json`, and that against the pin.
- Library: `core/packs/pack.mjs` (`readPack`, `buildPack`, `installPack`, `verifyInstalled`, `listPacks`, `readLock`, `pin`), `core/packs/tar.mjs`.

## Stages from packs

```json
{ "stages": [ { "pack": "atlas@0.1.1", "stage": "board_function" },
              { "pack": "atlas@0.1.1", "stage": "embed_atlas", "options": { "http": { "url": "http://127.0.0.1:8791/embed" } } } ] }
```

- **The gate.** Before any code of a pack is imported, the loader (`core/stages/load.mjs`, inside the stage worker) verifies the pack: pinned in
  the lock, installed, digest equal to the pin, every file re-hashed. It does so on **every run**, not only at install. A stage of any kind
  that declares `packs: ["name@version"]` (a module or exec stage reading a data pack) is checked the same way, and the runner checks the
  declared packs of every loaded stage once more in its own process.
- **Refused.** A stage whose pack does not verify, and every stage that depends on it, is left out of the run: logged as `[stages]
  stage-refused: <id>: <reason>`, listed under `refused` in the result, CLI exit 2. The other stages run. The stream cursor does **not** move,
  so the refused stages see the same postings once their pack is installed (the others are cache hits then).
- **Module stages** are called as `factory(options, { packDir, pack: { name, version, digest } })` and read their data from `packDir`. The pack's
  `name@version` is added to the stage's `packs`, so it is part of the stage's cache key: a new pack version re-runs that stage (and its
  dependents), nothing else. The stage id must equal the manifest key (or `options.id`).
- **`use` presets** (a built-in stage with the pack's options, merged key by key under the ref's `options`) do **not** carry the pack in their
  key: their output is fully described by their options (model, revision, dim ...), and a new pack version must not re-embed every posting.
- `jobcrawl stages list` shows `from atlas@0.1.1` beside a pack stage, `REFUSED <reason>` for a refused one.

The design (§3.10) said a missing pack makes a stage "skip and log; it never fails the run". This row changed that on purpose (docs/ATLAS_PACK.md):
the run goes on (the other stages run) but the refusal is visible (exit 2, cursor held), so a missing or tampered pack is never mistaken for "no output".

## Sinks: the lineage outbox

`jobcrawl outbox run` exports **committed** stage values (and their vectors) of added or changed postings as NDJSON files; `core/stages/outbox.mjs`.
It reads what the runner committed (`stage_outputs` ok rows, `vectors`), never a stage's `run()`, so nothing a crash or a purge undid is exported.

```
jobcrawl outbox run --data <dir> --dir <out> (--name <sink> --stages <id>[,<id>] [--no-vectors] | --pack <name@version> --sink <name>) [--max-rows <n>] [--json]
jobcrawl outbox status --data <dir> --name <sink>
```

- **Only added or changed.** Per sink, `outbox_emitted (sink, id, part, key)` holds the last key sent per posting and part: `_posting` (sha256 of
  the posting's public fields and status) and each stage (its cache key). A run sends a part only when its key differs, so an unchanged posting
  sends nothing and a version bump of one stage sends that stage's values only.
- **Rows** (one JSON line each; `schema`, `sink`, `row_id`, `source: "jobcrawl"`, `emitted_at` on every row):
  - `{op: "posting", posting_id, key, posting: {url, title, company, location, first_seen, status, boards, content_hash}}`: no excerpt or description.
  - `{op: "value", posting_id, stage, provenance: "<id>@<version>", cache_key, basis, generation, held_out: null, value: {v, conf?, evidence?}, t, vector?: {model, dim, dtype, b64}}`.
    `generation` is 0 for declared and derived values, 1 for `model:` values; `held_out` is always `null`: the importer decides it (the split is atlasdb's).
  - `{op: "delete", posting_id_sha256}` for a purged posting (the tombstone hash `sha256("id:" + id)`).
  - `{op: "delete", posting_id_sha256, stage, cache_key}` retracts one value: the stage later **skipped** the posting (embed with no text left,
    its vector removed by the runner), so the value sent under `cache_key` is no longer current. Sent once (the part is marked
    `retracted:<skipped key>`); a later ok value of that stage is sent as new.
- **At least once.** A run writes files `<sink>-<UTC time, ms>-<pid>-<n>.ndjson` of about 5,000 rows each (`fileRows`): each is written as `.part`,
  fsynced, renamed, then its sent keys are committed (one transaction, under a lease `stages:outbox:<sink>`), so memory stays bounded whatever the
  store size (`bench/outbox-rss.mjs` measures it under the unit's heap flags). `--max-rows` (100,000) caps a run; the rest waits for the next.
  A crash between a rename and its commit sends those rows again: dedupe on `row_id` (sha256 of sink, id, part, key). A run never reuses an existing file name; a stale `.part` of the same sink is removed.
- **Purge.** The outbox registers a purge hook: a takedown moves the posting's sent state into `outbox_deletes` (the hash only; no id or text
  stays). The next run rewrites this sink's files still in `--dir` without that posting's rows, then appends the delete row. Files a consumer
  already moved elsewhere are the consumer's to purge, on the delete row.
- **Pack presets.** `--pack atlas@0.1.1 --sink atlasdb` verifies the pack and takes `stages`, `schema` and `vectors` from its `sinks.atlasdb`;
  `--name`, `--stages` and `--no-vectors` override them.
- Tables are created on first use: the store's `user_version` stays 2.
