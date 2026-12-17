#!/usr/bin/env python3
"""
Offline tests for the Wave-2 long-tail adapters: ashby, lever, recruitee,
workable (Batch A) + bite, breezy, onlyfy, paylocity (Batch B).

No live network: mocked transports with recorded-shape payloads.
Run:  python3 test_wave2_adapters.py
"""

from __future__ import annotations

import gzip
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, ashby, lever, recruitee, workable,
    bite, breezy, onlyfy, paylocity, canonical45,
)
from jobcrawl.hydration.adapters.probe_verify import MinGapRateLimiter  # noqa: E402

PASS = 0
FAIL = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok   : {name}")
    else:
        FAIL += 1
        print(f"  FAIL : {name} {detail}")


def noop_rl() -> MinGapRateLimiter:
    return MinGapRateLimiter(0.0, sleeper=lambda s: None)


def reset_breakers() -> None:
    """Clear the module-level breaker/backoff state between tests.

    Several tests intentionally drive 403/302/404 paths; the per-provider
    circuit breaker (failure_threshold=5) would otherwise open ACROSS tests
    and mask the doctrine under test. Test-only state reset — probe_verify
    itself is untouched.
    """
    import jobcrawl.hydration.adapters.probe_verify as pv
    pv._HOST_BREAKERS.clear()
    pv._PROVIDER_BREAKERS.clear()
    pv._DEFAULT_HOST_BACKOFF._until.clear()
    pv._DEFAULT_HOST_BACKOFF._streak.clear()


class MockTransport:
    """async (url, headers, method, body) -> (status, bytes, headers)."""

    def __init__(self, routes: List[Tuple[str, Any]]):
        self.routes = routes
        self.requests: List[Dict[str, Any]] = []

    async def __call__(self, url, headers, method, body):
        body_dict = json.loads(body.decode("utf-8")) if body else None
        self.requests.append({"url": url, "method": method, "body": body_dict,
                              "headers": dict(headers or {})})
        for needle, handler in self.routes:
            if needle in url:
                result = handler(url, method, body_dict)
                if result is None:
                    continue
                if len(result) == 3:
                    status, payload, resp_headers = result
                else:
                    status, payload = result
                    resp_headers = {"Content-Type": "application/json"}
                if isinstance(payload, (dict, list)):
                    payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                elif isinstance(payload, str):
                    payload = payload.encode("utf-8")
                return status, payload, resp_headers
        return 404, b"{}", {"Content-Type": "application/json"}


def contract_ok(rec) -> bool:
    d = canonical45.to_canonical_45(rec)
    return canonical45.validate_canonical_45(d) == []


# ---------------------------------------------------------------------------
# Ashby
# ---------------------------------------------------------------------------

ASHBY_ITEM = {
    "id": "abc-123", "title": "Rocket Engineer",
    "location": "Vandenberg AFB, CA",
    "secondaryLocations": [{"location": "Los Angeles, CA"}, {"location": "Vandenberg AFB, CA"}],
    "department": "Flight", "team": "Propulsion",
    "workplaceType": "Hybrid", "employmentType": "Full Time",
    "descriptionPlain": "Build rockets.", "descriptionHtml": "<p>Build rockets.</p>",
    "publishedDate": "2026-11-01T00:00:00.000Z",
    "jobUrl": "https://jobs.ashbyhq.com/acme/abc-123",
    "applyUrl": "https://jobs.ashbyhq.com/acme/abc-123/apply",
    "compensation": {"list": {"min": 150000, "max": 200000, "currency": "usd", "interval": "YEAR"}},
}


def test_ashby_api_and_fallbacks() -> None:
    check("ashby detect", ashby.AshbyAdapter.detect("https://jobs.ashbyhq.com/whatnot"))
    check("ashby no detect on branded", ashby.AshbyAdapter.detect("https://careers.acme.com/x") is False)

    def api(url, method, body):
        return 200, {"jobPostings": [dict(ASHBY_ITEM)]}

    tp = MockTransport([("api.ashbyhq.com", api)])
    ad = ashby.AshbyAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("ashby one request", len(tp.requests) == 1 and "includeCompensation=true" in tp.requests[0]["url"])
    r0 = recs[0]
    check("ashby multi-location primary-first", r0.locations == "Vandenberg AFB, CA | Los Angeles, CA"
          and r0.location == "Vandenberg AFB, CA", repr(r0.locations))
    check("ashby hybrid -> is_remote None + workplace", r0.is_remote is None and r0.workplace_type == "hybrid")
    check("ashby compensation mapped", r0.salary_min == 150000.0 and r0.salary_max == 200000.0
          and r0.salary_currency == "USD" and r0.salary_period == "YEAR")
    check("ashby descriptionPlain preferred", r0.description == "Build rockets.")
    check("ashby employment Full Time -> FULL_TIME", r0.employment_type == "FULL_TIME")
    check("ashby apply_url kept when != jobUrl", r0.apply_url.endswith("/apply"))
    check("ashby 45-key contract", contract_ok(r0))

    # API 404 -> embed fallback answers.
    def api404(url, method, body):
        return 404, b"{}"

    def embed(url, method, body):
        check("ashby embed query sent", "embed=js" in url)
        return 200, '<script>window.__appData = {"pageProps": {"jobPostings": [' + json.dumps(ASHBY_ITEM) + ']}};</script>'

    tp2 = MockTransport([("api.ashbyhq.com", api404), ("jobs.ashbyhq.com", embed)])
    ad2 = ashby.AshbyAdapter()
    recs2 = ad2.fetch_jobs("whatnot", transport=tp2, rate_limiter=noop_rl())
    check("ashby embed fallback used", ad2.last_board["source"] == "embed" and len(recs2) == 1)

    # Both 404 -> board_not_found.
    tp3 = MockTransport([("api.ashbyhq.com", api404), ("jobs.ashbyhq.com", api404)])
    ad3 = ashby.AshbyAdapter()
    try:
        ad3.fetch_jobs("gone", transport=tp3, rate_limiter=noop_rl())
        check("ashby both-404 raises", False)
    except ashby.AshbyError as exc:
        check("ashby both-404 raises board_not_found", "board_not_found" in str(exc))

    # Empty list -> ok empty board. Unreadable 200 -> error (never empty-looking).
    tp4 = MockTransport([("api.ashbyhq.com", lambda u, m, b: (200, {"jobPostings": []}))])
    ad4 = ashby.AshbyAdapter()
    recs4 = ad4.fetch_jobs("empty", transport=tp4, rate_limiter=noop_rl())
    check("ashby empty board ok", recs4 == [] and ad4.last_board["empty_board"] is True)

    tp5 = MockTransport([("api.ashbyhq.com", lambda u, m, b: (200, {"jobPostings": [{"nope": 1}]}))])
    ad5 = ashby.AshbyAdapter()
    try:
        ad5.fetch_jobs("weird", transport=tp5, rate_limiter=noop_rl())
        check("ashby unreadable listing raises", False)
    except ashby.AshbyError:
        check("ashby unreadable listing raises (never empty-looking)", True)

    # isListed false -> is_stale.
    tp6 = MockTransport([("api.ashbyhq.com", lambda u, m, b: (200, {"jobPostings": [dict(ASHBY_ITEM, isListed=False)]}))])
    ad6 = ashby.AshbyAdapter()
    recs6 = ad6.fetch_jobs("acme", transport=tp6, rate_limiter=noop_rl())
    check("ashby isListed false -> is_stale", recs6[0].is_stale is True)


# ---------------------------------------------------------------------------
# Lever
# ---------------------------------------------------------------------------

LEVER_ITEM = {
    "id": "abc-1", "text": "Backend Engineer",
    "hostedUrl": "https://jobs.lever.co/acme/abc-1",
    "applyUrl": "https://jobs.lever.co/acme/abc-1/apply",
    "createdAt": 1739403609768,
    "categories": {"commitment": "Full-Time", "location": "Munich",
                   "allLocations": ["Munich", "Berlin"], "department": "Eng", "team": "Core",
                   "level": "Senior"},
    "descriptionPlain": "Build APIs.",
    "workplaceType": "remote",
    "salaryRange": {"min": 90000, "max": 120000, "currency": "EUR", "interval": "1-YEAR"},
    "country": "DE",
}


def test_lever_regions_and_mapping() -> None:
    check("lever detect us", lever.LeverAdapter.detect("https://jobs.lever.co/acme"))
    check("lever detect eu", lever.LeverAdapter.detect("https://jobs.eu.lever.co/acme"))
    check("lever resolve bare", lever.LeverAdapter._resolve("acme") == ("acme", "us"))
    check("lever resolve pipe", lever.LeverAdapter._resolve("acme|eu") == ("acme", "eu"))
    check("lever resolve eu url", lever.LeverAdapter._resolve("https://jobs.eu.lever.co/acme") == ("acme", "eu"))

    def api(url, method, body):
        return 200, [dict(LEVER_ITEM)]

    tp = MockTransport([("api.lever.co", api)])
    ad = lever.LeverAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("lever us host used", "api.lever.co/v0/postings/acme?mode=json" in tp.requests[0]["url"])
    r0 = recs[0]
    check("lever hostedUrl + title", r0.url == "https://jobs.lever.co/acme/abc-1" and r0.title == "Backend Engineer")
    check("lever multi-location", r0.locations == "Munich | Berlin" and r0.location == "Munich")
    check("lever remote -> is_remote True", r0.is_remote is True and r0.workplace_type == "remote")
    check("lever commitment map + original kept", r0.employment_type == "FULL_TIME" and r0.commitment == "Full-Time")
    check("lever createdAt ms -> ISO", r0.posted_at == "2025-02-12T23:40:09Z")
    check("lever salary range+period", r0.salary_min == 90000.0 and r0.salary_period == "YEAR"
          and r0.salary_currency == "EUR")
    check("lever country DE", r0.country_iso == "DE")
    check("lever requisition stays NULL (no placeholder)", r0.requisition_id is None)
    check("lever 45-key contract", contract_ok(r0))

    # EU region via slug pipe -> eu host.
    tp2 = MockTransport([("api.eu.lever.co", api)])
    ad2 = lever.LeverAdapter()
    recs2 = ad2.fetch_jobs("acme|eu", transport=tp2, rate_limiter=noop_rl())
    check("lever eu host used", "api.eu.lever.co" in tp2.requests[0]["url"] and len(recs2) == 1)

    # 404 -> error naming the other region.
    tp3 = MockTransport([("lever.co", lambda u, m, b: (404, b"{}"))])
    ad3 = lever.LeverAdapter()
    try:
        ad3.fetch_jobs("acme", transport=tp3, rate_limiter=noop_rl())
        check("lever 404 raises", False)
    except lever.LeverError as exc:
        check("lever 404 names other region", "eu" in str(exc))

    # Non-list payload -> error.
    tp4 = MockTransport([("api.lever.co", lambda u, m, b: (200, {"error": "x"}))])
    ad4 = lever.LeverAdapter()
    try:
        ad4.fetch_jobs("acme", transport=tp4, rate_limiter=noop_rl())
        check("lever non-list raises", False)
    except lever.LeverError:
        check("lever non-list raises", True)


# ---------------------------------------------------------------------------
# Recruitee
# ---------------------------------------------------------------------------

RECRUITEE_OFFER = {
    "id": 4711, "slug": "senior-engineer", "title": "Senior Engineer",
    "company_name": "Monzo Bank",
    "url": "https://jobs.monzo.com/senior-engineer",
    "location": {"city": "London", "country": "GB", "lat": 51.5, "lng": -0.1},
    "remote": True,
    "employment_type_code": "fulltime_permanent",
    "category": "Engineering",
    "description": "<p>Build banking.</p>", "requirements": "<p>Rust &lt;3y</p>",
    "created_at": "2026-10-01T10:00:00Z", "updated_at": "2026-11-01T10:00:00Z",
    "careers_apply_url": "https://jobs.monzo.com/senior-engineer/apply",
    "salary": {"min": 90000, "max": 120000, "currency": "GBP"},
}


def test_recruitee_api_and_markers() -> None:
    check("recruitee detect", recruitee.RecruiteeAdapter.detect("https://monzo.recruitee.com"))
    check("recruitee no detect custom", recruitee.RecruiteeAdapter.detect("https://careers.acme.com") is False)

    def api(url, method, body):
        return 200, [dict(RECRUITEE_OFFER)]

    tp = MockTransport([("monzo.recruitee.com", api)])
    ad = recruitee.RecruiteeAdapter()
    recs = ad.fetch_jobs("monzo", transport=tp, rate_limiter=noop_rl())
    check("recruitee api url", tp.requests[0]["url"] == "https://monzo.recruitee.com/api/offers")
    r0 = recs[0]
    check("recruitee description composed (tags stripped, entities decoded)",
          r0.description == "Build banking.\n\nRust <3y", repr(r0.description))
    check("recruitee remote bool -> is_remote True", r0.is_remote is True)
    check("recruitee employment map", r0.employment_type == "FULL_TIME")
    check("recruitee location+country+lat/lon", r0.location == "London, GB" and r0.country_iso == "GB"
          and r0.lat == 51.5 and r0.lon == -0.1)
    check("recruitee posted + updated", r0.posted_at == "2026-10-01T10:00:00Z"
          and r0.source_updated_at == "2026-11-01T10:00:00Z")
    check("recruitee salary", r0.salary_min == 90000.0 and r0.salary_currency == "GBP")
    check("recruitee company_name", r0.company == "Monzo Bank")
    check("recruitee 45-key contract", contract_ok(r0))

    # Custom domain slug.
    tp2 = MockTransport([("careers.acme.com", api)])
    ad2 = recruitee.RecruiteeAdapter()
    recs2 = ad2.fetch_jobs("https://careers.acme.com", transport=tp2, rate_limiter=noop_rl())
    check("recruitee custom domain api path", tp2.requests[0]["url"] == "https://careers.acme.com/api/offers"
          and len(recs2) == 1)

    # 403 + "Public API disabled" -> error (employer opt-out).
    reset_breakers()  # 403 is retryable: keep the breaker from tripping mid-test
    tp3 = MockTransport([("monzo.recruitee.com", lambda u, m, b: (403, "Public API disabled"))])
    ad3 = recruitee.RecruiteeAdapter()
    try:
        ad3.fetch_jobs("monzo", transport=tp3, rate_limiter=noop_rl())
        check("recruitee api-disabled raises", False)
    except recruitee.RecruiteeError as exc:
        check("recruitee api-disabled raises (opt-out honored)", "public API disabled" in str(exc))

    # 403 other -> error.
    reset_breakers()
    tp4 = MockTransport([("monzo.recruitee.com", lambda u, m, b: (403, "Forbidden"))])
    ad4 = recruitee.RecruiteeAdapter()
    try:
        ad4.fetch_jobs("monzo", transport=tp4, rate_limiter=noop_rl())
        check("recruitee plain 403 raises", False)
    except recruitee.RecruiteeError:
        check("recruitee plain 403 raises", True)

    # Redirect to careers_not_hosted -> board gone.
    reset_breakers()
    tp5 = MockTransport([("monzo.recruitee.com", lambda u, m, b: (
        302, b"", {"Location": "https://recruitee.com/careers_not_hosted?x=1"}))])
    ad5 = recruitee.RecruiteeAdapter()
    try:
        ad5.fetch_jobs("monzo", transport=tp5, rate_limiter=noop_rl())
        check("recruitee closed-site raises", False)
    except recruitee.RecruiteeError as exc:
        check("recruitee closed-site raises (no longer hosted)", "no longer hosted" in str(exc))


# ---------------------------------------------------------------------------
# Workable
# ---------------------------------------------------------------------------

WORKABLE_JOB = {
    "shortcode": "abc-123", "title": "Platform Engineer",
    "location": "Berlin, Germany", "department": "Platform",
    "type": "Full-Time", "telecommuting": True,
    "published": "2026-09-15",
    "description": "<p>Run the platform.</p>",
    "url": "https://apply.workable.com/acme/j/abc-123/",
}


def test_workable_widget_and_markdown() -> None:
    check("workable detect", workable.WorkableAdapter.detect("https://apply.workable.com/acme"))
    check("workable employment patterns",
          workable._employment_from("Full-Time") == "FULL_TIME"
          and workable._employment_from("part time") == "PART_TIME"
          and workable._employment_from("fixed-term") == "CONTRACT"
          and workable._employment_from("Internship") == "INTERN"
          and workable._employment_from("Weird") is None)

    def widget(url, method, body):
        return 200, {"name": "Acme GmbH", "jobs": [dict(WORKABLE_JOB)]}

    tp = MockTransport([("apply.workable.com", widget)])
    ad = workable.WorkableAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("workable details=true requested", "details=true" in tp.requests[0]["url"])
    r0 = recs[0]
    check("workable company from payload.name", r0.company == "Acme GmbH")
    check("workable telecommuting -> is_remote True", r0.is_remote is True)
    check("workable employment + commitment", r0.employment_type == "FULL_TIME" and r0.commitment == "Full-Time")
    check("workable location string", r0.location == "Berlin, Germany")
    check("workable description from widget", r0.description == "<p>Run the platform.</p>")
    check("workable 45-key contract", contract_ok(r0))

    # Widget omits the body -> .md fallback (cut at ## Apply).
    def widget_nobody(url, method, body):
        return 200, {"name": "Acme", "jobs": [dict(WORKABLE_JOB, description="")]}

    def md(url, method, body):
        return 200, "Intro.\n## Description\nFull markdown body.\n## Apply\n[Apply](https://apply.workable.com/x)\n"

    tp2 = MockTransport([("apply.workable.com/api", widget_nobody), ("/jobs/view/", md)])
    ad2 = workable.WorkableAdapter()
    recs2 = ad2.fetch_jobs("acme", transport=tp2, rate_limiter=noop_rl())
    check("workable .md fallback fills description", recs2[0].description == "Full markdown body.",
          repr(recs2[0].description))

    # .md 410 -> is_stale (row kept).
    tp3 = MockTransport([("apply.workable.com/api", widget_nobody),
                         ("/jobs/view/", lambda u, m, b: (410, b"gone"))])
    ad3 = workable.WorkableAdapter()
    recs3 = ad3.fetch_jobs("acme", transport=tp3, rate_limiter=noop_rl())
    check("workable .md 410 -> is_stale", recs3[0].is_stale is True and len(recs3) == 1)

    # 404 -> board_not_found.
    tp4 = MockTransport([("apply.workable.com", lambda u, m, b: (404, b"{}"))])
    ad4 = workable.WorkableAdapter()
    try:
        ad4.fetch_jobs("gone", transport=tp4, rate_limiter=noop_rl())
        check("workable 404 raises", False)
    except workable.WorkableError as exc:
        check("workable 404 raises board_not_found", "board_not_found" in str(exc))


# ---------------------------------------------------------------------------
# BITE
# ---------------------------------------------------------------------------

def _bite_sitemap(entries: List[Tuple[str, Optional[str]]]) -> bytes:
    xml = ['<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lastmod in entries:
        lm = f"<lastmod>{lastmod}</lastmod>" if lastmod else ""
        xml.append(f"<url><loc>{loc}</loc>{lm}</url>")
    xml.append("</urlset>")
    return gzip.compress("".join(xml).encode("utf-8"))


BITE_LD = """<html><head><script type="application/ld+json">
{"@type":"JobPosting","title":"Fertigungsmechaniker","description":"<p>Montage von Sensorik.</p>",
 "hiringOrganization":{"name":"BITE example GmbH"},"datePosted":"2026-11-20",
 "jobLocation":{"address":{"addressCountry":"DE","addressLocality":"Augsburg"}}}
</script></head><body></body></html>"""


def test_bite_sitemap_walk() -> None:
    check("bite detect False (branded)", bite.BiteAdapter.detect("https://bewerbung.example.de") is False)

    entries = [
        ("https://bewerbung.example.de/jobposting/aaa111", "2026-12-01T10:00:00Z"),
        ("https://bewerbung.example.de/jobposting/bbb222", None),
        ("https://bewerbung.example.de/jobposting/initiativ-333", None),
        ("https://bewerbung.example.de/impressum", None),
    ]

    def sitemap(url, method, body):
        if url.endswith("sitemap.xml.gz"):
            return 200, _bite_sitemap(entries)
        return 404, b"{}"

    def page(url, method, body):
        if "aaa111" in url or "bbb222" in url:
            return 200, BITE_LD
        if "initiativ" in url:
            return 200, BITE_LD.replace("Fertigungsmechaniker", "Initiativbewerbung 2026")
        if "ccc" in url:
            return 410, b"gone"
        return 404, b"{}"

    tp = MockTransport([("bewerbung.example.de/sitemap", sitemap),
                        ("/jobposting/", page),
                        ("bewerbung.example.de", lambda u, m, b: (404, b"{}"))])
    ad = bite.BiteAdapter()
    recs = ad.fetch_jobs("https://bewerbung.example.de", transport=tp, rate_limiter=noop_rl())
    check("bite gz sitemap walked (non-jobposting filtered)",
          ad.last_board["urls_found"] == 3, str(ad.last_board["urls_found"]))
    check("bite 2 records (open application excluded)", len(recs) == 2, f"got {len(recs)}")
    check("bite open_application_skipped counted", ad.last_board["open_application_skipped"] == 1)
    check("bite lastmod -> source_updated_at",
          any(r.source_updated_at == "2026-12-01T10:00:00Z" for r in recs))
    check("bite ats_type bite", all(r.ats_type == "bite" for r in recs))
    check("bite 45-key contract", all(contract_ok(r) for r in recs))

    # 404 posting page -> closed_skipped, not fatal.
    entries2 = [("https://bewerbung.example.de/jobposting/ccc", None)]

    def sitemap2(url, method, body):
        return 200, _bite_sitemap(entries2)

    tp2 = MockTransport([("bewerbung.example.de/sitemap", sitemap2), ("/jobposting/", page)])
    ad2 = bite.BiteAdapter()
    recs2 = ad2.fetch_jobs("https://bewerbung.example.de", transport=tp2, rate_limiter=noop_rl())
    check("bite 410 page -> closed_skipped, [] ok",
          recs2 == [] and ad2.last_board["closed_skipped"] == 1)

    # No readable sitemap -> error.
    tp3 = MockTransport([("bewerbung.example.de", lambda u, m, b: (404, b"{}"))])
    ad3 = bite.BiteAdapter()
    try:
        ad3.fetch_jobs("https://bewerbung.example.de", transport=tp3, rate_limiter=noop_rl())
        check("bite no sitemap raises", False)
    except bite.BiteError:
        check("bite no sitemap raises", True)


# ---------------------------------------------------------------------------
# Breezy
# ---------------------------------------------------------------------------

BREEZY_ITEM = {
    "id": "pos-1", "name": "HR Specialist", "url": "https://acme.breezy.hr/p/pos-1-hr-specialist",
    "location": {"city": "Vienna", "state": "VA", "country": "Austria", "remote": False},
    "locations": [{"city": "Vienna", "state": "VA", "country": "Austria", "remote": False},
                  {"city": "Linz", "country": "Austria"}],
    "department": "People", "salary": "55-65k EUR",
    "type": {"id": "full-time"}, "published_date": "2026-10-10",
    "company": {"name": "ACME Corp"},
}

BREEZY_DETAIL = """<html><body>
<div class="header"><a href="https://acme-corp.example" rel="noopener">Website</a></div>
<div class="description"><p>Full HR duties text.</p></div>
</body></html>"""


def test_breezy_listing_and_details() -> None:
    check("breezy detect", breezy.BreezyAdapter.detect("https://acme.breezy.hr"))
    check("breezy resolve slug", breezy.BreezyAdapter._resolve_slug("acme") == "acme")
    check("breezy resolve url", breezy.BreezyAdapter._resolve_slug("https://acme.breezy.hr/p/x") == "acme")

    def listing(url, method, body):
        return 200, [dict(BREEZY_ITEM)]

    def detail(url, method, body):
        return 200, BREEZY_DETAIL

    tp = MockTransport([(".breezy.hr/json", listing), ("/p/", detail)])
    ad = breezy.BreezyAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    r0 = recs[0]
    check("breezy single-request listing", tp.requests[0]["url"] == "https://acme.breezy.hr/json")
    check("breezy multi-location primary-first", r0.location == "Vienna, VA, Austria"
          and r0.locations == "Vienna, VA, Austria | Linz, Austria", repr(r0.locations))
    check("breezy explicit remote False", r0.is_remote is False)
    check("breezy type map", r0.employment_type == "FULL_TIME")
    check("breezy salary summary", r0.salary_summary == "55-65k EUR")
    check("breezy detail fills description", r0.description == "<p>Full HR duties text.</p>")
    check("breezy detail fills company_website", r0.company_website == "https://acme-corp.example")
    check("breezy company from payload", r0.company == "ACME Corp")
    check("breezy 45-key contract", contract_ok(r0))

    # 302 -> marketing site = company_not_found.
    tp2 = MockTransport([(".breezy.hr/json", lambda u, m, b: (
        302, b"", {"Location": "https://breezy.hr/"}))])
    ad2 = breezy.BreezyAdapter()
    try:
        ad2.fetch_jobs("gone", transport=tp2, rate_limiter=noop_rl())
        check("breezy marketing bounce raises", False)
    except breezy.BreezyError as exc:
        check("breezy marketing bounce -> company_not_found", "company_not_found" in str(exc))

    # 200 [] -> empty board ok.
    tp3 = MockTransport([(".breezy.hr/json", lambda u, m, b: (200, []))])
    ad3 = breezy.BreezyAdapter()
    recs3 = ad3.fetch_jobs("quiet", transport=tp3, rate_limiter=noop_rl())
    check("breezy empty board ok", recs3 == [] and ad3.last_board["empty_board"] is True)

    # 403 -> no-stealth error.
    tp4 = MockTransport([(".breezy.hr/json", lambda u, m, b: (403, b"blocked"))])
    ad4 = breezy.BreezyAdapter()
    try:
        ad4.fetch_jobs("acme", transport=tp4, rate_limiter=noop_rl())
        check("breezy 403 raises", False)
    except breezy.BreezyError as exc:
        check("breezy 403 -> no-stealth note", "no browser-TLS fallback per policy" in str(exc))


# ---------------------------------------------------------------------------
# onlyfy
# ---------------------------------------------------------------------------

def _onlyfy_card(i: int, kind: str = "Vollzeit", date: str = "01.12.2026") -> str:
    return (f'<a href="/de/job/job{i}"><h3>Role {i}</h3>'
            f"<span>Muenchen | {kind} | {date}</span></a>")


def _onlyfy_page(i: int, total: int, kind: str = "Vollzeit") -> str:
    cards = "".join(_onlyfy_card(j, kind) for j in range(i, min(i + 10, total)))
    return f"<html><body><p>{total} jobs found</p>{cards}</body></html>"


def test_onlyfy_walk_and_fail_closed() -> None:
    check("onlyfy detect", onlyfy.OnlyfyAdapter.detect("https://acme.onlyfy.jobs"))
    check("onlyfy kind map", onlyfy._kind_to_employment("Vollzeit") == "FULL_TIME"
          and onlyfy._kind_to_employment("Teilzeit") == "PART_TIME"
          and onlyfy._kind_to_employment("Praktikum") == "INTERN"
          and onlyfy._kind_to_employment("befristet") == "TEMPORARY"
          and onlyfy._kind_to_employment("unbefristet") == "FULL_TIME")
    facts = onlyfy._facts("Muenchen | Vollzeit | 31.02.2026")
    check("onlyfy invalid date left out", "posted_at" not in facts and facts.get("place") == "Muenchen")
    facts2 = onlyfy._facts("Muenchen | Teilzeit | 01.12.2026")
    check("onlyfy facts parsed", facts2.get("posted_at") == "2026-12-01"
          and facts2.get("employment_type") == "PART_TIME")

    # 12 jobs over 2 pages (10 + 2).
    def listing(url, method, body):
        if "page=2" in url:
            return 200, _onlyfy_page(10, 12)
        return 200, _onlyfy_page(0, 12)

    def detail(url, method, body):
        return 200, """<html><head><script type="application/ld+json">
        {"@type":"JobPosting","title":"Role Detail","description":"<p>Duties here.</p>",
         "hiringOrganization":{"name":"ACME Onlyfy GmbH"},"datePosted":"2026-11-01"}
        </script></head><body></body></html>"""

    tp = MockTransport([("/de/job/", detail), ("acme.onlyfy.jobs", listing)])
    ad = onlyfy.OnlyfyAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("onlyfy two-page walk", len(recs) == 12, f"got {len(recs)}")
    check("onlyfy announced recorded", ad.last_board["announced"] == 12)
    check("onlyfy single attempt (whole list)", ad.last_board["attempts"] == 1)
    check("onlyfy detail fills title+description+company",
          recs[0].title == "Role Detail" and recs[0].description == "Duties here."
          and recs[0].company == "ACME Onlyfy GmbH")
    check("onlyfy card facts on record", recs[0].location == "Muenchen"
          and recs[0].employment_type == "FULL_TIME" and recs[0].posted_at == "2026-12-01")
    check("onlyfy 45-key contract", all(contract_ok(r) for r in recs))

    # Announced 12, site serves 8 twice -> fail closed.
    short_calls = {"n": 0}

    def listing_short(url, method, body):
        short_calls["n"] += 1
        if "page=2" in url:
            return 200, _onlyfy_page(10, 12)[:0] + "<html><body></body></html>"  # empty page 2
        return 200, _onlyfy_page(0, 8)  # announces 8 but... wait: short vs announcement

    # Cleaner: announce 12 on page 1, serve only 8 cards total.
    def listing_mismatch(url, method, body):
        if "page=2" in url:
            return 200, "<html><body><p>8 jobs found</p></body></html>"
        return 200, _onlyfy_page(0, 12)[:0] + "<html><body><p>12 jobs found</p>" + \
            "".join(_onlyfy_card(j) for j in range(8)) + "</body></html>"

    tp2 = MockTransport([("acme.onlyfy.jobs", listing_mismatch)])
    ad2 = onlyfy.OnlyfyAdapter()
    try:
        ad2.fetch_jobs("acme", transport=tp2, rate_limiter=noop_rl(), include_details=False)
        check("onlyfy short list fails closed", False)
    except onlyfy.OnlyfyError as exc:
        check("onlyfy short list fails closed (2 attempts)",
              "failing closed" in str(exc) and ad2.last_board["attempts"] == 2)

    # Meta-description fallback (no-indexing company).
    def listing3(url, method, body):
        return 200, _onlyfy_page(0, 1)

    def detail_meta(url, method, body):
        return 200, '<html><head><meta name="description" content="One paragraph description.&amp; more"><title>Role 0 | ACME</title></head></html>'

    tp3 = MockTransport([("/de/job/", detail_meta), ("acme.onlyfy.jobs", listing3)])
    ad3 = onlyfy.OnlyfyAdapter()
    recs3 = ad3.fetch_jobs("acme", transport=tp3, rate_limiter=noop_rl())
    check("onlyfy meta-description fallback", recs3[0].description == "One paragraph description.& more",
          repr(recs3[0].description))


# ---------------------------------------------------------------------------
# Paylocity
# ---------------------------------------------------------------------------

PAYLOCITY_BOARD_URL = "https://recruiting.paylocity.com/Recruiting/Jobs/All/abc-123/acme"

PAYLOCITY_PAGE_DATA = {
    "Jobs": [
        {"Id": 9001, "Title": "Warehouse Associate", "City": "Reno", "State": "NV",
         "Country": "USA", "EmploymentType": "Full Time", "DatePosted": "2026-11-01"},
        {"Id": 9002, "Title": "Driver", "City": "Dallas", "State": "TX",
         "Country": "DEU", "EmploymentType": "Part-Time"},
    ],
}


def test_paylocity_pagedata_and_closures() -> None:
    check("paylocity detect", paylocity.PaylocityAdapter.detect("https://recruiting.paylocity.com/x"))
    check("paylocity pageData extracted",
          paylocity._extract_page_data('x = 1; window.pageData = {"Jobs": []}; y') == {"Jobs": []})
    check("paylocity country alpha-3 -> alpha-2",
          paylocity._COUNTRY_CODES["DEU"] == "DE" and paylocity._COUNTRY_CODES["USA"] == "US")

    board_html = '<html><script>window.pageData = ' + json.dumps(PAYLOCITY_PAGE_DATA) + ';</script></html>'

    def board(url, method, body):
        return 200, board_html

    def detail(url, method, body):
        if "9002" in url:
            return 200, '<html><script>window.pageData = {"Company": "ACME Logistics", "Description": "<p>Drive things.</p>"};</script></html>'
        return 200, '<html><script>window.pageData = {"Company": "ACME Logistics"};</script></html>'

    tp = MockTransport([("Recruiting/Jobs/All", board), ("/Recruiting/Jobs/Details/", detail)])
    ad = paylocity.PaylocityAdapter()
    recs = ad.fetch_jobs(PAYLOCITY_BOARD_URL, transport=tp, rate_limiter=noop_rl())
    check("paylocity 2 rows", len(recs) == 2, f"got {len(recs)}")
    r0, r1 = recs
    check("paylocity row mapping", r0.title == "Warehouse Associate" and r0.location == "Reno, NV"
          and r0.country_iso == "US" and r0.employment_type == "FULL_TIME"
          and r0.posted_at == "2026-11-01")
    check("paylocity country DEU -> DE", r1.country_iso == "DE")
    check("paylocity detail fills company+description",
          r1.company == "ACME Logistics" and r1.description == "Drive things.")
    check("paylocity detail url shape", r0.url.endswith("/Recruiting/Jobs/Details/9001"))
    check("paylocity 45-key contract", all(contract_ok(r) for r in recs))

    # Board redirects to jobnotfound -> board_not_found.
    tp2 = MockTransport([("paylocity.com", lambda u, m, b: (
        200, "<html><body><h1>Job Not Found</h1></body></html>"))])
    ad2 = paylocity.PaylocityAdapter()
    try:
        ad2.fetch_jobs(PAYLOCITY_BOARD_URL, transport=tp2, rate_limiter=noop_rl())
        check("paylocity jobnotfound board raises", False)
    except paylocity.PaylocityError as exc:
        check("paylocity jobnotfound board -> board_not_found", "board_not_found" in str(exc))

    # No pageData -> error (never empty-looking).
    tp3 = MockTransport([("paylocity.com", lambda u, m, b: (200, "<html><body>changed</body></html>"))])
    ad3 = paylocity.PaylocityAdapter()
    try:
        ad3.fetch_jobs(PAYLOCITY_BOARD_URL, transport=tp3, rate_limiter=noop_rl())
        check("paylocity no pageData raises", False)
    except paylocity.PaylocityError:
        check("paylocity no pageData raises (never empty-looking)", True)

    # Detail landing on jobnotfound -> is_stale (row kept).
    board_html2 = '<html><script>window.pageData = ' + json.dumps(
        {"Jobs": [PAYLOCITY_PAGE_DATA["Jobs"][0]]}) + ';</script></html>'
    tp4 = MockTransport([("Recruiting/Jobs/All", lambda u, m, b: (200, board_html2)),
                         ("/Recruiting/Jobs/Details/", lambda u, m, b: (
                             302, b"", {"Location": "https://recruiting.paylocity.com/recruiting/jobs/jobnotfound"}))])
    ad4 = paylocity.PaylocityAdapter()
    recs4 = ad4.fetch_jobs(PAYLOCITY_BOARD_URL, transport=tp4, rate_limiter=noop_rl())
    check("paylocity detail jobnotfound -> is_stale",
          len(recs4) == 1 and recs4[0].is_stale is True and ad4.last_board["closed"] == 1)


# ---------------------------------------------------------------------------
# Registry wiring
# ---------------------------------------------------------------------------

def test_registry_and_detects() -> None:
    provs = registry.registered_providers()
    for p in ("ashby", "lever", "recruitee", "workable", "bite", "breezy", "onlyfy", "paylocity"):
        check(f"registry has {p}", p in provs)
    from jobcrawl.hydration.adapters import jsonld_fallback
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://jobs.ashbyhq.com/whatnot")
    check("router: ashby auto-routes", strategy == "registry" and cls is ashby.AshbyAdapter)
    # Lever URLs route to company_pages (the pre-existing multi-ATS entry
    # point, registered first — it resolves lever/greenhouse/SR/oracle from
    # the URL). The dedicated lever adapter is provider-specified.
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://jobs.lever.co/acme")
    check("router: lever URL -> company_pages (pre-existing entry, first match)",
          strategy == "registry" and cls is registry.get_adapter("company_pages"))
    check("lever adapter resolvable provider-specified",
          registry.get_adapter("lever") is lever.LeverAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://monzo.recruitee.com/x")
    check("router: recruitee auto-routes", strategy == "registry" and cls is recruitee.RecruiteeAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://apply.workable.com/acme")
    check("router: workable auto-routes", strategy == "registry" and cls is workable.WorkableAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://acme.breezy.hr")
    check("router: breezy auto-routes", strategy == "registry" and cls is breezy.BreezyAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://acme.onlyfy.jobs")
    check("router: onlyfy auto-routes", strategy == "registry" and cls is onlyfy.OnlyfyAdapter)
    # Provider-specified (branded/prefix): router must NOT invent them.
    for url, prov in (("https://bewerbung.example.de/x", "bite"),
                      ("https://recruiting.paylocity.com/Recruiting/Jobs/All/1/x", "paylocity")):
        cls, strategy, _ = jsonld_fallback.get_scraper_for_url(url)
        if prov == "paylocity":
            check(f"router: paylocity host routes (detect True)", cls is paylocity.PaylocityAdapter)
        else:
            check(f"router: {prov} URL -> JSON-LD fallback (never invents provider)",
                  strategy == "jsonld_fallback")


# ---------------------------------------------------------------------------


def main() -> int:
    tests = [
        test_ashby_api_and_fallbacks,
        test_lever_regions_and_mapping,
        test_recruitee_api_and_markers,
        test_workable_widget_and_markdown,
        test_bite_sitemap_walk,
        test_breezy_listing_and_details,
        test_onlyfy_walk_and_fail_closed,
        test_paylocity_pagedata_and_closures,
        test_registry_and_detects,
    ]
    for t in tests:
        print(f"\n== {t.__name__} ==")
        reset_breakers()
        t()
    print(f"\n{'=' * 60}\nPASS: {PASS}  FAIL: {FAIL}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())