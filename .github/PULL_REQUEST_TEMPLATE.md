## What and why

## How it was tested

- [ ] `node --test 'crawler/tests/*.test.mjs' 'core/tests/*.test.mjs'` passes (offline, on Linux)
- [ ] Python suite (`python3 -m unittest discover tests`) if `jobcrawl/` or `tests/` changed
- [ ] New provider: fixture test added, `node scripts/provider_table.mjs --write` run

## Contracts

- [ ] No change to a published schema, CLI flag, routing key or exit code, or it is listed here and in CHANGELOG.md
- [ ] No new dependency; no network in tests; no personal data in fixtures
- [ ] Touches `core/fetch/`, the crawl policy, the LLM client or the MCP tools: reviewed against SECURITY.md

CHANGELOG.md updated under Unreleased.
