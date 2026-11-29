# Contributing to jobcrawl

Thanks for helping. Issues and pull requests are welcome. Read [README.md](README.md) first (what the pieces are, and the
routing / strangler-fig status) and [docs/ROADMAP.md](docs/ROADMAP.md) (what is open on the way to 1.0). By contributing you agree that
your code is licensed under the MIT licence of the repository ([LICENSE](LICENSE)).

Before a larger change, open an issue and say what you intend. Some parts are changing quickly while the legacy crawl is retired
(`core/legacy/`, `core/route/`, `crawler/rawcapture.mjs`); a change there may collide with work in flight.

## Set up and run the tests

Node 22.5 or newer; Python 3.9 or newer for the pipeline tests. There is nothing to install for the crawler, the core and their tests. `npm install` fetches only the optional `sqlite-vec` binary (acceleration of
`similar`); the tests that need it skip when it is absent.

```sh
git clone https://github.com/egidinas/jobcrawl && cd jobcrawl
node --test 'crawler/tests/*.test.mjs' 'core/tests/*.test.mjs'     # the full Node suite, as CI runs it (offline)
node --test crawler/tests/feeds-radancy.test.mjs                   # one file while you work
pip install numpy && python3 -m unittest discover tests            # the Python suite (board, index, map, ...)
```

The tests use no network: provider tests stub `fetch` and read fixtures, crawl tests serve boards from `127.0.0.1`. A test that needs
the internet will not be merged. The suite must pass on Linux (CI: Node 22 on ubuntu; Python 3.9 and 3.12); several lifecycle and
USAJOBS tests are known to fail on Windows for environment reasons (paths, line endings), so run the suite on Linux or WSL before you push.

## Adding a provider

A provider reads one family of career sites (an ATS) or one employer's site. It lives in `crawler/providers.mjs`, or in
`crawler/providers-extra.mjs` for a further ATS family. Employer-specific readers for research portals go in
`crawler/providers-research.mjs`; sites without an ATS are covered by the config-driven readers in `crawler/providers-generic.mjs`
(`paginated_list`, `jsonld_direct`), so try those before writing code.

1. **Look first.** Is the platform already supported? `node cli/jobcrawl.mjs detect <careers-url> --page` shows which provider reads a
   URL. Check the platform's public API or feed; read only public data and respect robots.txt (see [Responsible crawling](README.md#responsible-crawling)).
2. **Write the adapter** with this shape:
   * `detect(url)` returns the slug (or whatever identifies the tenant) or `null`; it must not touch the network;
   * `fetch(slug, entry)` returns postings `{ title, url, location, postedAt, description? }`; use the global `fetch` (never your own
     HTTP client): the crawl policy (robots.txt, pacing, opt-outs), the egress guard and the board's time budget are applied around it
     (`core/fetch/context.mjs` merges the board's abort signal into every request);
   * when the list has no description text, add `fetchDescription(job)`.
   * **A board that cannot be read must throw, never return `[]`.** An empty answer marks every stored posting gone after three days;
     an error is counted by source health and retried.
3. **Add a fixture test** in `crawler/tests/` (copy `feeds-radancy.test.mjs` or `feeds-teamtailor-rippling.test.mjs`): a trimmed real
   response in `crawler/tests/fixtures/` with every person's name, e-mail address and phone number replaced by synthetic values, and
   assertions for `detect`, the mapping of postings (title, url, location, date), an empty-but-valid answer, and an unreadable answer
   that throws. Stub `globalThis.fetch`; never call the network.
4. **Regenerate the provider table** in the README: `node scripts/provider_table.mjs --write`. A test fails while it is out of date.
5. **Note it** in [CHANGELOG.md](CHANGELOG.md) under Unreleased.

Port approaches from other projects only with the licence in mind and record it in [NOTICE.md](NOTICE.md) ("Ideas re-implemented").
Never copy code whose licence does not allow it.

## Other changes

* **A filter or triage change** gets a crawl test against the local server (`crawler/tests/location-filter.test.mjs` is a template).
* **Core (`core/`)**: the new per-board path has its own tests under `core/tests/`. Schemas are in `schemas/` (`posting/v1`, `delta/v1`,
  `routing/v1`, ...); do not change a published schema incompatibly. `Source`, `posting/v1` and `delta/v1` are frozen
  (`core/tests/contract-frozen.test.mjs`, the "Compatibility promise" in the changelog): only optional additions. After a schema edit run
  `node scripts/gen-schema-docs.mjs --write` (docs/SCHEMAS.md is generated; a test fails while it is out of date).
* **Stages, packs, outputs**: follow the contracts in [docs/STAGES.md](docs/STAGES.md), [docs/PACKS.md](docs/PACKS.md) and
  [docs/OUTPUTS.md](docs/OUTPUTS.md). Nothing that calls out (LLM, encoder) runs by default.
* **Commands print and exit before any network or write work on `--help`**, and no command prompts. Keep both properties.
* **Keep the crawler and the core free of dependencies** (Node standard library only) and the board build on the Python standard library.
  Optional extras (numpy, onnxruntime, umap) stay optional.
* **No private data in the repository.** Fixtures and demo data hold public job text only. Private fit scores, contacts and the like never
  belong here (the public-safe rule of the reference deployment).

## Commit style

* One logical change per commit, with a subject line that says what changed and where, in the imperative or plain past, for example
  `ledger: cadence-aware age limit for parity records` or `feat(paginated_list): url_from "anchor" for on-page jobs`. Use a
  `scope:` prefix (provider id, `core`, `ledger`, `docs`, ...) and put the reason in the body when it is not obvious.
* Tests in the same commit as the change they cover.
* Do not mix formatting churn into a functional change. Line endings are LF (`.gitattributes`).
* Rebase onto `main` before you open a pull request; history stays linear (fast-forward merges).

## Pull requests

Fill in the template: what changed, why, how you tested it, and whether it touches a public contract (schema, CLI flag, routing key,
exit code). CI must be green. A new provider PR should show the fixture test and the regenerated table. Security-relevant changes
(anything near `core/fetch/`, the policy module, the LLM client or the MCP tools) get a closer look; see [SECURITY.md](SECURITY.md).
