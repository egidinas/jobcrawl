# The atlas pack (row 2B.4)

`packs/atlas/` is the MADE Atlas deployment as a [pack](PACKS.md) (design §3.11): the board's 57 display functions and their title model, the
made-ext classification extensions, the Atlas encoder endpoint preset and the atlasdb outbox sink. The core holds no MADE taxonomy; it lives here
(review item 4: "move MADE's 57 functions and made-ext from core to the atlas pack"): the core stages carry none of it; the generic Python
`jobcrawl/classify/functions.py` (which reads a profile's functions file) is unchanged. Nothing runs by default, and nothing here writes to a live
atlasdb or changes madenetwork.de serving.

```
packs/atlas/
  pack.json                          name atlas, version 0.1.0, stages, sinks, files (sha256 each)
  stages/board-function.mjs          the board_function stage
  data/functions.json                the 57 functions in 16 families (madenetwork.de jobcrawl-profile/functions.json, sha256 936f1232...)
  data/function-title-model.json     the title-word part of the board's function model (source function-model.json, sha256 a9812f37...)
  data/made-ext/made-{occ,act,domain}.ttl    made-ext 0.1.0 as published at madenetwork.de/atlas/taxonomy/
```

Install (the example lock pins this repo's pack):

```sh
cp examples/atlas/packs.lock.json  ~/jobcrawl/profile/packs.lock.json
jobcrawl packs install packs/atlas --data ~/jobcrawl/data --profile ~/jobcrawl/profile
jobcrawl stages run --data ~/jobcrawl/data --profile ~/jobcrawl/profile --stages examples/atlas/stages.json
jobcrawl outbox run --data ~/jobcrawl/data --profile ~/jobcrawl/profile --pack atlas@0.1.0 --sink atlasdb --dir ~/jobcrawl/outbox/atlasdb
```

## `board_function`

The board's display function from the posting title: value `{ fn, fn2, conf, family }` (`fn2` = a second function for hybrid roles or `""`,
`conf` 0-100), provenance `board_function@1`, basis `model:made-fn-title@a9812f37` (a fitted model, run deterministically). Inputs: `title`,
`company`. The pack is in its cache key, so a new pack version re-runs it.

- **What it is.** A port of the **title-only** path of the board's function model, `jobcrawl/classify/functions.py` `assign` with no vector:
  title words and word pairs (gender tags, reference numbers and the employer's own name removed), smoothed word log-odds per function plus the
  function prior, a second function when it is at least half as likely and above 0.2, confidence capped at 59 (a title-only verdict). It is the
  path the board takes for every role without a published assignment (the board's serving code vendors the same title path).
- **What it is not.** The vector path of `functions.py` (centroids on the old map vectors, seniority directions removed) and the published
  assignment files (`role-functions*.json`) are **not** ported: they need vectors of another space and per-role snapshots. Where the board shows a
  published or vector verdict, this stage can differ.
- **Same outputs as today.** `scripts/packs/atlas_golden.py` runs the Python reference (`functions.assign`, the full model file) over public
  postings (title and company of madenetwork.de's public feed) and writes `core/tests/fixtures/packs/atlas/board-function.golden.jsonl`
  (120 rows: umlauts, gender tags, the employer inside the title, `(workday)`-style company suffixes, numbers, hybrids, low confidence). The
  test requires exact agreement on function, second function and confidence. Measured locally on 2026-11-28: **53,344 of 53,344** titles of
  the catalogue copy agree exactly; the committed rows were drawn from a 5,000-posting run (the generator's default `--compare 5000`). The
  script also checks that the reduced model in the pack gives the same verdicts as the full file (5,000 of 5,000).
- **Parity details** (`stages/board-function.mjs`): Python's Unicode `\b`, `\d` and `\w` by explicit `\p{L}\p{N}_` lookarounds; numpy 2 float32
  arithmetic (`Math.fround` at every step, the word term in float64 as NEP 50 promotes a numpy float64 scalar), numpy's pairwise float32 sum,
  round half to even; ties go to the lowest function index.

## `embed_atlas`

A preset of the built-in `embed` stage (docs/EMBED.md) for the Atlas encoder service (`POST /embed`, at most 32 texts, bearer key optional):

| option | preset | note |
|---|---|---|
| `model`, `revision` | `atlas_v3`, `v3c` | `model` is also the expected `model_id` of the answer; set both to the deployed service (`--model-id`) |
| `dim`, `dtype` | 768, f16 | the full vector; Matryoshka 256 at query time (`similar --dims 256`) |
| `kind` | `posting` | sent as `"kind": "doc"` (the service truncates at 2048 tokens; anything else is a query, 512 tokens) |
| `fields` | `title`, `description` | the store needs `--keep-description`, else only titles are embedded |
| `http.format` | `atlas` | `POST {texts, dim, kind}`, at most 32 texts and 256 KiB per request, `model_id` and `dim` checked |
| `http.url` | `http://127.0.0.1:8791/embed` | the service default; override in the stages file |
| `timeoutMs` | derived | per batch: the request timeout x (retries + 1) x the requests a batch can need (32 texts each, and a split when 32 long multibyte texts pass 256 KiB) |

Profile options merge over the preset key by key (`{"http": {"url": ...}}` keeps `format`). The pack is **not** in this stage's cache key: a new
pack version does not re-embed anything unless the options change. A bearer key, if the service checks one, goes in an environment variable named
by `http.authEnv` (never in a file). The one-space rule holds: a different model or revision is a new `model@revision`, every posting is
re-embedded, vectors are never mixed.

## The atlasdb sink

`sinks.atlasdb` is a preset of the lineage outbox (docs/PACKS.md "Sinks"): stages `board_function` and `embed_atlas`, vectors on, row schema
`atlasdb-outbox/1`. It writes NDJSON files for an atlasdb importer and **never touches atlasdb itself**. Every row carries posting id,
`stage@version`, cache key, basis and generation; only added or changed parts are sent; deletes arrive for purged postings; delivery is at least
once (dedupe on `row_id`). The importer on the atlasdb side (not part of this row) decides `held_out` and the generation cap.

## made-ext

`data/made-ext/` holds the MADE classification extensions 0.1.0 (occupations below ESCO v1.2.1, activities below NACE Rev. 2.1, the domain axis)
as published at `madenetwork.de/atlas/taxonomy/`. They are data only in 0.1.0: no stage reads them yet (the `skills_occ` and `taxonomy` stages of
§3.10 will). The function-to-ESCO crosswalk (`function_esco_map.tsv`) is not published yet and is not in the pack.

## systemd

`examples/systemd/jobcrawl-stages.service` (+ `.timer`) runs `stages run` and then the atlasdb outbox, every 15 minutes. The runner gets
`--max-old-space-size=32 --max-semi-space-size=1` as **node arguments** (row 2B.2 RSS finding), never as `NODE_OPTIONS`, which the stage worker and
the encoder or exec programs would inherit.
