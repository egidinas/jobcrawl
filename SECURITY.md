# Security policy

## Reporting a problem

Report a vulnerability privately, not in a public issue: use GitHub's private vulnerability reporting
(<https://github.com/egidinas/jobcrawl/security/advisories/new>); if that page is not available to you, open an issue that asks for a
private contact and says nothing about the details. Include the version or commit, what you did and what happened. You
should get an answer within a week. Fixes land on `main` and in the next tagged release; there is no long-term support branch before 1.0,
so only the latest tag and `main` are supported.

A takedown request about a posting that the crawler republished is not a vulnerability: open an issue (or write to the operator of the
deployment you saw it on). `jobcrawl purge` removes a posting or a whole board from every output and blocks its re-admission
([docs/PURGE.md](docs/PURGE.md)).

## The threat model in one paragraph

jobcrawl fetches pages that anyone can publish, parses them, stores parts of them and can hand text to a model. The three risks are:
being steered to read something that is not a public job page (SSRF), a page steering a model (prompt injection) and a hostile or buggy
page costing too much (time, memory, requests). The defences below are code with tests, not conventions.

## Egress guard

`core/fetch/guard.mjs` wraps the fetch for the new path (the CLI's `crawl` and `run`, the MCP server, the stages' network use):

* only `http` and `https`, no credentials in the URL, no `localhost` or `*.localhost`;
* every address a name resolves to must be public: private, loopback, link-local, CGNAT, unique-local, mapped, NAT64, 6to4 and Teredo
  forms and cloud metadata addresses are refused, whatever the spelling (decimal, octal and hex hosts are normalised first);
* redirects are followed by the guard itself and every hop is checked again; the name is resolved once more after the response headers
  arrive, which narrows (does not close) the DNS-rebinding window, because the connection is not pinned. This is a known open risk;
* the board's time budget aborts requests in flight.

The guard is always on in the new path. The operator's opt-out is `JOBCRAWL_ALLOW_PRIVATE_TARGETS=1` (for a lab with private hosts); a
URL supplied by an agent through MCP never honours it. The classic crawl keeps the guard behind `crawl.egress_guard` in the profile
(`JOBCRAWL_EGRESS_GUARD=1` overrides): it is off by default so a profile that does not ask for it behaves as before; the reference deployment (madenetwork.de) has it on since 2026-11-30
(DNS cost measured with `bench/ops/egress-dns.mjs`: no added latency at the crawl's concurrency; a refusal is classed `POLICY`). Crawl policy (`crawler/policy.mjs`: robots.txt, `Crawl-delay`, opt-outs, per-host pacing, the user agent) is described in the
README under "Responsible crawling". Set `crawl.user_agent` to a string with a contact URL for your deployment (`jobcrawl doctor` warns
when you have not).

## MCP

`jobcrawl mcp` is read-only: the store is opened read-only, no tool writes a file, the store or a bookmark, and a folder without a store
is an error, never created. The network tools (`detect_page`, `propose_config`) exist only with `--allow-crawl` and go through the egress
guard and the crawl policy. Text taken from postings is sanitised before it is returned, and fields a model produced are marked
`llm_derived` (untrusted). See [docs/MCP.md](docs/MCP.md).

## LLM endpoint rules

Nothing calls a model by default. When you configure one (`--llm <llm.json>`), the client in `core/ai/llm.mjs` enforces
([docs/LLM_HOOKS.md](docs/LLM_HOOKS.md)):

* **loopback only by default**: every address the endpoint resolves to must be 127.0.0.0/8 or `::1`;
* a non-loopback endpoint needs `allowRemote: true` (`--llm-allow-remote`), and then only public addresses pass; a LAN server also needs
  `allowPrivate: true`; link-local and metadata addresses are never allowed;
* the name is resolved before every request; redirects are refused;
* the API token comes from a named environment variable, is never logged, stored or put in an error, and is never sent in cleartext to a
  remote host;
* budgets per board and globally (calls and tokens per UTC day), reserved before the call; a failed call counts; an endpoint that is down
  opens a circuit;
* page text reaches the model as one delimited data block, with comments, scripts, hidden elements and invisible characters stripped;
* a model's output is never trusted: `extract` keeps a field only with verbatim evidence found in the cleaned text, and `propose-config`
  writes a proposal file only after structural checks and a guarded dry run, and never applies it to `companies.json`.

Recorded verdicts can quote posting text; `purge` and `compact` remove them.

## Packs and stages

A pack runs code, so it is verified before it is imported: its digest must be pinned in the consumer's `packs.lock.json` (pins are written
only with an explicit `--pin` and never changed by the tool), every file is re-hashed on every run, the tar reader refuses links, `..`
and absolute paths, and a stage whose pack does not verify is refused together with its dependents. Stages run in a worker process
with a timeout; the exec adapter takes argv only and an allowlisted environment, never a shell string. See [docs/PACKS.md](docs/PACKS.md)
and [docs/STAGES.md](docs/STAGES.md).

## Data you must not commit

Fixtures and demo data hold public job text only. Do not commit personal data (replace names, e-mail addresses and phone numbers in
captured fixtures with synthetic values), API keys or tokens, or private scoring of any kind. Tokens belong in environment variables.
