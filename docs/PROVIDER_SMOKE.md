# Provider smoke

A nightly live read of **one public board per provider** (R2 of the 1.0 roadmap), so a provider that stops working is seen the next morning
and not when its employers go quiet.

```
jobcrawl smoke --providers all --one-board --out <dir> [--boards crawler/smoke-boards.json] [--fail-on-degraded]
```

* **Boards**: `crawler/smoke-boards.json` (schema `jobcrawl-smoke-boards-v1`), `boards[<provider>] = { board: <companies-file entry>, fallback?: <entry> }`.
  The curated board of each provider is a known-good one, recorded by `scripts/record_provider_fixtures.mjs` (the same board its fixture tape
  comes from). The fallback is read only when the first board fails, so one closed employer does not demote a provider. A provider without a
  board is `no-board` (it never counts as healthy).
* **Polite**: robots.txt strict (every request), the crawler's User-Agent, no credentials, one request a second across the whole run
  (`core/fetch/pace.mjs`), one board per provider, no retry storm (connect errors are not retried). A run is about 10 minutes for 127 providers.
* **A pass** is a clean read with at least one posting (an empty board is `EMPTY`, a failure class like the crawl's: `WAF`, `PARSE`, `HTTP_5XX`, ...).
* **Status** (`<dir>/status.json`, schema `jobcrawl-provider-status-v1`; history of the last 30 runs per provider; each run also in `<dir>/runs/<stamp>.json`):

  | status | meaning | moves |
  | --- | --- | --- |
  | healthy | reads postings | one failure: flaky |
  | flaky | failed since it was healthy, or recovering | 3 passes in a row: healthy; 3 failures in a row: degraded |
  | degraded | 3 failures in a row | one pass: flaky |
  | no-board | no board in the list | |

  A new provider is healthy after its first pass. `--fail-on-degraded` exits 6 when any provider is degraded (default exit 0, so the unit
  does not fail for a provider the vendor broke).
* **Fixtures** are the offline counterpart: `crawler/tests/provider-fixtures.test.mjs`; the table of both is [PROVIDERS.md](PROVIDERS.md).

## Running it nightly (systemd --user)

Units: `examples/systemd/jcx-provider-smoke.service` and `.timer` (03:30, `Persistent=true`). The code runs from a checkout at a **named commit**,
never from hand-copied files:

```sh
sha=<commit>; d=~/atlas/jcx/smoke-${sha:0:7}
git clone --no-checkout https://github.com/egidinas/jobcrawl.git "$d"
git -C "$d" fetch origin "$sha" && git -C "$d" checkout --detach "$sha"
mkdir -p ~/atlas/jcx/provider-smoke
sed "s/<sha7>/${sha:0:7}/" examples/systemd/jcx-provider-smoke.service > ~/.config/systemd/user/jcx-provider-smoke.service
cp examples/systemd/jcx-provider-smoke.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now jcx-provider-smoke.timer
```

To move to a new commit, make a new `smoke-<sha7>` checkout and change `WorkingDirectory` and `ExecStart` path in the service.
