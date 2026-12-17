#!/usr/bin/env python3
"""
Radancy TalentBrew board adapter — bidirectional walk, fail-closed.

TalentBrew is the career-site product large employers put in front of their
ATS on their OWN domain (jobs.citi.com, careers.unitedhealthgroup.com,
jobs.aus.com — including Spectrum, 1,276 jobs in the 527 net-new set). Every
site exposes the same two public resources (alpha ported in spirit from
kalil0321/ats-scrapers `talentbrew.py`, MIT, Copyright (c) 2026 Kalil
Bouzigues — re-expressed as original code; see ATS_ALPHA_GAP_AUDIT.md):

  1. SEARCH — `GET https://{host}/search-jobs/results?CurrentPage=N&RecordsPerPage=500&...`
     returning the result list as an HTML fragment wrapped in JSON. The
     fragment carries `data-total-results` / `data-total-pages` and one
     `<a href="/job/{city}/{title}/{org}/{id}" data-job-id>` per posting.
     The endpoint only answers with the FULL parameter set the site's own
     search form sends [VERIFY per tenant].
  2. DETAIL — a page per posting with a schema.org JobPosting JSON-LD block
     (description, posting date, employer, structured address, employment
     type, ATS requisition id); sites without the block still show the
     description in an `ats-description` element. The list carries ONLY
     title/location/link — everything else comes from the detail page, so
     the detail of every posting is read on every run.

THE BIDIRECTIONAL WALK (the key alpha):
  * a search STOPS RETURNING ROWS after 10,000 postings in whatever order it
    is sorted (RESULT_CAP);
  * a site above that size is read TWICE — newest first, then oldest first —
    until the two walks MEET (a walk-2 page whose postings walk 1 already
    read); up to 20,000 postings;
  * above that a warning is recorded with the announced total;
  * FAIL-CLOSED coverage rules: a page that repeats already-read postings
    without adding a new one fails the walk (search looped), and walks that
    collect far fewer distinct postings than the site announced fail too
    (the announced total counts a posting once per LOCATION, so a complete
    walk can be somewhat short — a documented tolerance covers that).

Robots note: most TalentBrew sites DISALLOW `/search-jobs/` for every agent
in robots.txt. The caller's policy layer reads robots upstream (AGENTS.md);
when /search-jobs/ is disallowed, the site is listed from its SITEMAP
instead — route those tenants through the `career_site` walker (same
JSON-LD extraction), not this adapter.

`detect()` is False by design (employer-branded domains; provider-specified
via `--provider talentbrew`). [VERIFY] markers flag the sort parameter,
the full search-form parameter set, and the shortfall tolerance.

Live: `python3 adapters/live_runner.py --provider talentbrew --url https://jobs.example.com --limit N --live`.
"""

from __future__ import annotations

import html as html_mod
import json
import re
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urlparse

from .base import BoardAdapter, JobRecord
from .probe_verify import (
    HostConcurrencyLimiter,
    MinGapRateLimiter,
    RetryPolicy,
    Transport,
    fetch_with_retry,
)
from .registry import register

RECORDS_PER_PAGE = 500
RESULT_CAP = 10_000            # the search stops returning rows past this
MAX_TOTAL = 20_000             # two walks meet: the coverage ceiling
MAX_WALK_PAGES = 40            # 40 x 500 = 20K ceiling guard
SHORTFALL_TOLERANCE = 0.5      # [VERIFY] "far fewer" threshold (per-location counts)
DEFAULT_GAP_S = 3.0

# Oldest-first sort for walk 2 [VERIFY key/value against a live tenant form].
_OLDEST_SORT: Dict[str, str] = {"SortOrder": "OldestFirst"}

_TOTAL_RESULTS_RE = re.compile(r'data-total-results=["\'](\d+)["\']', re.I)
_TOTAL_PAGES_RE = re.compile(r'data-total-pages=["\'](\d+)["\']', re.I)
_LINK_RE = re.compile(r"<a\b[^>]*\bdata-job-id=[\"']([^\"']+)[\"'][^>]*>([\s\S]*?)</a>", re.I)
_HREF_RE = re.compile(r'\bhref=["\']([^"\']+)["\']', re.I)
_TAG_RE = re.compile(r"<[^>]+>")
_JOB_PATH_RE = re.compile(r"^/job/([^/]+)/([^/]+)/([^/]+)/([^/?#]+)")


class TalentBrewError(RuntimeError):
    """A TalentBrew walk failed closed (looped page / unprovable coverage)."""


def _strip(text: Any) -> str:
    out = _TAG_RE.sub(" ", str(text or ""))
    out = html_mod.unescape(out)
    return re.sub(r"\s+", " ", out).strip()


def parse_fragment(text: str) -> Tuple[List[Dict[str, str]], Optional[int], Optional[int]]:
    """(entries, total_results, total_pages) from a search fragment.

    entries: {job_id, url_path, title, city?, org?} — the list carries ONLY
    these; everything else comes from the detail page.
    """
    entries: List[Dict[str, str]] = []
    for m in _LINK_RE.finditer(text or ""):
        job_id = m.group(1).strip()
        href_m = _HREF_RE.search(m.group(0))
        href = href_m.group(1).strip() if href_m else ""
        title = _strip(m.group(2))
        entry = {"job_id": job_id, "url_path": href, "title": title}
        pm = _JOB_PATH_RE.match(href.split("?")[0])
        if pm:
            entry["city"] = pm.group(1)
            entry["org"] = pm.group(3)
        entries.append(entry)
    tr = _TOTAL_RESULTS_RE.search(text or "")
    tp = _TOTAL_PAGES_RE.search(text or "")
    return entries, (int(tr.group(1)) if tr else None), (int(tp.group(1)) if tp else None)


def _unwrap_fragment(raw_bytes: bytes) -> Optional[str]:
    """The search answers with an HTML fragment WRAPPED IN JSON [VERIFY keys]."""
    text = raw_bytes.decode("utf-8", errors="replace")
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return text if "<" in text else None
    if isinstance(payload, dict):
        for key in ("results", "data", "html", "fragment", "HtmlResults", "Results"):
            v = payload.get(key)
            if isinstance(v, str):
                return v
    if isinstance(payload, str):
        return payload
    return None


def _apply_posting(rec: JobRecord, posting: Dict[str, Any]) -> None:
    """Fill-only hydration from a detail-page JobPosting (list was thin)."""
    from .canonical45 import is_real_requisition_id

    desc = posting.get("description")
    if isinstance(desc, str) and desc.strip() and not rec.description:
        rec.description = desc.strip()
    if not rec.posted_at:
        dp = posting.get("datePosted")
        if isinstance(dp, str) and dp.strip():
            rec.posted_at = dp.strip()
    if not rec.requisition_id:
        ident = posting.get("identifier")
        if isinstance(ident, dict):
            ident = ident.get("value")
        rid = is_real_requisition_id(ident)
        if rid:
            rec.requisition_id = rid
    org = posting.get("hiringOrganization")
    if isinstance(org, dict):
        name = org.get("name")
        if isinstance(name, str) and name.strip() and not rec.company:
            rec.company = name.strip()
    emp = posting.get("employmentType")
    if isinstance(emp, list) and emp:
        emp = emp[0]
    if isinstance(emp, str) and emp.strip() and not rec.employment_type:
        from .company_pages import _SR_EMPLOYMENT_MAP
        norm = emp.strip().lower().replace("-", "_").replace(" ", "_")
        rec.employment_type = _SR_EMPLOYMENT_MAP.get(norm)
    if posting.get("jobLocationType") == "TELECOMMUTE" and rec.is_remote is None:
        rec.is_remote = True
        rec.workplace_type = rec.workplace_type or "remote"
    if not rec.country_iso:
        loc = posting.get("jobLocation")
        if isinstance(loc, list) and loc:
            loc = loc[0]
        if isinstance(loc, dict):
            addr = loc.get("address") if isinstance(loc.get("address"), dict) else loc
            country = addr.get("addressCountry")
            if isinstance(country, str) and country.strip():
                up = country.strip().upper()
                if len(up) == 2 and up.isalpha():
                    rec.country_iso = up


@register
class TalentBrewAdapter(BoardAdapter):
    provider_name = "talentbrew"

    def __init__(self) -> None:
        self.last_board: Dict[str, Any] = {}

    @staticmethod
    def detect(url: str) -> bool:
        # Employer-branded domains: no reliable URL pattern (by design).
        return False

    @staticmethod
    def _resolve_host(slug: str) -> str:
        s = (slug or "").strip()
        if not s:
            raise TalentBrewError("empty talentbrew slug")
        if s.lower().startswith("http"):
            parsed = urlparse(s)
            if not parsed.netloc:
                raise TalentBrewError(f"not a usable talentbrew URL: {slug!r}")
            return f"{parsed.scheme}://{parsed.netloc}"
        return f"https://{s}"

    def _search_url(self, host: str, page: int, sort: Optional[Dict[str, str]]) -> str:
        # [VERIFY] the endpoint only answers with the site's full search-form
        # parameter set; the base set + sort is what we send.
        url = (f"{host}/search-jobs/results?CurrentPage={page}"
               f"&RecordsPerPage={RECORDS_PER_PAGE}")
        for key, value in (sort or {}).items():
            url += f"&{key}={value}"
        return url

    def _fetch_page(self, host: str, page: int, sort: Optional[Dict[str, str]],
                    rl: MinGapRateLimiter, transport, retry, limiter) -> Optional[str]:
        rl.wait()
        status, raw_bytes, _ = _run_fetch(self._search_url(host, page, sort),
                                          transport, retry, limiter)
        self.last_board["pages"] += 1
        if status != 200:
            self.last_board["errors"].append(f"search HTTP {status} page {page}")
            return None
        return _unwrap_fragment(raw_bytes)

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
        """Bidirectional walk (newest -> oldest until they meet), fail-closed."""
        host = self._resolve_host(slug)
        rl = rate_limiter or MinGapRateLimiter(DEFAULT_GAP_S)
        self.last_board = {"host": host, "pages": 0, "announced": None,
                           "walks": 0, "met": False, "cap_reached": False,
                           "shortfall_warn": False, "above_ceiling": False,
                           "details_read": 0, "closed": 0, "items": 0,
                           "errors": []}

        jobs: Dict[str, Dict[str, str]] = {}
        total_results: Optional[int] = None
        total_pages: Optional[int] = None

        # --- walk 1: newest first ------------------------------------------------
        walked1: Set[str] = set()
        pages = total_pages or MAX_WALK_PAGES
        stopped = self._walk(host, jobs, walked1, None, pages, rl,
                             transport, retry, limiter, sort=None)
        self.last_board["walks"] = 1
        total_results, total_pages = stopped  # (announced, pages) from walk 1
        if total_pages:
            pages = min(total_pages, MAX_WALK_PAGES)

        # --- walk 2: oldest first, until the walks MEET (only past the cap) -------
        announced = total_results if total_results is not None else len(jobs)
        if announced > RESULT_CAP or len(jobs) >= RESULT_CAP:
            self.last_board["cap_reached"] = True
            if announced > MAX_TOTAL:
                self.last_board["above_ceiling"] = True
                self.last_board["errors"].append(
                    f"announced {announced} > {MAX_TOTAL} coverage ceiling — "
                    f"read is INCOMPLETE; route the remainder to review")
            walked2: Set[str] = set()
            self._walk(host, jobs, walked2, walked1, pages, rl,
                       transport, retry, limiter, sort=_OLDEST_SORT, meet=True)
            self.last_board["walks"] = 2
            self.last_board["met"] = self.last_board.get("met", False)

        # --- fail-closed coverage check --------------------------------------------
        if total_results is not None and total_results > 0:
            distinct = len(jobs)
            if distinct < total_results * (1.0 - SHORTFALL_TOLERANCE):
                raise TalentBrewError(
                    f"TalentBrew {host}: walks collected {distinct} distinct "
                    f"postings but the site announced {total_results} — far "
                    f"fewer; failing closed (never a partial board)")
            if distinct < total_results:
                # Announced counts a posting once per LOCATION: a complete walk
                # can be somewhat short. Warn, don't fail.
                self.last_board["shortfall_warn"] = True

        records: List[JobRecord] = []
        for job_id, entry in jobs.items():
            rec = self._record_from_entry(host, entry)
            if rec is not None:
                records.append(rec)
            if limit is not None and len(records) >= limit:
                break
        self.last_board["announced"] = total_results
        self.last_board["items"] = len(records)

        if include_details and records:
            self._hydrate_details(records, rl, transport, retry, limiter)
        return records

    def _walk(self, host: str, jobs: Dict[str, Dict[str, str]], walked: Set[str],
              other_walked: Optional[Set[str]], pages: int, rl: MinGapRateLimiter,
              transport, retry, limiter, sort: Optional[Dict[str, str]],
              meet: bool = False) -> Tuple[Optional[int], Optional[int]]:
        """Read pages 1..pages of one sort order into `jobs`.

        Ends at an empty page, the RESULT_CAP, (in walk 2 with `meet`) a page
        whose postings the other walk already read, or MAX_WALK_PAGES.
        FAIL-CLOSED: a non-empty page that adds no new posting and is not the
        meet condition raises TalentBrewError (the search looped).
        """
        total_results: Optional[int] = None
        total_pages: Optional[int] = None
        for page in range(1, min(pages, MAX_WALK_PAGES) + 1):
            if len(walked) >= RESULT_CAP:
                return total_results, total_pages
            fragment = self._fetch_page(host, page, sort, rl, transport, retry, limiter)
            if fragment is None:
                return total_results, total_pages
            entries, tr, tp = parse_fragment(fragment)
            if total_results is None and tr is not None:
                total_results = tr
            if total_pages is None and tp is not None:
                total_pages = tp
            if not entries:
                return total_results, total_pages  # empty page -> natural end
            if meet and other_walked is not None and all(e["job_id"] in other_walked for e in entries):
                self.last_board["met"] = True
                return total_results, total_pages  # the walks met
            new = 0
            for entry in entries:
                jid = entry["job_id"]
                if jid in jobs:
                    continue
                jobs[jid] = entry
                walked.add(jid)
                new += 1
            # Fail-closed FIRST: a non-empty page that adds nothing new means
            # the search looped — even on the last announced page.
            if new == 0:
                raise TalentBrewError(
                    f"TalentBrew {host}: page {page} repeated already-read "
                    f"postings without adding a new one (search looped) — "
                    f"failing closed")
            # Then the announced page count ends the walk naturally.
            if total_pages is not None and page >= total_pages:
                return total_results, total_pages
        return total_results, total_pages

    # --- record mapping ---------------------------------------------------------

    def _record_from_entry(self, host: str, entry: Dict[str, str]) -> Optional[JobRecord]:
        from .base import make_global_id, make_uuid, now_iso

        job_id = entry.get("job_id")
        title = entry.get("title")
        if not job_id or not title:
            return None
        url_path = entry.get("url_path") or ""
        url = url_path if url_path.startswith("http") else f"{host}{url_path}"
        gid = make_global_id(self.provider_name, host, job_id)
        ts = now_iso()
        city = entry.get("city") or ""
        org = entry.get("org") or ""
        return JobRecord(
            global_id=gid,
            uuid=make_uuid(self.provider_name, gid, ts),
            ats_id=job_id,
            url=url,
            title=title,
            company=org.replace("-", " ").title() if org else "",
            ats_type=self.provider_name,
            location=city.replace("-", " ").title() if city else "",
            # The list carries ONLY title/location/link: description, posted,
            # country, employment type and requisition come from the detail
            # page (read for every posting on every run).
            description="",
            is_remote=None,   # EXPLICIT-ONLY (detail TELECOMMUTE fills it)
            raw=json.dumps(entry, ensure_ascii=False),  # the list entry as served
            fetched_at=ts,
        )

    def _hydrate_details(self, records: List[JobRecord], rl: MinGapRateLimiter,
                         transport, retry, limiter) -> None:
        from .jsonld_fallback import extract_job_postings
        from .personio import extract_block_text

        for rec in records:
            if not rec.url:
                continue
            rl.wait()
            status, raw_bytes, _ = _run_fetch(rec.url, transport, retry, limiter)
            self.last_board["pages"] += 1
            self.last_board["details_read"] += 1
            if status in (404, 410):
                rec.is_stale = True  # removed posting: row kept, closure recorded
                self.last_board["closed"] += 1
                continue
            if status != 200:
                continue  # best-effort: the list row stands
            text = raw_bytes.decode("utf-8", errors="replace")
            postings = extract_job_postings(text)
            if postings:
                _apply_posting(rec, postings[0][0])
            elif not rec.description:
                # Sites without the JSON-LD block still show an
                # `ats-description` element.
                desc = extract_block_text(text, "ats-description")
                if desc:
                    rec.description = desc


def _run_fetch(url: str, transport: Optional[Transport], retry: Optional[RetryPolicy],
               limiter: Optional[HostConcurrencyLimiter]):
    """Sync wrapper around the shared retry/breaker path (probe_verify)."""
    import asyncio

    async def _go():
        return await fetch_with_retry(
            url, provider="talentbrew", transport=transport, retry=retry, limiter=limiter,
        )

    return asyncio.run(_go())