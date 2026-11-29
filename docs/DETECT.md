# Board detection (detector v2)

Which job-board source reads a careers page: an ATS (Greenhouse, Personio, Teamtailor, ... 127 sources in the registry), a
single-employer reader, or, for a custom board with no ATS, one of the generic readers (`jsonld_direct`, `sitemap`,
`paginated_list`) with a proposed config. JOBCRAWLX row 2A.5.

Status: **v2 is the default** since 30 Nov 2026, on the owner's call: it ties v1 on three frozen hold-outs (rounds 2, 4 and 6; v2 is
not worse, and not proven better) and the simpler data-driven detector wins the tie. `--detector v1` (and `detector: 'v1'` in the MCP
server) keeps the older cascade. Round 1 hold-out: v2 below v1. Round 2 (fresh split, two pages per company): v2 above v1 on the point
estimate, interval lower bound below 0 (see [Benchmark](#benchmark) and [Round 2](#round-2-fresh-split-two-pages-per-company)). The
pre-registered rule (lower bound above 0) was never met; the history below records those verdicts as they were made.

## API

```js
import { detect, detectOffline, best } from '@egidinas/jobcrawl/core/detect';

// offline: nothing is fetched, no DNS
const { candidates } = detectOffline({ url, html, finalUrl, headers, cname });
// with a fetch: the careers page, then at most one follow (the board iframe, or the careers link when the page named no source)
const res = await detect({ url, allowFetch: true });            // or fetch: myFetch, lookupImpl: myDns (tests)
best(res.candidates);                                            // the first readable answer, or null
```

A candidate is `{ provider, slug, confidence, kind, evidence: [{ kind, value, url? }], platform?, config? }`, best first.

- `kind`: `ats`, `site` (single-employer reader), `aggregator`, or `generic` (custom board; carries `config`, an entry fragment
  for `companies.json` that the profiler's verify step can run).
- Ranking: a named source with a slug at or above confidence 0.4 outranks every generic proposal. Then confidence, then a known
  slug, then the order of `fingerprints.json`. A named source without a slug (an unsupported tenant UI, a platform with no reader)
  is listed but is not a readable answer (`best()` skips it).
- Every request of the fetch path goes through the egress guard (`core/fetch/guard.mjs`), a caller's own fetch included: private,
  loopback, link-local and metadata addresses are refused at every hop, the follow URL too.

## Fingerprints as data

`core/detect/fingerprints.json`, schema `jobcrawl-detect-fingerprints-v2`, one line per source. It covers all 127 registry providers
plus 16 platforms that have no reader yet (`provider: null`).

| field | meaning |
|---|---|
| `provider`, `platform` | registry id; display id when it differs |
| `kind` | `ats` \| `site` \| `generic` \| `aggregator` |
| `hosts` | regexes over a host: the vendor's own hosts |
| `url` | regexes over a full URL: board URLs, tenant custom domains. A match off the vendor's hosts counts only on a vendor host or on the page's own domain |
| `cname` | regexes over the CNAME target of the careers host |
| `html` | `script_src`, `iframe_src`, `link_href`, `meta_generator`, `jsonld`: regexes over that attribute or block (a capture group is the slug); `markup`: over the raw HTML |
| `headers` | `[{ name, pattern }]` over response headers |
| `api` | endpoint templates (`https://api.lever.co/v0/postings/{slug}`); an appearance anywhere in the page is a signal, `{slug}` is the slug |
| `slug` | rules, first hit wins: `{from:url, pattern, group}`, `{from:detect}` (the provider's own `detect()`, the code fallback), `{from:const, value}`, `{from:ref}`, `{from:origin\|host\|page}` (the employer's own host; never a vendor host) |
| `weights` | optional per-kind multipliers |
| `page_refs` | `false`: only the careers URL itself counts, never a link on a page |

Signal weights (top of the file): url / redirect 0.95, cname 0.90, iframe 0.85, script / form 0.80, api 0.75, meta generator / JSON-LD
0.70, header / markup 0.60, link 0.60, inline URL 0.50. Confidence is `1 - prod(1 - w)` over the distinct kinds seen. It is cut by
10 % when only links were seen, and raised when the evidence is a recognisable board URL that names a tenant. A `site` row counts
only on the page's own registrable domain: `bwi.de` linked from a news site is not BWI's board.

Seeded from every provider `detect()` regex, `crawler/profiler/fingerprints.json` (v1) and hand-written embed markers.

**Adding a source:** add one line to `fingerprints.json`, then add a fixture
`core/tests/fixtures/detect/<name>.html` whose first line is `<!-- expect: <provider> <slug> url=<page url> [cname=<target>] -->`.
The test suite checks every row (regexes compile, slug rules known, one row per provider) and every fixture.

## Content signals (custom boards)

`core/detect/content.mjs` reuses the profiler's pure parsers (`crawler/profiler/detect.mjs`).

| signal | proposal |
|---|---|
| two or more JSON-LD `JobPosting` on the page | `jsonld_direct` (slug = page) |
| repeated job-card links on the employer's host (+ pagination) | `paginated_list` with an html list config, and `jsonld_direct` with `job_url_pattern` (needs JSON-LD on a posting page) |
| a few job-like links in one job directory | `jsonld_direct` with `job_url_pattern` |
| the page is a sitemap with a job URL group | `sitemap` with `url_pattern` |
| an RSS/Atom job feed link | `paginated_list` rss config |

The profiler's hold rule applies: navigation, product or site-root link groups are held at low confidence. A strong ATS embed on the
same page scales the generic proposals down.

## CLI and MCP

```
jobcrawl detect <url> [--detector v1|v2] [--html <file>] [--page] [--json]   # v2 unless --detector v1
jobcrawl mcp --data <dir> [--allow-crawl] [--detector v1|v2]   # detect_board (offline) and detect_page; v2 unless --detector v1
```

The MCP tool schemas are unchanged. Hits gain `confidence`, `kind` and, for generic proposals, `config`.

## Benchmark

`node scripts/eval-detect.mjs --split holdout --cache <evalcache dir> [--out report.json]`. Cached pages only: the script never
fetches. It prints per-class P/R/F1 for v1 and v2, the macro-F1, wins and losses, a paired bootstrap interval of the gap and the
confusion pairs.

**Data**
- Labels: `bench/detect/split-v1.jsonl`, frozen at commit `868ec2a` before any v2 code ran on it. It holds 3,629 careers URLs from
  `companies.json`, with EURES and the aggregators left out; a row's label is its provider, and the generic readers count as `custom`.
- Split: by company (union of normalised name and employer domain), 25 % hold-out by `sha1("jcx-detect-2a5-v1" + group) % 4`.
- Pages: the PROVIDERS eval-detect cache (732 careers pages on the employer's own host, fetched 2026-11-27 on the NUC, kept private).
  457 split rows have a usable page: 356 dev, 101 hold-out (56 ATS rows, 45 custom). Each row pins the page by `html_sha1`.

**Baseline (v1)** is what ships: `providers.resolve(url)`, then `atsFingerprints`, then the platform fingerprints, first hit wins
(`core/detect/v1.mjs`). Both detectors get the same inputs: URL, redirect target, HTML and the cached CNAME.

**Metric**
- Macro-F1 over the multi-tenant ATS classes seen in labels or predictions. Custom rows count as negatives.
- Single-employer readers are left out of the average, but a wrong prediction on them still counts.
- Secondary: custom as a class, with v1's empty answer counted as custom.
- The two top-1 rules differ. v1 answers with any hit, slugless ones included. v2 answers only with a readable candidate, one
  that has a slug. On dev this rule moved v2 from 0.646 to 0.687 (later fixes settled it at 0.667); v1 was unchanged.

**Results.** Evaluated commit `be8f7b7`. The hold-out was run once.

| set | rows | macro-F1 v1 | macro-F1 v2 | gap 95 % (bootstrap) | wins / losses | micro-F1 v1 / v2 |
|---|---|---|---|---|---|---|
| dev, page tier | 356 | 0.670 | 0.667 | [-0.053, +0.041] | 5 / 2 | 0.839 / 0.847 |
| **hold-out, page tier** | **101** | **0.694** | **0.624** | **[-0.178, +0.050]** | **1 / 1** | 0.865 / 0.854 |
| hold-out, page needed (URL alone gives nothing) | 97 | 0.676 | 0.603 | [-0.171, +0.044] | 1 / 1 | |
| hold-out, with custom as a class | 101 | 0.704 | 0.637 | [-0.165, +0.048] | | |
| URL tier, all rows (URL only) | 3,629 | parity | parity | 0 | 0 / 0 | |

URL tier: v2 from data alone gives the same provider and slug as `providers.resolve` on all 886 URLs that v1 answers (665 dev,
221 hold-out). That is the coverage check for the fingerprint rows.

**Reading the hold-out**
- Most classes have one row, so one row moves the macro-F1 by several points. The gap comes from two rows:
  - `avature -> radancy`: v1 was right, so avature drops from 1.0 to 0.
  - `personio -> jobylon` (v1 said teamtailor, also wrong): this adds a class with no support, 19 classes against 18.
- Over the classes with support, the macro-F1 is about 0.79 (v2) against 0.83 (v1).
- v2 wins `custom -> workday`, and teamtailor and workday precision rise to 1.0.
- The interval includes 0. This is no evidence that v2 is better, and weak evidence that it is worse.
- Hold-out confusions:
  - shared by both: `reachmee -> custom` (6; the careers URL is the homepage, no ReachMee mention without a follow), `rippling -> custom`,
    `custom -> rexx / radancy / recruitee / successfactors`;
  - v1 only: `personio -> teamtailor`, `custom -> workday`;
  - v2 only: `personio -> jobylon`, `avature -> radancy`.
- Slug accuracy of v2 where the provider is right: 0.94. Generic subtype (which generic reader) where v2 says custom: 5 of 9.

**Known defect (fixed in round 2, `904b65f`):** a markup-only hit took an origin slug from the page for free and could outrank evidence
that carries a real tenant slug (jobylon over teamtailor/personio, radancy over avature). Round 1's hold-out was not re-run.

**Limits of this benchmark**
- It sees one page per company and no response headers. It cannot measure the follow, header fingerprints or sitemap detection
  (a sitemap is never the cached page).
- Labels are the current config. When a generic reader stands in for a real ATS, that row counts as a false positive for any
  detector that names the ATS. The CNAME `generali.prospective.ch` and Recruitee custom domains are examples, and most
  `custom -> X` confusions on dev are of this kind.
- A clean acceptance needs fresh cached pages (two pages per company, so the follow counts) and a larger hold-out.
- The profiler's raw capture (`~/atlas/profiler/pages`, about 2,500 careers pages) was not used for scoring. Its labels come from
  v1's own cascade, so it is biased towards v1.

## Round 2: fresh split, two pages per company

**Changes to v2** (`904b65f`, validated on the round-1 dev split only: unchanged at 0.667 vs 0.670, 5 wins / 2 losses):
- Tenant-evidence precedence. A slug made from the page's own address, because markup or a header named the platform, is a fallback.
  It gets confidence x0.75 and ranks below any readable candidate whose slug came from a URL (board link, API path, careers URL).
  A CNAME, careers URL or redirect on the vendor keeps the origin as real evidence.
- A slug-less hit seen in markup alone gets confidence x0.75.
- A URL-pattern match on another vendor's host no longer counts: `emp.jobylon.com/jobs/123456-x` is not a Teamtailor custom domain.
- Tests cover the personio/jobylon and avature/radancy cases.

**Benchmark v2** (protocol pre-registered in `bench/detect/split-v2.meta.json`)
- Split: `bench/detect/split-v2.jsonl`, frozen at `f909e20` before any page was fetched.
  - 141 fresh companies; every group with a round-1 hold-out row or a round-1 cached page is excluded.
  - Every row is hold-out, and the evaluation ran once.
  - Input is the employer's own careers page: the configured careers URL, or, for ATS-URL entries, the profiler company list's
    careers page or homepage.
  - Labels from today's `companies.json`. `stand_in` marks custom rows whose config names an ATS (config only); one row has it.
- Pages: fetched from the PC with `bench/detect/fetch-pages.mjs`.
  - One request at a time, at least 1.5 s apart, robots.txt strict, through the egress guard: 369 requests in 10 minutes.
  - Per row, the input page and its first follow (`followTarget`: board iframe, else the same-domain careers link).
  - Pinned by sha1 at `1af9941` (`split-v2.pages.jsonl`) before any detector ran: 134 usable rows (34 ATS, 100 custom), 80 with a follow.
- Headline: the two-page tier. v1 reads the follow page when page 1 gives nothing. v2 runs `detect()` over a cache-only fetch, with its
  own follow rule; it followed on 62 rows.

| set | rows | macro-F1 v1 | macro-F1 v2 | gap 95 % (bootstrap) | wins / losses | micro-F1 v1 / v2 |
|---|---|---|---|---|---|---|
| **two-page (headline)** | **134** | **0.181** | **0.208** | **[-0.023, +0.150]** | **4 / 1** | 0.571 / 0.623 |
| two-page, stand-in row left out | 133 | 0.181 | 0.208 | [0.000, +0.140] | 4 / 1 | |
| one page | 134 | 0.205 | 0.238 | [-0.041, +0.165] | 2 / 1 | |
| two-page, custom as a class | 134 | 0.239 | 0.265 | | | |

**Decision:** the lower bound of the headline gap is -0.023, not above 0, so v1 stays the CLI/MCP default.

**Reading it**
- Absolute macro-F1 is low because of easycruit (5 rows, both 0), personio (2, both 0), greenhouse and recruitee (1 each, both 0).
  The careers page does not name the board, even after one follow.
- v2's gains: teamtailor precision 0.85 to 0.92, workday 0.40 to 0.67, and two `custom -> reachmee` false positives gone.
  Its one loss is `custom -> hirehive`.
- Shared misses: `easycruit -> custom` (5), `varbi -> custom` (4), `personio -> custom` (2).
- Post-hoc diagnostic, not a label: on 7 custom rows both detectors name the same ATS. These are rexx, successfactors_classic, varbi,
  adp, workday, teamtailor and personio, and are likely a generic reader standing in for an ATS.
- To settle the default, the next round needs more ATS rows on employer pages: 34 is the binding limit. That means more companies
  with a known website.

## Round 3: follow rules and EasyCruit markers (dev split only)

Round 2's fresh hold-out is spent: these changes were found and checked on the round-1 **dev** split and its cached pages
(plus a profiler page outside both hold-outs), never on the fresh hold-out pages. **Switching the default needs a new frozen hold-out.**

- **Why easycruit and personio scored 0.** Their hold-out inputs are homepages, and the dev split shows the same pattern: 22 ReachMee
  rows are Swedish homepages whose board sits one click away, behind "Lediga jobb", "Lediga tjänster" or "Jobba hos oss" links.
  - The round-2 follow rule found a link on 15 of the 26 missed dev ATS rows; only 2 of those were the job list.
  - The rest were a landing page, a contact page or a language switch.
  - Dev Personio pages are already read (F1 0.98); the one miss (blickfeld) carries no Personio trace at all.
- **Follow rule** (`followCandidates` / `followTarget`):
  - Same-domain links are scored by path and link text: a listing ("lediga jobb", "Stellenangebote", "open positions", ...) beats a
    careers landing page ("Jobba hos oss", "Karriere"), which beats nothing.
  - Swedish, Norwegian, Finnish, Dutch and French words are included.
  - Language switches (hreflang, "Deutsch") are skipped.
  - On the 26 missed dev ATS rows: a target on 25 (was 15), the job list on 12 (was 2).
- **EasyCruit:** API templates `{slug}.easycruit.com/export/xml/vacancy/list.xml` and `/career-center/` (a career-center login link names
  the tenant, as on www.kongsberg.com), and a "Powered by EasyCruit" footer marker.
- **Slug fix:** a row's own slug rule on an API URL now wins over the bare pattern capture. A Workday API URL gave `borgwarner`
  instead of `borgwarner|wd5|BorgWarner_Careers`.
- **Dev split, one page:** macro-F1 unchanged (v2 0.667, v1 0.670); per-class F1 unchanged. v2 slug accuracy where the provider is
  right rose from 0.925 to 0.952. The follow-rule gain needs a two-page set to show up in F1.

## Round 4: new frozen hold-out (292 rows, evaluated once)

Protocol in `bench/detect/split-v4.meta.json`; set frozen at `f32f61f` (sha256 `2a64c567...b33d5`), pages pinned at `26d5d22`, both before any
detector ran. Detector evaluated: jobcrawl main `0ac3d08`. 290 usable rows: custom 109, teamtailor 39, greenhouse 28, ashby 21, lever 16,
personio 15, recruitee 13, workable 12, join 11, bamboohr 8, workday 6, successfactors 4, varbi 4, other 4. 128 of the inputs are employer websites
found by `guess-sites.mjs` (name-verified guess, no ATS signal read); 157 are careers URLs on the employer's own host; 7 come from the profiler list.

| set | rows | macro-F1 v1 | macro-F1 v2 | gap 95 % | wins / losses |
|---|---|---|---|---|---|
| **two-page (headline)** | 290 | 0.395 | 0.421 | **[-0.025, +0.057]** | 6 / 5 |
| one page (secondary) | 290 | 0.266 | 0.291 | [+0.001, +0.055] | 6 / 0 |

Decision: the lower bound of the headline gap is below 0, so **v1 stays the default**. Per class (`bench/detect/results/r4-perclass.tsv`): no major
provider drops beyond noise, but v2's follow rule loses recall on ashby (-0.04 F1), lever (-0.10), greenhouse (-0.04), recruitee (-0.06) in the
two-page tier. workday (6) and successfactors (4) are below the 10-row evaluability line. v2's one-page edge is small and comes from the `custom`
class and successfactors precision.

## Round 5: recall loss of round 4 (r4 is now a DEV set)

Round 4's rows were read to find the cause, so **r4 is spent as a hold-out; everything below on it is dev**. The default stays v1. Flipping it needs a
new frozen set (round 6) that nothing here was tuned on.

**Cause.** Of the 5 rows v1 got right and v2 got wrong (`r4-rows.json`), none was a follow overriding a direct hit on page 1 (page 1 named no source on 4 of 5):
- 3 rows (orasio lever, enact ashby, chaos greenhouse): the follow page names the vendor but not the tenant (`https://jobs.eu.lever.co/${LEVER_COMPANY}`, a
  templated board URL). v1 reports the provider without a slug; v2 reports a source only when it can read a slug (`best()`), so the row is `custom`. This is a design
  choice, not a bug (see the slug-less diagnostic below).
- 1 row (eleqtron recruitee): page 1 carries a `wp-job-manager` platform marker with no provider; `namedSource` counted it as "the page named a source", so the follow rule
  was switched off and the Recruitee link one click away was never read. **Bug, fixed**: only a candidate with a provider counts.
- 1 row (loftorbital lever): the careers page links two boards with identical evidence (`lever.co/loftorbital`, `greenhouse.io/loftfederal`, a sister brand); v2 picked greenhouse
  by registry order, v1 by link order. **Fixed**: among readable candidates with a tenant slug, the one named like the page's own domain ranks first (`own`).

**Slug-less diagnostic (not adopted).** `eval-detect.mjs --slugless 0.3` also counts a named ATS whose slug could not be read. On r4 dev it removes all 3 remaining losses
(6 wins / 0 losses, macro-F1 0.415) but costs macro-F1 versus the fixed strict scorer (0.426) through new false positives, and on the 41 rechecked r2 rows it removes v2's whole
gain (0.185 vs 0.238; new `custom -> workable` false positive). v2 keeps naming only sources it can read.

| set | rows | v1 | v2 (round 4) | v2 (round 5) | gap v2-new minus v1, 95 % | wins / losses (new) |
|---|---|---|---|---|---|---|
| r4, two-page, **dev** | 290 | 0.395 | 0.421 | **0.426** | [-0.020, +0.066] | 6 / 3 |
| r2, two-page, regression (41 of 134 rows, see below) | 41 | 0.185 | 0.238 | 0.238 | [+0.018, +0.167] | 4 / 0 |
| r1 hold-out, one page, regression | 101 | 0.694 | 0.718 | 0.718 | [0.000, +0.075] | 2 / 0 |
| r1 dev, one page, regression | 356 | 0.670 | 0.667 | 0.667 | [-0.053, +0.041] | 5 / 2 |

r4 dev per class (`results/r5-r4dev-perclass.tsv`), F1 v2 round 4 to round 5: lever 0.67 to 0.72 (v1 0.77), recruitee 0.76 to 0.82 (v1 0.82), greenhouse 0.70 to 0.71
(v1 0.74), ashby 0.65 (v1 0.69); others unchanged. No class gap is below 0 beyond noise.

**Limits.** The r2 pages were fetched again for this check (386 requests, robots.txt strict, 1.5 s apart); only 41 of 134 rows still have the pinned sha1 (93 pages changed since), so
the r2 line is a 41-row subset and its absolute numbers are not the published 0.181 / 0.208. The r2 and r1 numbers are unchanged by the fix (both fixes act on a second page or on a tie).
The two fixes were found on 2 rows of the dev set: expect no measurable effect on a fresh set beyond those cases.
Tests: `core/tests/detect.test.mjs` (two new, both fail on the old code); suite 565/565.

## Round 6: fresh frozen hold-out (215 rows, evaluated once; v1 stays the default)

Protocol and rule in `bench/detect/split-v6.meta.json`, written **before** any page was fetched or any detector ran on the set: set frozen at `6ec36d4`
(sha256 `91ecb1f9...fb3`, `split-v6.jsonl.sha256`), pages pinned at `ca4d8d1`. Detector evaluated: jobcrawl main `2ed95d1` (includes the round-5 fixes `d73a449`).

**The set.** madenetwork.de `crawler/companies.json` at origin/main `8ab7e05f` (29 Nov 2026 21:29); metadata-only clone. No entry was added after 29 Nov 12:00, so the route
"never in rounds 1 to 5 or development material" applies. Working board = tracked, enabled, and an open posting on the site's public feeds (69,204 postings, matched by company
name, board host or slug). Left out: every group of rounds 1 to 5 (r4 is a dev set), 757 registrable domains named in development material (`bench/detect/burn-hosts.mjs`),
notes that cite a detector finding. 215 rows: custom 80, teamtailor 30, ashby 29, greenhouse 24, join 14, workable 11, lever 9, recruitee 4, personio 3, workday 2, others 9.
110 inputs are careers URLs on the employer's host, 105 are websites found by `guess-sites.mjs` (name-verified, no ATS signal read; 107 found in 1,099 requests, 44 names left undone at the budget).
Pages: 586 polite requests (robots strict, 1.5 s apart); 208 usable rows, 148 with a follow.

| set | rows | macro-F1 v1 | macro-F1 v2 | gap 95 % | wins / losses |
|---|---|---|---|---|---|
| **two-page (headline)** | 208 | 0.322 | 0.326 | **[-0.017, +0.018]** | 4 / 5 |
| one page (secondary) | 208 | 0.164 | 0.171 | [0.000, +0.013] | 4 / 1 |

**Rule (pre-registered):** v2 becomes the default only if the lower bound of the headline gap is above 0 and no major provider with 10 or more rows drops beyond noise.
**Verdict: not met, v1 stays the default.** The lower bound is -0.017. Per class (`bench/detect/results/r6-perclass.tsv`): teamtailor 0.94 / 0.94, ashby 0.68 to 0.65 (-0.03,
[-0.08, 0.00]), greenhouse 0.77 to 0.74 (-0.03, [-0.12, 0.00]); no major with 10 or more rows drops beyond noise (every upper bound is 0.00). Lever (9 rows) loses 0.10
and workable (10) 0.07, both inside the noise. Only three of the seven majors reach 10 rows (lever 9, personio 3, workday 2, successfactors 0), so the second condition could be tested on
three.

**Reading it.** The two detectors agree on 199 of 208 rows. The careers page names the board on few rows, even after one follow: ashby 27 of 29, greenhouse 21 of 24 and join 11 of 14 stay
`custom` for both (page tier). The follow rule still costs a little recall on ashby, greenhouse, lever and workable (templated or JS-rendered board pages), and the gain from fewer false
positives (custom F1 0.49 to 0.51) is too small to carry the headline. Both detectors share `custom -> successfactors` (10), `custom -> recruitee`, `custom -> phenom` (4 each).
Round 6 is spent as a hold-out now; the next switch decision needs a round 7.
