# End state of the authority cut-over: runbook (2026-11-29)

Owner goal: "we want the new system to be the only system asap". Script: `bench/ops/endstate.sh`, fixture test `bench/ops/endstate.test.sh`.
Code: jobcrawl main, `routing.json` key `wide_new` (`core/route/authority.mjs`). Nothing here is armed. The coordinator arms each stage.

## What "new" means in the live cycle
The new path has no fetcher, parser or writer of its own. `crawl.mjs` fetches and parses every board with the legacy providers. For a
board routed `new`, `prepareAuthority()` applies that same answer to the board's shadow state. Then `decide()` is asked only for rows the
legacy rule is about to close (`crawl.mjs` ~887). It can agree (close) or veto (keep open, which is red in the checker). Every file is
still written by the legacy writers (`saveHistory`, `saveJd`, `writeJobMeta`, `last-new.json`, lifecycle, admission). So "default new"
changes no output unless a veto happens, and a stage C that "stops the legacy parser" has nothing to stop. Retiring the legacy
orchestration needs the phase-2 per-board runner (`core/run-board.mjs`, `core/headless/`) plus a `legacy-files` output, which the design
(section 5.3) places after 3 Dec.

## Preconditions (checked by the script before every step)
1. jobcrawl main with `wide_new` is in the crawl tree: madenetwork.de subtree pull → main → `follow-main`.
   The script greps `~/atlas/crawl/code/jobcrawl/core/route/authority.mjs`.
2. `touch ~/atlas/jcx/rolling/PAUSE`. rolling-flip and endstate both rewrite `routing.json`, and a rolling rollback would restore a pre-stage copy.
   Under `default: new` + `wide_new: eligible`, rolling-flip's work (explicit `boards: new`) is redundant.
3. No `ROLLED_BACK.flag` or `ENDSTATE_ROLLED_BACK.flag`, and no kill switch.
4. `ledger-v3.json` updated within 30 minutes (jcx-ledger.timer running). Eligibility for `wide_new: eligible` is read from it every cycle.

## Arming
Use a user unit like jcx-rolling: `Environment=TARGET=A`, `ExecStart=/bin/bash <ops>/bench/ops/endstate.sh run`, and a 10-minute timer.
Raise `TARGET` (A → B → C) by hand when you want the next stage. `endstate.sh plan` writes only `endstate/routing.after.<n>.json`.
`endstate.sh status` shows the state.

## Stages and gates
| stage | routing change | effect | gate to the next stage |
|---|---|---|---|
| A | providers whose ledger boards are ALL eligible (at least 3 boards) → `new`; `wide_new: eligible`; `ledger: <ledger-v3.json>` | Small. Those boards are mostly `new` already through `boards`. Its purpose is to exercise the wide path live with a small blast radius, and to catch boards added later. | 2 green cycles that started after the step |
| B | `default: new`; every provider still `shadow` → `new`; `legacy` pins (Prosper, Zoox) kept | Every eligible board is authoritative. Not eligible, no baseline, unreadable ledger: legacy rule per board, counted, still shadowed. | 2 green cycles. Then watch `low memory`, the cycle time and `[shadow] over budget` for a day before C. |
| C | `wide_new: baseline` | Every board with a shadow state is authoritative. Eligibility (parity against the legacy lifecycle output) no longer gates it. | done. jcx-ledger may be slowed afterwards (the coordinator's call) |

A cycle is green under `authority-check.mjs` when none of these appear:
- `kept open` > 0;
- an off, setup or commit error;
- a missing summary line while armed;
- with wide routes: no `wide routes (` part (the running code does not know `wide_new`), `provider routes refused` > 0 or `ledger unreadable` > 0.

A red cycle restores `endstate/routing.before.<stage>.json`, writes `~/atlas/jcx/ENDSTATE_ROLLED_BACK.flag`, sets the stage back and stops.

## Rollback
- One stage: automatic on red, or `cp ~/atlas/jcx/endstate/routing.before.<stage>.json ~/atlas/jcx/routing.json`.
- Everything this script did: `endstate.sh rollback` (restores `routing.before.A.json`).
- Everything at once, every board back to legacy: `"kill_switch": true` in routing.json, or `JOBCRAWL_ROUTE_KILL=1` in made-cycle.service.
  Outputs stay identical either way: the new path only vetoes closes. Tested in `core/tests/authority.test.mjs` (wide: kill switch by file and by env, rollback).

## What stays legacy after C (needs new code, after 3 Dec)
- Fetch and parse: `crawl.mjs` with `providers*.mjs`.
- Triage: filters, probation, crosslist, junk gate.
- Admission (`admission.mjs`, reads `lifecycle/state.json`).
- Liveness guard, lifecycle K-miss, the 3-day sweep for extra and dup rows.
- Every writer: `scan-history.tsv`, `jd/`, `catalog.json` (`catalog.mjs`), `last-new.json`, `lifecycle/`, `crawl-state.json`, health.
- The migration machinery itself reads legacy outputs:
  - `ledger-shadow` reads `lifecycle/state.json`;
  - `parity.mjs` and `baseline.mjs` read `scan-history.tsv`;
  - `jcx-resolve-shadow` reads the legacy rows.

The design's deletion criteria (section 0.1: 14 days all `new`, no kill-switch use, no shim importer, a rerun rollback drill) cannot be met
until a new-path writer exists.
