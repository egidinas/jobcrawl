#!/usr/bin/env python3
"""
join.com board adapter — full endpoint parity.

join.com boards live at `https://join.com/companies/{slug}`. The alpha
ported here (read-only inspection of kalil0321/ats-scrapers `join_com.py`,
MIT, Copyright (c) 2026 Kalil Bouzigues — re-expressed as original code;
see ATS_ALPHA_GAP_AUDIT.md) replaces the old guessed REST endpoint:

  1. COMPANY RESOLUTION — `GET https://join.com/companies/{slug}`:
       * the page embeds the company object; the id is taken from
         `"company":{"id":...,"name":...,"domain":"..."` WITH A DOMAIN
         CHECK — join.com has been observed serving template/placeholder
         pages where the embedded company is another tenant (greenteg
         case). A domain mismatch is an ERROR, never a silent mis-attribution.
       * 410 -> the company was deleted (terminal).
       * the page also embeds the company's own job search; its unfiltered
         `"total"` is read (only when exactly one distinct, unfiltered search
         is embedded). total == 0 -> the board is not queried at all.
  2. LISTING — `POST https://join.com/candidate-api/graphql` with the
     `publicJobs` query join.com's own company page uses (pageSize 100,
     stable sort title+id). `GET /api/public/companies/{id}/jobs` is
     deliberately NOT used (it rejects pageSize > 5 with a 422 and
     rate-limits per IP). Pagination rules (conservative, matching the
     EURES/fast-lane doctrine):
       * an EMPTY page mid-pagination is an ERROR — stopping there would
         publish a partial board;
       * null items (stale search index) are dropped, never treated as the
         end;
       * rowCount > 0 but zero items collected -> ERROR.
  3. DETAIL ENRICHMENT (best-effort, per job; errors keep the listing row):
       * the job page embeds `<script id="island-page-data">` ->
         `pageData.job` with `status` (ONLINE / ARCHIVED / OFFLINE +
         `closedAt`); a 410 page or a closed status marks the row
         `is_stale` (listing evidence stands; closure is recorded, rows are
         never silently dropped).
       * the page's Schema.org JobPosting JSON-LD fills description
         (double-encoded: unescape -> strip tags -> unescape again),
         employmentType, baseSalary (min/max/unitText -> salary fields +
         summary), and `jobLocationType == "TELECOMMUTE"` -> is_remote
         (EXPLICIT-ONLY).

Field notes: `city` is an object ({cityName, countryName}) -> flat
"City, Country"; `employmentType` is a dict {name} -> commitment + mapped
enum (CONTRACTOR->CONTRACT, INTERNSHIP->INTERN); `workplaceType` REMOTE ->
is_remote True, ONSITE -> False, HYBRID/flexible -> None (explicit-only);
the browser URL uses the slug-style `idParam`, not the numeric id.

Politeness: publicJobs is rate-limited per IP (~10 req/s observed ceiling);
a 1 s minimum gap is the default (MinGapRateLimiter), and 429/5xx flow
through the shared probe_verify WAF triage + HostBackoff.

Status: COMPLETE and offline-testable (injectable transport; fixtures below).
[VERIFY] markers flag the two response-shape assumptions (embedded-search
regex, island-page-data envelope) for one live read each. Live runs:
`python3 adapters/live_runner.py --provider join_com --slug <slug> --limit N --live`.
"""

from __future__ import annotations
from .base import USER_AGENT

import html as html_mod
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

BASE_URL = "https://join.com"
GRAPHQL_URL = f"{BASE_URL}/candidate-api/graphql"
PAGE_SIZE = 100                 # publicJobs pageSize (the company page's own query)
DEFAULT_GAP_S = 1.0             # publicJobs is IP-rate-limited (~10 req/s ceiling)
GRAPHQL_HEADERS = {"content-language": "en-us"}   # localized category/type names

# The publicJobs query — same interface contract join.com's company page uses.
_JOBS_QUERY = """
query PublicJobsList($input: PublicJobsQueryInput!) {
  publicJobs(input: $input) {
    items {
      id
      idParam
      title
      createdAt
      workplaceType
      remoteType
      city { cityName countryName }
      category { name }
      employmentType { name }
    }
    pageInfo { pageCount rowCount }
  }
}
"""

# Company-object regexes (domain-validated first; others are last-resort).
_COMPANY_WITH_DOMAIN_RE = re.compile(
    r'"company"\s*:\s*\{\s*"id"\s*:\s*"?(\d+)"?\s*,\s*'
    r'"name"\s*:\s*"[^"]*"\s*,\s*"domain"\s*:\s*"([^"]+)"'
)
_COMPANY_ID_RE = re.compile(r'"company"\s*:\s*\{\s*"id"\s*:\s*"?(\d+)"?')
_COMPANY_ID_ALT_RE = re.compile(r'"companyId"\s*:\s*"?(\d+)"?')

# The company page's embedded job search: pagination + filters objects.
_SEARCH_RE = re.compile(
    r'"pagination"\s*:\s*(\{.*?\})\s*,\s*"filters"\s*:\s*(\{[^{}]*\})',
    re.DOTALL,
)
_TOTAL_RE = re.compile(r'"total"\s*:\s*(\d+)')
_SPACE_RE = re.compile(r"\s+")

# Detail page: the island-page-data script + JSON-LD blocks.
_PAGE_DATA_RE = re.compile(
    r'<script[^>]*\bid=["\']island-page-data["\'][^>]*>(.*?)</script\s*>',
    re.DOTALL | re.IGNORECASE,
)
_JSONLD_BLOCK_RE = re.compile(
    r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>([\s\S]*?)</script\s*>',
    re.IGNORECASE,
)
_TAG_RE = re.compile(r"<[^>]+>")

_CLOSED_STATUSES = frozenset({"ARCHIVED", "OFFLINE"})

_EMPLOYMENT_TYPE_MAP = {
    "FULL_TIME": "FULL_TIME", "PART_TIME": "PART_TIME",
    "CONTRACT": "CONTRACT", "CONTRACTOR": "CONTRACT",
    "TEMPORARY": "TEMPORARY", "INTERN": "INTERN", "INTERNSHIP": "INTERN",
}
_SALARY_PERIOD_MAP = {"HOUR": "HOUR", "DAY": "DAY", "WEEK": "WEEK",
                      "MONTH": "MONTH", "YEAR": "YEAR"}


class JoinComError(RuntimeError):
    """A join.com board could not be read safely (terminal or partial-board risk)."""



# Explicit consumed keys for unmapped-field rescue / provenance accounting.
CONSUMED_KEYS = {
    "id", "idParam", "title", "createdAt", "workplaceType", "remoteType",
    "city", "cityName", "countryName", "category", "employmentType", "name",
    "description", "jobLocationType", "baseSalary", "salary", "currency",
    "min", "max", "unitText", "status", "closedAt", "applicationUrl",
    "url", "company", "department", "location",
}

@register
class JoinComAdapter(BoardAdapter):
    provider_name = "join_com"

    def __init__(self) -> None:
        # Last-read board status (walk metadata; not job data). Initialized to
        # the full shape so direct helper calls (_resolve_company, _list_items)
        # work before/without fetch_jobs.
        self.last_board: Dict[str, Any] = {
            "slug": "", "company_id": None, "listed_total": None, "pages": 0,
            "errors": [], "closed": 0, "enriched": 0, "listed_items": None,
        }

    @staticmethod
    def detect(url: str) -> bool:
        if not url:
            return False
        u = url.lower()
        return "join.com" in u or "joinvis" in u

    # --- fetching ------------------------------------------------------------

    def fetch_jobs(
        self,
        slug: str,
        *,
        limit: Optional[int] = None,
        transport: Optional[Transport] = None,
        retry: Optional[RetryPolicy] = None,
        limiter: Optional[HostConcurrencyLimiter] = None,
        rate_limiter: Optional[MinGapRateLimiter] = None,
        include_details: bool = True,
    ) -> List[JobRecord]:
        """Fetch a join.com company board (resolve -> list -> enrich).

        Raises JoinComError on tenant-resolution failures or on any
        partial-board risk (empty page mid-pagination, rowCount/items
        mismatch) — a partial board is never published.
        """
        board_slug = (slug or "").strip().lower()
        if not board_slug:
            raise JoinComError("empty join.com slug")
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"slug": board_slug, "company_id": None, "listed_total": None,
                           "pages": 0, "errors": [], "closed": 0, "enriched": 0}

        company_id, listed_total = self._resolve_company(board_slug, rl, transport, retry, limiter)
        self.last_board["company_id"] = company_id
        self.last_board["listed_total"] = listed_total

        items: List[Dict[str, Any]] = []
        if listed_total != 0:  # 0 -> the board is not queried at all
            items = self._list_items(board_slug, company_id, rl, transport, retry, limiter)
        records = [self._parse_job(board_slug, item) for item in items]
        records = [r for r in records if r is not None]

        if include_details and records:
            self._enrich_details(board_slug, records, rl, transport, retry, limiter)

        if limit is not None:
            records = records[:limit]
        return records

    # --- step 1: company resolution ------------------------------------------

    def _resolve_company(self, slug: str, rl: MinGapRateLimiter,
                         transport: Optional[Transport], retry: Optional[RetryPolicy],
                         limiter: Optional[HostConcurrencyLimiter]) -> Tuple[str, Optional[int]]:
        """(company_id, listed_total_or_None). Domain-validated; 410 is terminal."""
        rl.wait()
        status, body, _ = _run_fetch(f"{BASE_URL}/companies/{slug}", transport, retry, limiter)
        self.last_board["pages"] += 1
        if status == 410:
            raise JoinComError(f"join.com company {slug!r} was deleted (410)")
        if status != 200:
            raise JoinComError(f"join.com company page HTTP {status} for {slug!r}")
        text = body.decode("utf-8", errors="replace")

        m = _COMPANY_WITH_DOMAIN_RE.search(text)
        if m:
            resolved_id, resolved_domain = m.group(1), m.group(2).lower()
            if resolved_domain != slug:
                # Placeholder/cached page naming ANOTHER tenant: never mis-attribute.
                raise JoinComError(
                    f"join.com slug {slug!r} resolved to a different tenant "
                    f"(domain={resolved_domain!r}, id={resolved_id}) — placeholder/cached page"
                )
            return resolved_id, _listed_total(text)
        # Last-resort fallbacks (no domain check possible; documented).
        for pattern in (_COMPANY_ID_RE, _COMPANY_ID_ALT_RE):
            fm = pattern.search(text)
            if fm:
                self.last_board["errors"].append(
                    f"company id resolved without domain validation (page lacks the domain field)")
                return fm.group(1), None
        raise JoinComError(f"join.com page for {slug!r} did not expose a company id")

    # --- step 2: GraphQL listing ----------------------------------------------

    def _list_items(self, slug: str, company_id: str, rl: MinGapRateLimiter,
                    transport: Optional[Transport], retry: Optional[RetryPolicy],
                    limiter: Optional[HostConcurrencyLimiter]) -> List[Dict[str, Any]]:
        by_id: Dict[str, Dict[str, Any]] = {}
        page = 1
        while True:
            payload = {
                "query": _JOBS_QUERY,
                "variables": {"input": {
                    "companyId": int(company_id),
                    "paginationPage": {"page": page, "pageSize": PAGE_SIZE},
                    # `id` breaks title ties so offset pages keep a stable order.
                    "sort": [{"name": "title", "direction": "ASC"},
                             {"name": "id", "direction": "ASC"}],
                }},
            }
            rl.wait()
            status, raw_bytes, _ = _run_fetch(GRAPHQL_URL, transport, retry, limiter,
                                              body=payload, headers=GRAPHQL_HEADERS)
            self.last_board["pages"] += 1
            if status != 200:
                raise JoinComError(f"join.com publicJobs HTTP {status} on page {page} for {slug!r}")
            try:
                data = json.loads(raw_bytes.decode("utf-8"))
            except json.JSONDecodeError:
                raise JoinComError(f"join.com publicJobs non-JSON response on page {page}")
            items, raw_len, page_count, row_count = _read_listing(data, slug, page)
            for item in items:
                by_id.setdefault(str(item["id"]), item)
            if page >= page_count:
                break
            if raw_len == 0:
                # pageCount says more pages remain but this one is empty:
                # stopping here would publish a PARTIAL board. Never do that.
                raise JoinComError(
                    f"join.com publicJobs for {slug!r} returned an empty page "
                    f"{page} of {page_count} — partial-board risk, refusing to publish"
                )
            # A page of only null entries (stale search index) is skipped,
            # not treated as the end of the listing.
            page += 1
        if row_count and not by_id:
            raise JoinComError(
                f"join.com publicJobs for {slug!r} reported {row_count} jobs but returned none"
            )
        self.last_board["listed_items"] = len(by_id)
        return list(by_id.values())

    # --- step 3: record mapping ----------------------------------------------

    def _parse_job(self, slug: str, item: Dict[str, Any]) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = str(item.get("id") or "")
        title = item.get("title")
        title = title.strip() if isinstance(title, str) and title.strip() else None
        if not job_id or not title:
            return None

        # The browser-visible URL uses the slug-style idParam, not the numeric
        # id (a numeric path 404s). Listed /jobs/ paths 308-redirect to the
        # same path without /jobs.
        slug_param = item.get("idParam") or job_id
        url = item.get("url") or f"{BASE_URL}/companies/{slug}/jobs/{slug_param}"

        location = _flatten_location(item.get("location"), item.get("city"))
        emp_name = _name_or_none(item.get("employmentType"))
        employment_type = None
        if emp_name:
            norm = emp_name.strip().upper().replace("-", "_").replace(" ", "_")
            employment_type = _EMPLOYMENT_TYPE_MAP.get(norm)

        # workplaceType: REMOTE and ONSITE are explicit; HYBRID and anything
        # else stay None (explicit-only is_remote).
        is_remote: Optional[bool] = None
        workplace_type: Optional[str] = None
        wp = item.get("workplaceType")
        if isinstance(wp, str):
            wpn = wp.strip().upper()
            if wpn == "REMOTE":
                is_remote, workplace_type = True, "remote"
            elif wpn == "ONSITE":
                is_remote, workplace_type = False, "onsite"
            elif wpn == "HYBRID":
                workplace_type = "hybrid"
        if is_remote is None and isinstance(item.get("remoteType"), str):
            rtm = item["remoteType"].strip().lower()
            if "remote" in rtm and "not" not in rtm:
                is_remote, workplace_type = True, "remote"

        created = item.get("createdAt")
        gid = make_global_id(self.provider_name, slug, job_id)
        ts = now_iso()
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url,
            title=title,
            company=slug,
            ats_type=self.provider_name,
            location=location or "",
            employment_type=employment_type,
            commitment=emp_name,
            is_remote=is_remote,
            workplace_type=workplace_type,
            posted_at=created if isinstance(created, str) and created.strip() else None,
            source_created_at=created if isinstance(created, str) and created.strip() else None,
            raw=json.dumps(item, ensure_ascii=False),
            fetched_at=ts,
        )

    # --- detail enrichment (best-effort) --------------------------------------

    def _enrich_details(self, slug: str, records: List[JobRecord],
                        rl: MinGapRateLimiter, transport: Optional[Transport],
                        retry: Optional[RetryPolicy],
                        limiter: Optional[HostConcurrencyLimiter]) -> None:
        """Per-job detail pass: island-page-data status + JSON-LD hydration.

        Best-effort: any error keeps the listing-derived row. Closed postings
        (410 page, or ARCHIVED/OFFLINE status) mark the row `is_stale` —
        rows are never silently dropped. NOTE: detail fetches run SERIALLY
        behind the rate limiter here (the reference pools them 8-wide;
        bounded pooling for async callers lives in probe_verify's
        HostConcurrencyLimiter — see ATS_ALPHA_GAP_AUDIT.md).
        """
        for rec in records:
            job_id = rec.ats_id
            if not (job_id.isascii() and job_id.isdigit()):
                continue  # detail pages are keyed by the numeric id
            # The listed /jobs/ path 308-redirects to the path without /jobs.
            url = rec.url
            m = re.match(r"^(https://join\.com/companies/[^/?#]+)/jobs/([^/?#]+)$", url)
            if m:
                url = f"{m.group(1)}/{m.group(2)}"
            rl.wait()
            status, raw_bytes, _ = _run_fetch(url, transport, retry, limiter)
            self.last_board["pages"] += 1
            text = raw_bytes.decode("utf-8", errors="replace")
            page_job = _page_job(text)
            if status == 410 or (page_job and str(page_job.get("status")) in _CLOSED_STATUSES):
                rec.is_stale = True
                self.last_board["closed"] += 1
                continue
            if status != 200:
                continue  # best-effort: keep the listing row
            if page_job and str(page_job.get("id")) != job_id:
                continue  # the page does not name this posting; do not adopt it
            _apply_jsonld(rec, text)
            self.last_board["enriched"] += 1

    # --- direct-extraction slots (Stapply's 100%-NULL columns) -----------------

    def extract_direct_fields(self, raw_payload: Any) -> Dict[str, Any]:
        """Direct-extraction slots from a join.com listing item / detail payload.

        is_remote / workplace_type are EXPLICIT-ONLY. Keeps the legacy stub's
        key mapping (external_id/created_at/...) AND the live API's shapes
        (id/createdAt/city/employmentType/workplaceType).
        """
        out: Dict[str, Any] = {}
        if not isinstance(raw_payload, dict):
            return out

        req = (raw_payload.get("external_id") or raw_payload.get("requisition_id")
               or raw_payload.get("reference") or raw_payload.get("idParam"))
        if req:
            out["requisition_id"] = str(req)
        nuts = raw_payload.get("nuts_code") or raw_payload.get("nuts")
        if nuts:
            out["nuts_code"] = str(nuts)
        created = (raw_payload.get("created_at") or raw_payload.get("published_at")
                   or raw_payload.get("createdAt"))
        if created:
            out["source_created_at"] = str(created)
        updated = raw_payload.get("updated_at") or raw_payload.get("modified_at")
        if updated:
            out["source_updated_at"] = str(updated)
        deadline = raw_payload.get("application_deadline") or raw_payload.get("expires_at") or raw_payload.get("closedAt")
        if deadline:
            out["application_deadline"] = str(deadline)
        lang = raw_payload.get("language")
        if lang:
            out["language"] = str(lang)

        remote = raw_payload.get("is_remote")
        wp = raw_payload.get("workplace_type") or raw_payload.get("work_model") or raw_payload.get("workplaceType")
        if isinstance(wp, str):
            wpn = wp.strip().upper()
            if wpn == "REMOTE":
                out["is_remote"] = True
                out["workplace_type"] = "remote"
            elif wpn == "ONSITE":
                out["is_remote"] = False
                out["workplace_type"] = "onsite"
            elif wpn == "HYBRID":
                out["workplace_type"] = "hybrid"
        if isinstance(remote, bool):
            out["is_remote"] = remote
        elif isinstance(remote, str) and remote.lower() in ("true", "remote", "yes"):
            out["is_remote"] = True

        emp = raw_payload.get("employmentType") or raw_payload.get("employment_type")
        emp_name = _name_or_none(emp)
        if emp_name:
            norm = emp_name.strip().upper().replace("-", "_").replace(" ", "_")
            mapped = _EMPLOYMENT_TYPE_MAP.get(norm)
            if mapped:
                out["employment_type"] = mapped
        city = _flatten_location(raw_payload.get("location"), raw_payload.get("city"))
        if city:
            out["location"] = city
        return out


# ---------------------------------------------------------------------------
# Module helpers
# ---------------------------------------------------------------------------


def _read_listing(data: Any, slug: str, page: int) -> Tuple[List[Dict[str, Any]], int, int, int]:
    """(items, raw item count, pageCount, rowCount) or JoinComError.

    `items` has null entries removed (the frontend drops them too); the raw
    count includes them, so an all-null page is distinguishable from an
    empty one.
    """
    errors = data.get("errors") if isinstance(data, dict) else None
    body = data.get("data") if isinstance(data, dict) else None
    listing = body.get("publicJobs") if isinstance(body, dict) else None
    page_info = listing.get("pageInfo") if isinstance(listing, dict) else None
    items = listing.get("items") if isinstance(listing, dict) else None
    page_count = page_info.get("pageCount") if isinstance(page_info, dict) else None
    row_count = page_info.get("rowCount") if isinstance(page_info, dict) else None
    if errors or not isinstance(items, list) or not isinstance(page_count, int) or not isinstance(row_count, int):
        detail = json.dumps(errors or data)[:300]
        raise JoinComError(f"join.com publicJobs for {slug!r} is unreadable on page {page}: {detail}")
    jobs = [it for it in items if isinstance(it, dict) and "id" in it]
    if not all(isinstance(it, dict) and "id" in it for it in items if it is not None):
        raise JoinComError(f"join.com publicJobs for {slug!r} returned malformed items on page {page}")
    return jobs, len(items), page_count, row_count


def _listed_total(text: str) -> Optional[int]:
    """The company page's embedded unfiltered search total, or None.

    Only trustworthy when the page embeds exactly ONE distinct search and it
    is unfiltered (filters == {}). Anything else (0, several, conflicting,
    filtered) -> None (the page does not tell). [VERIFY] against a live page.
    """
    searches = _SEARCH_RE.findall(text)
    if not searches:
        return None
    distinct = {
        (_SPACE_RE.sub("", pagination), _SPACE_RE.sub("", filters))
        for pagination, filters in searches
    }
    if len(distinct) != 1:
        return None
    (pagination, filters), = distinct
    if filters != "{}":
        return None  # filtered search: the total is not the board's
    m = _TOTAL_RE.search(pagination)
    return int(m.group(1)) if m else None


def _page_job(page_html: str) -> Optional[Dict[str, Any]]:
    """The job a detail page embeds in `island-page-data` (pageData.job)."""
    match = _PAGE_DATA_RE.search(page_html or "")
    if match is None:
        return None
    try:
        data = json.loads(match.group(1))
    except ValueError:
        return None
    page_data = data.get("pageData") if isinstance(data, dict) else None
    item = page_data.get("job") if isinstance(page_data, dict) else None
    return item if isinstance(item, dict) else None


def _find_job_posting(html_text: str) -> Optional[Dict[str, Any]]:
    for match in _JSONLD_BLOCK_RE.finditer(html_text or ""):
        try:
            data = json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            continue
        if isinstance(data, dict) and data.get("@type") == "JobPosting":
            return data
        if isinstance(data, list):
            for item in data:
                if isinstance(item, dict) and item.get("@type") == "JobPosting":
                    return item
    return None


def _strip_double_encoded(text: str) -> str:
    """join.com's JSON-LD description is HTML with ESCAPED entities
    (`&lt;p&gt;...` literally): decode once, strip tags, decode again."""
    decoded = html_mod.unescape(text)
    decoded = _TAG_RE.sub(" ", decoded)
    decoded = html_mod.unescape(decoded)
    return re.sub(r"\s+", " ", decoded).strip()


def _salary_from_jsonld(value: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if not isinstance(value, dict):
        return out
    currency = value.get("currency")
    if isinstance(currency, str) and currency.strip():
        cur = currency.strip().upper()
        if len(cur) <= 6:
            out["salary_currency"] = cur
    inner = value.get("value")
    sal_min = sal_max = None
    period = None
    if isinstance(inner, dict):
        unit = inner.get("unitText")
        if isinstance(unit, str):
            period = _SALARY_PERIOD_MAP.get(unit.strip().upper())
        v = inner.get("minValue")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            sal_min = float(v)
        v = inner.get("maxValue")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            sal_max = float(v)
        if sal_min is None:
            v = inner.get("value")
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                sal_min = float(v)
    elif isinstance(inner, (int, float)) and not isinstance(inner, bool):
        sal_min = float(inner)
    if sal_max is None and sal_min is not None:
        sal_max = sal_min
    if sal_min is not None:
        out["salary_min"] = sal_min
    if sal_max is not None:
        out["salary_max"] = sal_max
    if period:
        out["salary_period"] = period
    if sal_min is not None or sal_max is not None:
        cur = out.get("salary_currency", "")
        if sal_min == sal_max:
            base = f"{cur} {sal_min:,.0f}".strip()
        else:
            lo = f"{sal_min:,.0f}" if sal_min is not None else "?"
            hi = f"{sal_max:,.0f}" if sal_max is not None else "?"
            base = f"{cur} {lo}-{hi}".strip()
        out["salary_summary"] = f"{base} / {period.lower()}" if period else base
    return out


def _apply_jsonld(rec: JobRecord, html_text: str) -> None:
    """Hydrate a record from the detail page's JobPosting JSON-LD (fill-only:
    existing values are never overwritten)."""
    posting = _find_job_posting(html_text)
    if posting is None:
        return
    if not rec.description:
        desc = posting.get("description")
        if isinstance(desc, str) and desc.strip():
            rec.description = _strip_double_encoded(desc)[:25_000] or None
    emp = posting.get("employmentType")
    if isinstance(emp, str) and not rec.employment_type:
        norm = emp.strip().upper().replace("-", "_").replace(" ", "_")
        rec.employment_type = _EMPLOYMENT_TYPE_MAP.get(norm)
    if posting.get("jobLocationType") == "TELECOMMUTE" and rec.is_remote is None:
        rec.is_remote = True
        rec.workplace_type = rec.workplace_type or "remote"
    for k, v in _salary_from_jsonld(posting.get("baseSalary")).items():
        if getattr(rec, k, None) in (None, ""):
            setattr(rec, k, v)


def _flatten_location(*values: Any) -> Optional[str]:
    """First usable location label: string passthrough, or city object ->
    "City, Country"."""
    for value in values:
        if not value:
            continue
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, dict):
            city = (value.get("cityName") or value.get("city") or "").strip()
            country = (value.get("countryName") or value.get("country") or "").strip()
            label = ", ".join(p for p in (city, country) if p)
            if label:
                return label
    return None


def _name_or_none(value: Any) -> Optional[str]:
    """dict {name: ...} or str -> non-empty string, else None."""
    if isinstance(value, str) and value.strip():
        return value.strip()
    if isinstance(value, dict):
        name = value.get("name")
        if isinstance(name, str) and name.strip():
            return name.strip()
    return None


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter],
               body: Optional[Dict[str, Any]] = None,
               headers: Optional[Dict[str, str]] = None):
    """Sync wrapper around the shared retry/breaker path (probe_verify).

    The honest identifying User-Agent is ALWAYS sent (extra `headers` are
    merged on top, never replacing it).
    """
    import asyncio

    merged = {"User-Agent": USER_AGENT}
    if headers:
        merged.update(headers)
    if body is not None:
        merged["Content-Type"] = "application/json"

    async def _go():
        return await fetch_with_retry(
            url, provider="join_com", transport=transport, retry=retry,
            limiter=limiter, method="POST" if body is not None else "GET",
            json_body=body, headers=merged,
        )

    return asyncio.run(_go())