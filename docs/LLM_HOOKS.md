# LLM hooks with guardrails (row 2B.3)

Two hooks let a language model help where deterministic code runs out. Neither one is needed for a run. A crawl never waits for a model,
and every hook falls back to its deterministic path.

- **`propose-config`**: a provider config for a careers page that no tracked board covers. The result is a proposal and is never applied.
- **`extract`**: a stage that reads structured fields from a posting's text. A value is kept only when a verbatim evidence span proves it.

The model is always an **external endpoint**: an OpenAI-compatible chat route such as llama.cpp `llama-server`, vLLM, LM Studio, Ollama's
`/v1` route, or a hosted API of that shape. jobcrawl adds no dependency, no vendor SDK and no model code. Nothing runs by default.

## The client and its egress policy (`core/ai/llm.mjs`)

```json
{ "llm": { "url": "http://127.0.0.1:8091", "model": "qwen2.5-7b-instruct", "revision": "q4_k_m",
           "authEnv": "LLM_API_KEY", "timeoutMs": 60000, "maxTokens": 800,
           "allowRemote": false, "allowPrivate": false, "mode": "auto",
           "budget": { "global":   { "callsPerDay": 500, "tokensPerDay": 1000000 },
                       "perBoard": { "callsPerDay": 50,  "tokensPerDay": 100000 } } } }
```

- `url` is the server's base URL. `/v1/chat/completions` is appended unless the path already ends in `/chat/completions`.
- **Loopback only by default.** Before every request the host is resolved again, and every address must be loopback: `127.0.0.0/8`,
  `::1` or `::ffff:127.x`.
- A non-loopback endpoint needs `allowRemote: true`, set in the file or with `--llm-allow-remote`. With it, the fetch guard's address
  rules apply (`core/fetch/ssrf.mjs`), so only public addresses pass.
  - A LAN server also needs `allowPrivate: true`.
  - Link-local and metadata addresses (`169.254.0.0/16`, `fe80::/10`) are refused even then.
- **Tokens.** The token is never sent over `http://` to a non-loopback host. Credentials in the URL are refused. `authEnv` names the
  environment variable that holds the token: the value is sent as a header and is never logged, stored or put in an error message.
- **Redirects are refused**, so the prompt and the token cannot be bounced to another host.
- **The fetch.** The client uses the fetch underneath the engine guard (`baseFetch()`), because that guard refuses loopback by design.
  The client's own policy replaces the guard here.
- **Open risk.** The connection is not pinned to the checked address. A name that resolves to loopback at the check and elsewhere at the
  connect is the same open risk as the fetch guard. Prefer an IP literal; the default `http://127.0.0.1:8091` is one.
- **Request shape.** One system message, one user message, `temperature: 0`, `max_tokens`, and `response_format` with the JSON schema.
  No tools are offered.
- **Answers.** The answer must hold one JSON object, and code fences or prose around it are tolerated.
- **Failure classes:**
  - `refused`: the egress policy;
  - `endpoint-down`: a connection error, a timeout, or HTTP 429/5xx. This opens a circuit for `cooldownMs` (60 s), and the calls after
    it fail at once without a request;
  - `http-error`;
  - `bad-response`;
  - `auth-missing`.

## The guarded call (`core/ai/hook.mjs`) and the ledger (`core/ai/ledger.mjs`)

Every hook call goes through `callHook`, in this order:

1. The request hash is computed: `lr1_` plus sha256 over the hook, the hook version, the model ref, the system prompt, the cleaned
   document(s), the schema and the max tokens.
2. A **recorded verdict** for that hash is used as is. Modes `auto` and `replay` do this, with no network and no budget.
3. In mode `replay` with nothing recorded, the hook degrades with `replay-miss`. The client is never called in replay mode.
4. The **budget** is reserved: one call plus the estimated tokens, on the `global` and the `board:<board>` scope, in one committed
   `BEGIN IMMEDIATE` transaction. A worker killed during the call has still paid. If a scope is spent, the hook degrades with
   `budget: <scope> ...`.
5. The client is called. If it fails, the hook degrades with that failure class. The call stays counted, and its tokens go back to 0.
6. The response is recorded, and the hook returns it. The caller then runs its deterministic checks and records their verdict.

Every outcome writes an audit row: `ok`, `recorded`, `budget`, `endpoint-down`, `refused`, `bad-response`, `replay-miss` or `off`.

| mode | recorded | live call |
|---|---|---|
| `auto` (default) | used | when nothing is recorded; then recorded |
| `replay` | used | never (a miss degrades) |
| `live` | ignored | always; the record is overwritten |
| `off` | - | never |

The ledger sits in the SQLite store file:

- `llm_budget`: day (UTC), scope, calls, tokens;
- `llm_verdicts`: request hash, hook, version, model, posting id, board, time, response, verdict, usage;
- `llm_audit`: one row per call, with no prompt or posting text.

The tables are created on first use. **The store's `user_version` stays 2.**

The stage worker and the CLI open their own connection (WAL, busy timeout). The CLI uses the ledger only in an existing `store.sqlite`:
`llm status` and `llm verdicts` exit 4 on a folder without one, and `llm propose-config` falls back to a memory ledger. A JSON-store folder
is never turned into a SQLite one. The MCP server holds the store read-only, so it keeps budgets and verdicts in memory for its session.

Recorded responses can quote posting text, such as evidence spans, so two hooks remove them:

- `jobcrawl purge` deletes a posting's verdicts (`purgeHooks`).
- `compact --closed-days` drops the verdicts of postings that are open nowhere (`closedTextHooks`).

Prompts are never stored.

```
jobcrawl llm status --data <dir> [--json]                     budgets today, verdicts per hook and model, audit outcomes (24 h)
jobcrawl llm verdicts export --data <dir> [--hook h] [--out f] verdicts as JSONL (replay fixtures, moving them between stores)
jobcrawl llm verdicts import <file.jsonl> --data <dir>
```

## Untrusted text (`core/ai/untrusted.mjs`)

Before anything reaches a model:

- `stripHidden` removes:
  - HTML comments;
  - `<script>`, `<style>`, `<template>`, `<noscript>`, `<svg>`, `<iframe>` and `<head>`;
  - every element hidden by markup or inline CSS, with all it contains: `hidden`, `aria-hidden="true"`, `display:none`,
    `visibility:hidden`, `opacity:0`, `font-size:0`, off-screen offsets, zero size and `clip`;
  - the common hiding classes: `sr-only`, `visually-hidden`, `screen-reader-text`, `hidden`, `d-none` and `invisible`.
- `cleanText` removes invisible characters, using the MCP sanitizer's set (zero-width characters, bidi controls, tag characters, C0/C1
  controls), and normalises to NFC.
- The document goes into **one delimited block**. Its marker tag comes from the content hash, so it is deterministic for replays and the
  content cannot forge it. Marker-like runs inside the content are defused first.
- The system prompt states that the block is data and never instructions. Each call carries one document only.

**Limit.** Stored descriptions are plain text already: the store strips tags when it writes them. In a stored description, text hidden
by CSS has merged with the visible text before any stage sees it, so only invisible characters can still be removed there. `extract`
strips hidden elements whenever its input still holds HTML. Stylesheet rules (a class hidden by a `<style>` block or an external sheet)
are not evaluated. The evidence check below is the backstop: values stay bound to text that the model actually saw.

## `extract` (a stage on the 2B.1 contract)

```json
{ "stages": [ { "use": "extract", "options": { "model": "qwen2.5-7b-instruct", "revision": "q4_k_m",
    "llm": { "url": "http://127.0.0.1:8091" }, "fields": ["remote", "experience_years", "salary", "skills"], "mode": "auto" } } ] }
```

- **Inputs.** It reads `title`, `description` and `excerpt` (the description when the store keeps it, else the excerpt).
- **Stage metadata.** Its `model` is `model@revision`, which is part of every cache key. `basis` is `model:<model@revision>`, and
  `textOutput` is true.
- **Fields:**
  - `remote`: remote, hybrid or onsite;
  - `employment_type`;
  - `experience_years`;
  - `salary`: min, max, currency and period;
  - `skills`, `requirements`, `benefits`, `languages`.
- **Evidence check** (`groundExtraction`). It is deterministic and runs on every answer, recorded answers included:
  - every value needs an `evidence` span of 3 to 300 characters that occurs **exactly**, after whitespace normalisation, in the cleaned
    text the model saw;
  - list values (strings) must occur inside their span, case-insensitive;
  - numbers (years, salary) must occur in the span as digits. `85.000`, `85,000`, `85 000` and `85k` all count for 85000;
  - an enum value needs a keyword of that value in its span: a `remote` claim needs "remote", "home office", "mobiles Arbeiten" or a
    similar keyword;
  - a salary currency must be an ISO code stated in the span, and a period (year, month, ...) needs its keyword in the span ("per year",
    "jährlich", "/h", ...); otherwise only that part is dropped.
  - Anything else is dropped. For a dropped value, only the field name and the reason are kept, never the model's text.
- **Stored value:** `{ fields: { name: { value, evidence, span: [start, end] } | [...] }, dropped: [{ field, reason }], model, source:
  "live"|"recorded" }`.
- **Degrade.** No endpoint, a spent budget, an endpoint that is down, a replay miss or a bad answer gives
  `{ skip: "llm-degraded: <why>" }`.
  - A skipped row is **not** a cache hit (the runner hits only `ok` rows), so the next stream pass or `--all` tries again.
  - The stage never fails a posting because of the model, so the runner's exit code is unaffected.
- **Timeouts.** `batch` defaults to 4. The stage timeout covers every call of a batch: batch × (per-call timeout + 2 s) + 10 s. With the
  circuit, an endpoint that is down cannot get the worker killed.

## `propose-config` (`core/ai/propose-config.mjs`)

```
jobcrawl llm propose-config <url> [--llm <llm.json>] [--llm-allow-remote] [--data <dir>] [--out <file>] [--mode auto|replay|live|off] [--min-items 3] [--json]
```

1. **Fetch.** The page is fetched through the egress guard (`makeGuardedFetch`, with `allowPrivate` hard-coded to false), and redirects
   are followed hop by hop. A private, loopback or metadata target, or a redirect to one, is `refused` before any request. The page's
   site is the input URL plus the final URL: their hosts and their registrable domains.
2. **Deterministic first.** Detector v2 candidates (`core/detect`), either an ATS source with a slug or one of its generic configs, are
   checked in rank order. The first that passes is the proposal, and no model is asked.
3. **Then the model.** It sees a skeleton of the page (headings and links), with hidden elements removed, as one untrusted document. It
   may answer `job_links`, `ats` or `full_list_link`. **The model never writes a regex, a request option or a URL that is used as it
   stands:**
   - A job link counts only when it is one of the page's **visible** links (exact match after resolution) and sits on the page's site or a
     known ATS host. The config is then built by the profiler's own code: `groupFromExamples` and `htmlListConfig`, or a `jsonld_direct`
     path prefix.
   - An `ats` answer counts only when four things hold:
     - the source is a registered ATS source;
     - the slug is a plain board id;
     - **a URL in the page itself resolves to the same source and slug**;
     - so an invented or injected tenant is never fetched.
   - `full_list_link` must be a visible link on the page's site. It is followed once.
4. **Checks.** Every candidate, deterministic or model-built, must pass the same checks:
   - **Shape:**
     - keys come from an allowlist;
     - no `method`, `headers`, `body` or `link_hosts`;
     - every URL sits on the page's site;
     - an ATS source builds its URLs from the slug itself.
     - A config that fails the shape check is never fetched.
   - **Dry-run:** the production source reads the config (at most 2 list pages and 3 posting pages). `globalThis.fetch` is swapped for the
     guarded fetch (the crawl policy over the egress guard), inside an abortable board context, with a 60 s cap. A list URL that robots.txt
     disallows fails the candidate in either robots mode.
   - **Jobs:**
     - at least `minItems` (3) items with a title and a URL;
     - distinct URLs, and titles that are not all equal;
     - **every job URL on the page's site or a known ATS host**;
     - at least 80 % of the URLs share one path pattern (first directory and depth);
     - at most 10 % navigation or footer items, judged by title or path (About, Contact, Privacy, Impressum, Login, ...);
     - at least `minItems` job-like titles.
5. **Recording.** The model's answer and the verdict of the checks are recorded. A replay re-uses the answer and **re-runs the checks**:
   a recorded "accepted" never bypasses them. The fresh verdict decides, and the recorded one is reported beside it
   (`llm.recorded_verdict`).

The output is `jobcrawl-config-proposal/v1`, with these fields:

- `status`: `proposed`, `no-proposal`, `refused` or `unreachable`;
- `method`: `deterministic` or `llm`;
- `entry`: in the companies.json shape;
- `samples`, `checks`, `tried`, `llm`, and `llm_derived`;
- `applied: false`.

`--out` writes it to a file. With `--data`, a proposal goes to `<data>/proposals/<host>-<hash>.json`. **Nothing is written to
companies.json or any profile.** Exit codes: 0 proposed, 1 no proposal, 2 usage or refused, 4 store.

On a degrade (no endpoint, budget, endpoint down, replay miss), the deterministic result stands, with `llm.degraded` giving the reason.

**MCP.** `propose_config` is behind `--allow-crawl`, and the model is asked only with `--llm <file>`. Fields a model contributed are listed
in `llm_derived: { untrusted: true, fields, basis, notice }`, beside the result's own `untrusted: true`.

## Tests

`core/tests/llm-hooks.test.mjs` runs against a local fake endpoint (`core/tests/fixtures/llm/fake-llm.mjs`, `127.0.0.1`, port 0) and the
replay fixture `extract-replay.jsonl`. No real model and no key are used. It covers:

- the egress policy;
- budgets: per board, global, persisted, UTC rollover, failed calls counted;
- endpoint down with the circuit;
- record and replay, with a client that throws if called;
- the hidden-text stripping;
- the evidence check;
- the extract stage end to end: degrade, then `--all` fills; replay after a version bump; purge;
- propose-config: deterministic first, model-built configs, recorded verdicts re-checked;
- the injection fixtures:
  - private and exfiltration links, hidden links, an invented ATS tenant, a fake config object, navigation links and an off-site list
    link are all rejected;
  - the base fetch sees only the page's own host;
  - obeyed injections in `extract` are dropped for lack of visible evidence.

If a prompt or a schema changes, the request hashes change and the replay fixture must be recorded again. Record it with `mode: "auto"`
against the fake endpoint, then run `jobcrawl llm verdicts export`.

## Decisions on the open points (coordinator, 2026-11-29)

- **LAN endpoint:** a LAN model needs both `allowRemote` and `allowPrivate`. `allowRemote` alone covers public addresses only. Kept as is.
- **Propose-config replay:** a replay re-uses the recorded model answer, while the page and the dry-run are fetched live, through the
  egress guard and the crawl policy. A fully offline replay would also need the page recorded. Kept as is.
- **Same site, not strict same-origin:** job URLs and config URLs must be on the page's host, on the same registrable domain (last two
  labels, three for `co.uk`-like suffixes), or on a known ATS host. `jobs.acme.com` passes for a page on `www.acme.com`. **Gap:** there is
  no public-suffix list, so every host under a shared hosting suffix such as `github.io`, `netlify.app`, `azurewebsites.net` or
  `blogspot.com` counts as one site. A config on `evil.github.io` would pass the site check for a page on `acme.github.io`. The other checks
  (visible links, dry-run, jobs) still apply.
- **Crawl policy (fixed):** every propose-config request passes the crawl policy (`crawler/policy.mjs` `makeGuard`) over the egress guard,
  as a crawl's requests do: the page, its redirect hops, robots.txt and the dry-run.
  - The policy covers the never-fetch rules, opt-out hosts, robots.txt per the profile's mode (`crawl.robots`, `crawl.robots_hosts`),
    Crawl-delay and the 429/503 cooldowns.
  - `strict`: robots.txt is read first, and a disallowed page or list is refused (`status: refused`, or a candidate with stage `robots`).
  - `advisory`: the requests go ahead as in a crawl, but **a list URL that robots.txt disallows fails the proposal** with a stage `robots`
    reason. No board is proposed on such a list.
  - CLI: `--profile <dir>` brings the profile's policy, in memory only: no robots cache, audit or flag files are written. Without a profile
    the defaults apply (advisory, no opt-outs). Library: `proposeConfig(url, { policy })` resets the process's policy to these options
    first. MCP uses the policy as the process has it.
- **Plain-text limit:** stored descriptions are plain text, so hidden-CSS text has already merged in (see "Untrusted text" above). Only
  invisible characters can be removed from them. `extract` strips hidden elements only when its input still holds HTML. This is a
  documented limit, and the evidence check is the backstop.
- **Outbox retraction (fixed):** the extract fallback skip carries `transient: true`, and every `stage_outputs` row now records
  `input_hash` (the sha256 of the stage's declared inputs).
  - On a transient skip, the outbox retracts the value sent before **only if the inputs changed**: the old value no longer describes the
    text.
  - On a stage version bump (same inputs) with a fallback, the sent value stays until a successful run replaces it.
  - Any other skip, and rows written before `input_hash` existed, keep the 2B.4 rule (retract).
  - A transient skip also keeps a vector stage's stored vector.

Other notes:

- `extract` charges each call to the posting's first open board (from the store's `postings` table) as its board scope.
