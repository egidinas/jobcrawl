# Running jobcrawl headless

`jobcrawl run` is the unattended command of the new per-board path: no prompts, no UI, no AI in the loop. It reads every board that the
routing sends to `shadow` or `new`, commits each board's deltas to its own store, and can be stopped and restarted at any time.
The live crawl (`crawler/run.mjs`) is not touched by any of this.

```sh
jobcrawl run --profile ./my-board --data /var/lib/jobcrawl --routing routing.json --max-minutes 10 --log-format json
```

Configuration is flags or environment: `JOBCRAWL_PROFILE`, `JOBCRAWL_DATA`, `JOBCRAWL_ROUTING`, `JOBCRAWL_LOG_DIR`, `JOBCRAWL_LOG_FORMAT`
(a flag wins over the variable). A board routed `legacy` (the default, and always when `JOBCRAWL_ROUTE_KILL=1`) is not read.
The data folder must not be a legacy crawl folder (`scan-history.tsv`, `crawl-state.json`).

## Never prompts

`jobcrawl` has no interactive path. A command that lacks a required input fails with exit 2 and names the flag
(`--profile <dir> (or JOBCRAWL_PROFILE) is required`). A closed or absent stdin changes nothing. `--help`, `help` and a call with no
arguments print the usage and exit 0 before any network or file work.

## Exit codes

| code | meaning |
|---|---|
| 0 | ok (also: nothing was due, or the `--max-minutes` budget ended the run and the cycle stays open) |
| 1 | some boards failed (per board in the log and in `run-state.json`) |
| 2 | usage or config error |
| 3 | lock held by another run (`run.lock`, or a board lease for `crawl`/`import`) |
| 4 | state store error (unreadable store, disk full, SQLite lease database or `store.sqlite` busy/locked, wrong `--store` for the folder) |
| 5 | `--strict` health alert (`zero-jobs`, `board-stale`, no boards routed) |
| 130 | interrupted by SIGINT, state consistent |
| 143 | terminated by SIGTERM, state consistent |

With several conditions at once the first row of this order wins: 4, 143/130, 1, 5. In systemd units list `143 130` (and for a
timer-started oneshot `1`) under `SuccessExitStatus=`.

## Stop, restart, resume

- **SIGTERM / SIGINT** stop the run gracefully: the requests in flight are aborted, the board in flight is discarded (its store is not
  touched, so no half-applied read), the lock is released, and the process exits 143 (130). A second signal exits at once.
- **Progress** is kept in `<data>/run-state.json` (replaced atomically after every board). The next `run` continues the open cycle with the
  boards not yet done (`"resumed": true` in the result and the `cycle-start` log line); a finished cycle is followed by a new one.
- **`--max-minutes N`**: no new board starts after N minutes; the cycle stays open and the next start continues it (exit 0).
- **`--every-min N`**: do nothing (exit 0, `not-due` in the log) while the last complete cycle ended less than N minutes ago.
  Together with a 10-minute timer this gives "one cycle per hour, resumed in slices".
- **Locks.** One `run.lock` per data folder (pid, host, expiry; renewed after every board). A dead pid on the same host or an expired lock
  is taken over, a live one gives exit 3. Per-board leases (`leases.sqlite`) still guard each board against another process.
- `--daemon [--interval-min N]` keeps one process looping: a cycle, then a sleep of N minutes (default 60), until a signal arrives.

## Logs

JSON lines, one object per line, flushed per line: `{"t":"2026-11-28T08:00:00.000Z","level":"info","event":"board","board":"Stripe","ok":true,"cls":"ok","ms":812,"open":143,...}`.

- `--log-format json|text` (default `text` on a terminal, `json` otherwise); `--log-file <file>` or `JOBCRAWL_LOG_DIR` (writes
  `<dir>/jobcrawl.jsonl`, and then nothing goes to stderr). Without a file the log goes to **stderr**; stdout stays free.
- `--json` prints one result object on stdout (`{"code":0,"cycle":...,"done":12,"failed":0,...}`) and nothing else.
- Events: `start`, `cycle-start`, `board`, `board-skipped`, `board-discarded`, `budget-hit`, `store-error`, `health-alert`, `signal`,
  `cycle-end`, `daemon-cycle`, `metrics-listening`, `lock-held`, `not-due`, `fatal`, `exit`, and with alerts configured `alert`, `alert-delivery-failed`,
  `alert-flag-cleared`. A failed `board` line carries `error` (the first 200 characters).

## `run --due`: short processes, one cadence per board (row 2A.1)

`jobcrawl run --due --store sqlite [--max-boards N] [--max-minutes N] [--board-minutes N] [--concurrency 4] [--per-host 1] [--isolate worker] [--now <iso>]`
runs only the boards that are due and exits, for cron or systemd timers. No `run.lock`: several `--due` processes on one data folder
coexist; a board lease keeps two of them off one board, and the store's host slots, cooldowns and breaker give them ONE budget per host.

- **Due:** `board_cadence` row per board (`next_due`, `last_ok`, `failures`, `last_cls`). A board without a row is due at once. Order: oldest `next_due`, then name. `--now` fixes the clock (deterministic selection).
- **Interval:** `interval_hours` of the board entry, else `--default-interval-hours` (24); clamped to 15 min .. 48 h. After a failure: 15 min x 2^(n-1), capped at 48 h (also after a timeout), and never earlier than the host cooldown.
- **Budget:** `--board-minutes` or the entry's `timeout_ms`. At the budget the board's requests are aborted through `ctx.signal`; a source that ignores the signal is cut at budget + 2 s and its result discarded. The board is marked (`TIMEOUT_TLS`, logged as `board-timeout`) and the run goes on. `--isolate worker` reads each board in a worker thread that is terminated at the budget (stops a catastrophic regex that blocks the event loop).
- **Host slots:** `--per-host` slots per host in the store (a crashed holder blocks for at most its ttl). A busy host is waited for up to 60 s, then the board is deferred (not a failure).
- **Cooldown:** a 429 (or 503) answer sets the host cooldown from `Retry-After` (else 30 s / 10 s, cap 1 h); boards on that host are deferred to its end.
- **Breaker:** per host (5 failures in 10 min) and per provider (10): open for 15 min, then half-open (one probe, host limit 1), closed by a success. Only host-health classes count (timeout/TLS, WAF, 5xx, DNS).
- Exit: 0 ok or nothing due, 1 some due board failed (deferrals are not failures), 4 store error, 130/143 interrupted (the board in flight gets no cadence row). A daemon stays reserved for the day every routed source honours `ctx.signal`.

## Health and metrics (opt-in)

`--metrics [host]:port` starts a read-only HTTP endpoint. Without a host it binds **127.0.0.1**; a host such as `0.0.0.0` must be written out.
Only `GET /health` and `GET /metrics` exist.

- `/health` returns `health/v1` JSON: `status` (`ok`, `degraded` when a board of the cycle failed, `stopping` with HTTP 503 during shutdown),
  pid, uptime, the cycle (`id`, `status`, `total`, `done`, `failed`, `failedBoards`) and the end of the last complete cycle.
- `/metrics` returns Prometheus text: `jobcrawl_up`, `jobcrawl_board_runs_total{source,cls}`, `jobcrawl_postings_open`,
  `jobcrawl_cycle_boards{state}`, `jobcrawl_last_cycle_timestamp_seconds`, `jobcrawl_board_next_due_seconds` (daemon),
  `jobcrawl_ai_tokens_total` (always 0 until an AI hook exists). `jobcrawl_bytes_total` is not exported yet: the readers do not count bytes.

In a oneshot run the endpoint lives only while the run does; use the daemon (or the log) for scraping.

## `--strict`

A complete cycle exits 5 when a board that had open postings now reads zero (`zero-jobs`), when a failing board has had no good read for
`--stale-hours` (default 48; `board-stale`), or when no board is routed at all.

## Alerts

`run` can tell an operator when it needs a look: a webhook, a program, or a flag file. Configure them in `profile.json` under `"alerts"`, or in a
JSON file named by `--alerts <file>` (or `JOBCRAWL_ALERTS`; the file wins). Without the key nothing changes.

```json
"alerts": {
  "on": ["run-failed", "breaker-open", "guard-refusals"],
  "failed_share": 0.5, "min_boards": 3, "refusals": 5, "timeout_ms": 10000,
  "webhook": { "url": "https://hooks.example/jobcrawl", "headers": { "authorization": "Bearer ..." } },
  "exec": { "argv": ["/usr/local/bin/notify", "--channel", "ops"] },
  "flag_file": "/var/lib/jobcrawl/ALERT.flag"
}
```

| condition | fires when | payload fields |
|---|---|---|
| `run-failed` | a `fatal` error, a store error (exit 4), or a finished cycle (or `--due` pass) in which at least `failed_share` of the boards that ran failed and at least `min_boards` ran. A few failing boards (dead careers pages) are normal and do not alert | `reason` (`fatal`, `store-error`, `exit-4`, `boards-failed`), `ran`, `failed`, `share`, `boards`, `error` |
| `breaker-open` | a circuit breaker of `run --due` opened (a host or a provider stopped being asked) | `key`, `until`, `failures` |
| `guard-refusals` | at least `refusals` board reads of this run were refused by the egress guard (non-public address, loopback name, more than 10 redirects, ...). A spike points to a resolver or configuration problem | `count`, `threshold`, `boards`, `sample` |

Each condition fires at most once per run (a breaker once per key). Every alert is a JSON object `{"schema":"jobcrawl-alert/v1","event","at","host","data","profile",...}`:

- **webhook**: `POST` with `content-type: application/json`, a timeout of `timeout_ms`, redirects are not followed. It is the operator's own endpoint, so a
  local or private address is allowed (the egress guard does not apply to it). Any answer of 300 or more counts as failed.
- **exec**: `argv` is a list, run without a shell (`argv[0]` is the program), so no quoting or injection question arises. The alert JSON is on stdin and in
  `JOBCRAWL_ALERT_JSON`; `JOBCRAWL_ALERT_EVENT` holds the condition. A program that does not exit within `timeout_ms` is stopped.
- **flag_file**: the alert JSON, replaced atomically. A later run that finishes a cycle without any alert removes it, so the file means "the last run needed a look".

A failing action is logged (`alert-delivery-failed`) and never changes the run's exit code. `--alerts` or `alerts` with a bad shape exits 2 before any work.

## systemd

Examples in `examples/systemd/`:

- `jobcrawl.service`: the daemon (`Restart=on-failure`, `KillSignal=SIGTERM`, `TimeoutStopSec=60`, `MemoryMax=512M`, 143 counts as a clean stop).
  `systemctl --user enable --now jobcrawl.service`.
- `jobcrawl-due.service` + `jobcrawl-due.timer`: a oneshot slice every 10 minutes (`run --max-minutes 10 --every-min 55`) for hosts without a daemon.
  `systemctl --user enable --now jobcrawl-due.timer`.
- `jobcrawl-stages.service` + `jobcrawl-stages.timer`: the enrichment stages (docs/STAGES.md) and then the atlasdb outbox (docs/ATLAS_PACK.md) every
  15 minutes. ExecStart passes `--max-old-space-size=32 --max-semi-space-size=1` to node as arguments (row 2B.2: +25 MB RSS instead of +54 MB), never
  through `NODE_OPTIONS`, which the stage worker and the encoder or exec programs would inherit. Exit 2 (a pack stage refused) fails the unit.

Edit the three paths (`JOBCRAWL_PROFILE`, `JOBCRAWL_DATA`, `JOBCRAWL_ROUTING`) first. Run `jobcrawl doctor --profile ... --data ... --routing ... --strict` once to check the setup.

## Limits of this release

- Only the new per-board path is run; it does not replace the legacy crawl, and a live read needs the board routed `shadow` or `new`.
- No Dockerfile or per-board schedules yet (a container image is out of scope for 1.0). Alerts are described above; the exit code, `--strict` and the log stay the primary interface.
- `--replay <recording>` runs from a recording instead of the network (tests, dry runs).
