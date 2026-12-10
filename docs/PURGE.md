# Takedown, retention and compaction (row 2B.5)

SQLite store only (`--store sqlite`). Nothing here runs by itself: every command is explicit and retention is **off by default**.

## `jobcrawl purge`

```
jobcrawl purge --data <dir> (--url <url> | --id <id> | --board <name>) [--reason <text>] [--dry-run] [--json]
```

One `BEGIN IMMEDIATE` transaction removes the posting (or every posting of a board) from every place the store keeps it:

| Place | What happens |
| :-- | :-- |
| `postings`, `posting_text` | rows deleted (all boards that list the id) |
| `ids`, `id_alias` | rows deleted |
| `events` | the rows stay (event ids and per-board seq stay gapless), their content is replaced by a bare `{op: "purged", id}` marker |
| resolver tables (`resolver_members`, `resolver_groups`, `resolved`) | rows of the id deleted; groups that were a duplicate of it are reset and recomputed by the next resolver run |
| search index (MCP `search_postings`) | built from the tables above and rebuilt when the last event_id moves; the purge appends an event, so the next search no longer finds it |
| `stage_outputs` (enrichment stages, docs/STAGES.md) | rows of the id deleted by the stage purge hook (registered by `core/stages/outputs.mjs`, which the store always loads); a stage batch that was computing while the purge ran does not write them back |
| snapshots / NDJSON / JSON Feed / RSS | regenerated from the tables, so the posting is gone from `--from delta` and `--from resolved` |
| lineage outbox (`jobcrawl outbox`, docs/PACKS.md) | the outbox purge hook drops the posting's sent state and queues a delete by hash (`outbox_deletes`, no id or text); the next `outbox run` rewrites that sink's files still in its folder without the posting's rows and appends `{op: "delete", posting_id_sha256}` |

It then records a **tombstone** and a **delta event**:

- Tombstone (table `purged`): sha256 of the id, of every URL key the posting was known by, and (for `--board`) of the board name, plus time and
  `--reason`. No title, URL or text. The reason is stored in clear and shown by `store.tombstones()`: write a ticket reference, never personal data.
- Event: one `{op: "purged", id, board}` delta event per posting with a fresh `event_id` (and the board's next `seq`). A consumer with a bookmark
  reads it with `jobcrawl feed --consumer <name>`; the NDJSON output carries it as a row with `op: "purged"` and empty content. JSON Feed and RSS
  cannot express a removal, so those formats omit it (a consumer that needs removals reads the NDJSON delta). The resolved stream has no removal
  record: its rows for the id are deleted, and its consumers resync from `snapshot --from resolved`.

A later crawl that lists a tombstoned URL (or any posting of a purged board) is **suppressed**: `runBoardOn` drops the item before it is applied
and reports `suppressed: <n>`. `jobcrawl run --allow-readmit` lifts the tombstones it meets and admits them again.

`--dry-run` reports what would be removed and writes nothing. An unknown URL is still tombstoned. A crawl in flight on the same board has its commit
refused (stale writer) and re-reads at the next run; nothing is written for the purged posting.

**Not covered by the store**: files you rendered with `--out`, the `<data>/cache` HTTP cache, backups, and the legacy crawl's own files. Regenerate or
delete those yourself after a takedown.

### Vector stores (row 2B.2; docs/EMBED.md)

`core/state/retention.mjs` exports `purgeHooks`, an array of `({ db, ids, boards }) => void` called inside the purge transaction with the purged ids.
The `vectors` table (`core/stages/vectors.mjs`, created by the first stage run) registers `purgeVectors` there: it deletes every vector of the purged ids
(idempotent; a throw rolls the whole purge back), so a takedown removes the posting from `jobcrawl similar` and the `similar_postings` MCP tool at the
same moment as from every other output. A posting purged while an embed batch is running is not written by that batch's commit (the runner checks the
resolver and the tombstones inside the commit). Vectors are not text: `compact --closed-days` deliberately keeps them (see the retention section).

## Retention and `jobcrawl compact`

```
jobcrawl compact --data <dir> [--profile <dir>] [--closed-days <n>] [--events-days <n>] [--vacuum auto|incremental|full|none] [--dry-run] [--json]
```

Settings come from `profile.json` or the flags (flags win); unset means off:

```json
{ "retention": { "closed_days": 90, "events_days": 365 } }
```

- `closed_days`: the text (`posting_text`, the excerpt/description copies inside event and resolver bodies, and text-bearing stage outputs, docs/STAGES.md) of postings that closed more than N
  days ago is dropped. Title, URL, location, dates and status stay. A posting that is open on another board keeps its text. A reappearing posting
  gets its text again at its next read.
- `events_days`: events older than N days are removed. The highest removed `event_id` is the store's **events floor** (`store_meta`), the baseline
  epoch: state (postings, boards, ids) is unaffected. A bookmark below the floor, `--after` below it, `--after 0` on a compacted store or a `since`
  seq below a board's floor now fails with `BOOKMARK_EXPIRED` ("bookmark expired ... resync", CLI exit 4, MCP `get_delta` error with
  `expired: true`) instead of silently skipping events. Resync: `jobcrawl snapshot`, then `jobcrawl bookmark set --event-id <header event_id>`.
  The resolver's bookmark is never compacted past. `maxEventId()` and the snapshot header never go below the floor.
- Vacuum: new stores are created with `auto_vacuum=INCREMENTAL`, so `compact` runs `PRAGMA incremental_vacuum`; an older store gets a full
  `VACUUM` (needs free disk about the size of the database). `--vacuum none` skips it. A WAL checkpoint (TRUNCATE) follows when no reader blocks it.
- The report lists the closed texts dropped, events compacted, the floor, the consumers whose bookmarks are now expired, and bytes before/after
  (database plus WAL).

Safe beside readers: writes are `BEGIN IMMEDIATE` transactions of at most 20,000 event rows each (the floor is published in the first one), readers
keep their WAL snapshot, and the connection has `busy_timeout`.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:cdfea8b7629891e9ea3354d4a464261d45261a93646620f16174a1f2e8ea603d -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:ff9acc33e83a852521fb472ea9bcb4db09fc13d3d6395894c2eaf8b7a88f2c26 -->

Each committed text-removal batch advances a store generation so a running MCP search index rebuilds before the next search.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

## Schema

`PRAGMA user_version` 2 (a v1 store is upgraded on open): tables `purged`, `store_meta`; index `events_id`; `delta/v1` gains the op `purged`. An older
jobcrawl refuses a v2 store ("schema version 2 is newer"), so it can never write a tombstoned posting back.
