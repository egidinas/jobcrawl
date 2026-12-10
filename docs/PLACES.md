# The place ladder

Every role gets the most trustworthy place that can be found, and records which rung gave it. A crawl is not complete if a role
ends as "location not stated" while its own page, its description or its employer's other roles say where it is (owner, 2026-12-10).

| rung | `place_source` | what it reads | trust |
|---|---|---|---|
| 1 | `field` | every place string the reader's list or feed offers, kept raw | stated by the board |
| 2 | `page` | the job's own page or detail endpoint; the posting's own address | stated by the posting |
| 3 | `text` | known place names in the title and description | stated in the text; measured below |
| 4 | `model` | a small decision model for the residual | designed here, not trained or called (see the proposal) |
| 5 | `inferred` | the dominant site of the same employer's placed roles | probable, never counts as stated |

Strict order: a later rung runs only for a role the earlier rungs leave without a place, or with a place coarser than a country
or state (a later rung may refine "Germany" to "Taufkirchen" when it lies inside it; it never contradicts the field).

## The first place counts

A role counts for the **first place it names** (owner 2026-12-10). Further places are `additional_places`, kept on the record and
counted nowhere. In the feed (`geo.compact`): `p` holds the one counted place, `a` the others, `l` its level, `s` the rung, `u` raw
place strings the geocoder does not know (kept, never dropped), `pr` 1 for a probable place, `i` 1 for an inferred one.

Where the old "a role counts at each of its places" rule lived (all changed here, except the board code):

- `jobcrawl/geo/geo.py`: `region_of` (any place in Bavaria moved a role to Munich & Bavaria), `scopes_of` (union of the scopes of every place),
  `compact` (`p` listed every place, so `area_tokens`, `area_chains`, `latlons` and the area filter counted every place).
- `jobcrawl/classify/scopes.py`: `scope_ids` (any place matching a scope).
- Not changed, flagged for madenetwork.de: `tools/update_jobs.py` (`posting_geo` builds the places list with every Workday detail site; its
  `region`/`scopes` come from the functions above), the board's job page in `site/assets/site.js` (draws `g.p` places and a "shared by all
  locations" line from `g.l`; additional places are now `g.a`), and any consumer that reads `geo.p` as "all places" (the jobs list's area tokens,
  the company/area pills, `jobcrawl/map/*` when fed a resolve() result rather than a compact one).
  `geo.resolve()` still returns every place in order (first = primary); only the counting functions use the first.

## Rung 1: every place field of every reader

Readers kept only some of the place fields their system offers. Now each job's `location` is every raw place string joined with ` | `,
the first one first (`crawler/place-read.mjs`: `placeList`, `placeJoin`).

| reader | place fields offered | read before | read now |
|---|---|---|---|
| greenhouse | `location.name`, `offices[].name/location` | location | + every office |
| ashby | `location`, `address.postalAddress`, `secondaryLocations[].location/address` | location, secondary names | + address, + secondary addresses (locality) |
| lever | `categories.location`, `categories.allLocations`, `country` | location | + all locations, + country |
| personio | `office`, `additionalOffices/office` | office | + additional offices |
| smartrecruiters | `location.city/region/country/fullLocation`, `remote` | city + country | + region or full location when no city |
| recruitee | `location`, `city`, `country`, `locations[]` | location or city + country | + `locations[]` |
| workable | `city/state/country`, `locations[]` | city, state, country | + `locations[]` |
| workday | list `locationsText` ("3 Locations"); detail `location`, `additionalLocations`, `country` | list text | detail via `fetchPlaces` (rung 2) |
| teamtailor | JSON Feed `jobLocation[].address`, RSS `city/country/name` | both | unchanged |
| successfactors | tile `city/location/multilocation`, RSS `dc:coverage`, CSB `jobLocationShort/city/location` | all | unchanged; page reader for the rest |
| softgarden | `location-view-item` list; page JSON-LD | the list | page reader (rung 2) |
| eures | NUTS codes in the location text | NUTS | unchanged (`geo.nuts_place`) |

About 100 further readers (`providers-*.mjs`) were not audited one by one; the generic page reader covers them when their list gives no place.

A name the geocoder does not know ("Evendale", "Zebrak") is never dropped: `ladder.unresolved_of` returns it, it travels as `u`, and it
stays in `location`. "Location not stated", "3 Locations", "Multiple Locations", "Unspecified" are treated as no place.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:52f5a664840f70b49b13d11a9615aa7081eb8ec9d252a8047fd05f96665238ad -->

## Rung 2: the job's own page

`crawler/place-backfill.mjs` (also `run.mjs --places`): for open roles whose location text names no place (or names one the geocoder
does not know), ask the provider's detail reader (`placeReaders[provider](job, slug)`; Workday: location, `additionalLocations`, country),
else read the page (`pagePlaces`): schema.org JobPosting `jobLocation` JSON-LD (every location, remote type), JobPosting microdata,
labelled text (`Location: ...`, `Standort: ...`, `Arbeitsort: ...`, a title "<role> Job in <City>"), meta tags. The raw strings and remote flag are stored in
`<data>/place-detail.json`; `jobcrawl.geo.ladder` reads them. The posting's own address is a page signal too (Workday
`/job/<location>/`, SuccessFactors leading town, `/job/<town>/` and `/job/<City-Region-CC>/`).

Pacing: the crawl policy of `policy.mjs` (per-host cooldown, Crawl-delay floor, 429/503 cooldowns; robots.txt is advisory by owner decision)
plus `--host-delay` between requests to one host. Budget: `--budget` requests per run (`--minutes`), queue order roles without any place
first, then roles whose text is unresolved, newest first. Every role's state is kept per URL, so the unfinished remainder is simply the
next run's queue. A failed URL retries after 1, 7, 30, then 90 days; a page that states no place is asked again after 30 days.

<!-- /coderabbit-ai-generated:v1 -->

## Rung 3: text search

`ladder.read_text`: a precomputed phrase index (hand-written city table, GeoNames gazetteer, country and state names) matched by
word-boundary n-gram lookup (n <= 4): linear in the text, no regular-expression backtracking. Hits, in the order of trust:

1. **anchor**: "Standort:", "Location:", "Arbeitsort:", "Einsatzort:", "Place of work:", "based in <City>", "Standort in <City>" ...
2. **title**: a known city anywhere in the title, a gazetteer town as a whole segment after a dash, pipe, comma or bracket ("Engineer - Toulouse").
3. **site**: the employer's own sites (cities that at least two of its roles state), when it is the only site named in the description head.
4. **body**: any known city in the description head: **not taken** (measured about 30 % right: company boilerplate).

The first place named wins; others become `additional_places`.

## Measured (NUC data, 2026-12-10)

Feed roles without a place: 7,930. Full backfill: 7,555 pages read, 5,049 placed, 221 failed, 3,755 queued; Workday detail 1,985 of 2,013. After rungs 2, 3, 5: page 2,941, text 738, inferred 292, residual 3,959 (1,848 of them an unknown raw name, kept). Text rung on 20,000 held-out roles with a stated city: 38 % recall, anchor 86 %, title 83 %, own site 89 % city right. Inference (leave-one-out): 20.8 % of roles, 81.8 % city right, 93.1 % country right. Workday detail reads: 410 of 411 gave places.

## Rung 4: the decision model (proposal only)

- **Inputs**: title, description head (first 2,500 characters), the candidate places the text rung saw but did not trust (`body` hits with position and
  count), the employer's known sites with their counts, the role's URL tokens, the provider.
- **Output**: one of {a site of the employer, a place from the candidates, "not stated"} with a calibrated confidence; "not stated" is an exit that
  escalates (no place), never a wrong answer.
- **Labels**: free. Every role that rungs 1 and 2 placed is a labelled example once its place is hidden (about 75,000 today); rung 3 and the stated
  places of other roles add more. The 10 Dec hold-out already ranks the cheap features.
- **Held-out evaluation**: employer-blocked split (whole employers held out), report seen and unseen employers separately; precision at the
  chosen confidence threshold for city and country, coverage, and the gain over rungs 3 and 5.
- **Expected gain**: the residual after rung 5 (see the PR) is mostly roles whose place appears only as an untrusted bare city or nowhere in the
  text; the model can recover the share of them whose description names the place in a way the label rules miss, and it is not worth building
  unless that share is large. Train nothing and call no paid or quota-limited API until the owner decides.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:87ff38bc86da7d91ce1ad182174f20106f0ad1d436001d49c43857da9c6c41dd -->

## Rung 5: inferred, last resort

`ladder.infer_sites`: from roles whose place was stated (rungs 1 to 3), per employer (or unit: department or subsidiary, when the rows carry one),
the dominant city-level site. Thresholds: at least **5** placed roles, the top site at least **60 %** of them, and at least **2x** the runner-up.
All stated primary places count toward these thresholds. A place stated only at a broader level can be the runner-up,
but only a city can be the inferred site.
The role gets that place with `place_source: inferred`, `probable: true`, `inferred: true`: scopes and regions read it as no stated place
(`geo.scopes_of`, `geo.region_of`), and city statistics must not count it as stated.

<!-- /coderabbit-ai-generated:v1 -->
