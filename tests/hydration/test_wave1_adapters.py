#!/usr/bin/env python3
"""
Offline tests for the Wave-1 enterprise/sitemap adapters:
icims (trap detection), eightfold, phenom, talentbrew (bidirectional walk),
career_site (sitemap walker), + the Oracle ShortDescriptionStr-replacement
and SuccessFactors intro-only detection checks.

No live network: mocked transports with recorded-shape payloads.
Run:  python3 test_wave1_adapters.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, icims, eightfold, phenom, talentbrew, career_site,
    company_pages, sap_hr_cloud, canonical45,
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


class MockTransport:
    """async (url, headers, method, body) -> (status, bytes, headers).

    Routes: (url_substring, handler). handler(url, method, body_dict) ->
    (status, payload, headers_optional) where payload is dict/list/str/bytes
    or None (no match -> fall through; exhausted -> 404).
    """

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
# iCIMS — traps, cards, pagination, details
# ---------------------------------------------------------------------------

def _icims_card(i: int) -> str:
    return f'''<li class="iCIMS_JobCardItem">
<div class="col-xs-6 header left"><span class="sr-only field-label">Job Locations</span><span> US-CA-City {i}</span></div>
<div class="col-xs-6 header right"><span title="5/6/2026 10:23 AM">3 hours ago</span></div>
<div class="col-xs-12 title"><a href="/jobs/{i}/some-slug/job?in_iframe=1" class="iCIMS_Anchor"><h3>Engineer {i}</h3></a></div>
<div class="col-xs-12 description">Summary {i}.</div>
</li>'''


def _icims_page(ids: range) -> str:
    return "<ul>" + "".join(_icims_card(i) for i in ids) + "</ul>"


ICIMS_DETAIL_LD = """<html><head><script type="application/ld+json">
{"@type":"JobPosting","title":"Engineer 0","description":"<p>Full duties text</p>",
"employmentType":"FULL_TIME","datePosted":"2026-05-01","occupationalCategory":"Engineering",
"jobLocationType":"TELECOMMUTE",
"hiringOrganization":{"name":"Acme","sameAs":"https://acme.example"}}
</script></head><body></body></html>"""


def test_icims_parsing_and_traps() -> None:
    check("icims detect", icims.IcimsAdapter.detect("https://careers-acme.icims.com/jobs"))
    check("icims date", icims.parse_icims_posted("5/6/2026 10:23 AM") == "2026-05-06T10:23:00Z")
    check("icims date pm", icims.parse_icims_posted("12/31/2025 11:30 PM") == "2025-12-31T23:30:00Z")
    check("icims date bad -> None", icims.parse_icims_posted("yesterday") is None)
    cards = icims.parse_job_cards(_icims_page(range(2)))
    check("icims cards parsed", len(cards) == 2 and cards[0]["title"] == "Engineer 0"
          and cards[0]["job_id"] == "0" and cards[0]["location"] == "US-CA-City 0")
    # Trap classification (the review requirement).
    check("trap: portal closed", icims._classify_search_page(
        403, '<form name="loginToAccessPortalPassword"></form>') == "portal_closed")
    check("trap: js shell", icims._classify_search_page(
        200, '<div id="listContainer"><script>icims bootstrap</script></div>') == "js_shell_zero_jobs")
    check("trap: genuinely empty", icims._classify_search_page(
        200, "<html><p>No jobs found at this time</p></html>") == "empty_board")
    check("trap: ok", icims._classify_search_page(200, _icims_page(range(1))) == "ok")


def test_icims_fetch_traps_raise() -> None:
    # Portal closed -> specific error, trap recorded.
    tp = MockTransport([("/jobs/search", lambda u, m, b: (403, '<form name="loginToAccessPortalPassword"></form>'))])
    ad = icims.IcimsAdapter()
    try:
        ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
        check("icims portal-closed raises", False)
    except icims.IcmsPortalClosedError:
        check("icims portal-closed raises (specific error)", ad.last_board["trap"] == "portal_closed")
    # JS shell / zero jobs -> trap, NOT a silent empty success.
    tp2 = MockTransport([("/jobs/search", lambda u, m, b: (200, '<div id="listContainer">icims app</div>'))])
    ad2 = icims.IcimsAdapter()
    try:
        ad2.fetch_jobs("acme", transport=tp2, rate_limiter=noop_rl())
        check("icims js-shell raises (no silent empty success)", False)
    except icims.IcmsTrapError:
        check("icims js-shell raises (no silent empty success)", ad2.last_board["trap"] == "js_shell_zero_jobs")
    # Genuinely empty board -> ok, [].
    tp3 = MockTransport([("/jobs/search", lambda u, m, b: (200, "<html>No jobs found</html>"))])
    ad3 = icims.IcimsAdapter()
    recs = ad3.fetch_jobs("acme", transport=tp3, rate_limiter=noop_rl())
    check("icims empty board -> [] ok", recs == [] and ad3.last_board["empty_board"] is True)


def test_icims_pagination_and_details() -> None:
    def search(url, method, body):
        pr = int(url.split("pr=")[1].split("&")[0])
        if pr == 0:
            return 200, _icims_page(range(25))
        if pr == 1:
            return 200, _icims_page(range(25))  # all ids seen -> no new -> stop
        return 200, _icims_page(range(100, 125))

    def detail(url, method, body):
        if "/jobs/0/" in url:
            return 200, ICIMS_DETAIL_LD
        if "/jobs/1/" in url:
            return 410, b"gone"  # removed posting
        return 200, b"<html></html>"

    tp = MockTransport([("/jobs/search", search), ("/jobs/", detail)])
    ad = icims.IcimsAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("icims pagination stops at no-new page", len(recs) == 25, f"got {len(recs)}")
    search_pages = sum(1 for r in tp.requests if "/jobs/search" in r["url"])
    check("icims 2 search pages", search_pages == 2, str(search_pages))
    by_id = {r.ats_id: r for r in recs}
    check("icims detail JSON-LD fills description", by_id["0"].description == "<p>Full duties text</p>")
    check("icims detail fills company_website (sameAs)", by_id["0"].company_website == "https://acme.example")
    check("icims TELECOMMUTE explicit", by_id["0"].is_remote is True)
    check("icims 410 detail -> is_stale (row kept)", by_id["1"].is_stale is True and len(recs) == 25)
    check("icims 45-key contract", all(contract_ok(r) for r in recs[:5]))


# ---------------------------------------------------------------------------
# Eightfold
# ---------------------------------------------------------------------------

EF_ITEM = {
    "id": "ef-1", "name": "Semiconductor Engineer", "atsJobId": "ATS-77",
    "job_description": "<p>Fab work in Dresden.</p>",
    "postedTs": 1739403609768,
    "standardizedLocations": [{"city": "Dresden", "country": "Germany"},
                              {"city": "Infineon-Stadt", "country": "Germany"}],
    "primaryLocation": {"city": "Dresden", "country": "Germany"},
    "workLocationOption": "Hybrid", "employmentType": "FullTime",
    "department": {"name": "Fab"},
}


def test_eightfold_pagination_locations_policy() -> None:
    check("eightfold detect", eightfold.EightfoldAdapter.detect("https://infineon.eightfold.ai/careers"))
    check("eightfold detect custom domain", eightfold.EightfoldAdapter.detect("https://apply.careers.bayer.com/x"))

    def search(url, method, body):
        start = int(url.split("start=")[1].split("&")[0])
        if start == 0:
            return 200, {"data": {"count": 12, "positions": [dict(EF_ITEM, id=f"ef-{i}") for i in range(10)]}}
        if start == 10:
            return 200, {"data": {"count": 12, "positions": [dict(EF_ITEM, id=f"ef-{i}") for i in range(10, 12)]}}
        return 200, {"data": {"count": 12, "positions": []}}

    tp = MockTransport([("/api/pcsx/search", search)])
    ad = eightfold.EightfoldAdapter()
    recs = ad.fetch_jobs("infineon", transport=tp, rate_limiter=noop_rl())
    check("eightfold count-driven walk (12 over 2 pages)", len(recs) == 12, f"got {len(recs)}")
    check("eightfold server cap 10/page respected",
          all("start=" in r["url"] for r in tp.requests) and tp.requests[1]["url"].split("start=")[1].startswith("10"))
    r0 = recs[0]
    check("eightfold multi-location preserved",
          r0.locations == "Dresden, Germany | Infineon-Stadt, Germany" and r0.location == "Dresden, Germany",
          repr(r0.locations))
    check("eightfold requisition from atsJobId", r0.requisition_id == "ATS-77")
    check("eightfold posted epoch-ms", r0.posted_at == "2025-02-12T23:40:09Z")
    check("eightfold hybrid -> is_remote None + workplace hybrid",
          r0.is_remote is None and r0.workplace_type == "hybrid")
    check("eightfold description stripped", r0.description == "Fab work in Dresden.")
    check("eightfold 45-key contract", contract_ok(r0))

    # 403 Cloudflare tenant -> flagged, NO stealth fallback, no rows.
    tp2 = MockTransport([("/api/pcsx/search", lambda u, m, b: (403, b"cloudflare"))])
    ad2 = eightfold.EightfoldAdapter()
    recs2 = ad2.fetch_jobs("bayer", transport=tp2, rate_limiter=noop_rl())
    check("eightfold 403 -> waf_blocked, no stealth, [] rows",
          recs2 == [] and ad2.last_board["waf_blocked"] is True
          and any("no browser-TLS fallback per policy" in e for e in ad2.last_board["errors"]))


# ---------------------------------------------------------------------------
# Phenom
# ---------------------------------------------------------------------------

# Site paths use 2-letter country + 2-letter lang (/de/de/), matching the
# alpha's _SITE_PATH_RE shape; locales (en_global style) are widget params.
PHENOM_HOME = '<html><a href="/de/de/search-results">x</a><a href="/global/en/search-results">y</a></html>'
PHENOM_CSRF_PAGE = '<html>{"csrfToken":"tok-123","baseUrl":"https://careers.thalesgroup.com"}</html>'


def _strict_homepage(url, method, body):
    """Homepage handler: only the bare host answers with the homepage."""
    if "search-results" in url or "/widgets" in url or "/job/" in url:
        return None
    return 200, PHENOM_HOME


def test_phenom_csrf_and_search() -> None:
    ad_calls = {"widgets": []}

    def search_results(url, method, body):
        return 200, PHENOM_CSRF_PAGE, {"Set-Cookie": "XSRF-TOKEN=tok-123; Path=/",
                                       "Content-Type": "text/html"}

    def widgets(url, method, body):
        ad_calls["widgets"].append(body)
        return 200, {"totalHits": 2, "jobs": [
            {"jobId": "J1", "title": "Avionics Engineer", "descriptionTeaser": "Teaser one.",
             "jobUrl": "/de/de/job/J1/avionics", "postingStatus": "open", "city": "Friedrichshafen"},
            {"jobId": "J2", "title": "Closed Role", "postingStatus": "filled"},
        ]}

    tp = MockTransport([("/de/de/search-results", search_results),
                        ("/widgets", widgets),
                        ("careers.thalesgroup.com", _strict_homepage)])
    ad = phenom.PhenomAdapter()
    recs = ad.fetch_jobs("careers.thalesgroup.com", transport=tp, rate_limiter=noop_rl(),
                         include_details=False)
    check("phenom country/lang from homepage link", ad.last_board.get("country") == "de")
    check("phenom csrf seeded", ad.last_board.get("csrf_seed") is True)
    check("phenom 2 records", len(recs) == 2, f"got {len(recs)}")
    check("phenom postingStatus filled -> is_stale", recs[1].is_stale is True)
    check("phenom open -> is_stale None", recs[0].is_stale is None)
    check("phenom jobUrl absolutized", recs[0].url == "https://careers.thalesgroup.com/de/de/job/J1/avionics")
    # Widgets payload carried the CSRF token + ddoKey.
    bodies = [b for b in ad_calls["widgets"] if b and b.get("ddoKey") == "refineSearch"]
    check("phenom widgets ddoKey=refineSearch + csrfToken",
          bodies and bodies[0].get("csrfToken") == "tok-123")


def test_phenom_facet_partition_proven_and_unprovable() -> None:
    # PROVEN: totalHits 150 > window 100, facet counts sum to 150 -> partition.
    def widgets_proven(url, method, body):
        facets = (body or {}).get("appliedFacets")
        if not facets:
            return 200, {"totalHits": 150, "jobs": [], "facets": [
                {"name": "category", "values": [{"value": "Eng", "count": 100},
                                                {"value": "Ops", "count": 50}]}]}
        val = list(facets.values())[0][0]
        n = 100 if val == "Eng" else 50
        return 200, {"totalHits": n, "jobs": [
            {"jobId": f"{val}-{i}", "title": f"Role {val} {i}", "postingStatus": "open"}
            for i in range(min(n, 3))]}

    tp = MockTransport([("/de/de/search-results", lambda u, m, b: (200, PHENOM_CSRF_PAGE, {"Set-Cookie": "XSRF-TOKEN=t; Path=/"})),
                        ("/widgets", widgets_proven),
                        ("careers.thalesgroup.com", _strict_homepage)])
    ad = phenom.PhenomAdapter()
    recs = ad.fetch_jobs("careers.thalesgroup.com", transport=tp, rate_limiter=noop_rl(),
                         include_details=False)
    check("phenom capped flagged", ad.last_board["capped"] is True)
    check("phenom partition proven (counts sum to total)", ad.last_board["partitioned"] is True)
    check("phenom slices collected", len(recs) == 6, f"got {len(recs)}")
    slice_bodies = [r["body"] for r in tp.requests
                    if r["body"] and r["body"].get("appliedFacets")]
    check("phenom facet slice requests", len(slice_bodies) == 2)

    # UNPROVABLE: facet counts sum to 120 != 150 -> capped + error, no slices.
    def widgets_unproven(url, method, body):
        return 200, {"totalHits": 150, "jobs": [], "facets": [
            {"name": "category", "values": [{"value": "Eng", "count": 70},
                                            {"value": "Ops", "count": 50}]}]}

    tp2 = MockTransport([("/de/de/search-results", lambda u, m, b: (200, PHENOM_CSRF_PAGE, {"Set-Cookie": "XSRF-TOKEN=t; Path=/"})),
                         ("/widgets", widgets_unproven),
                         ("careers.thalesgroup.com", _strict_homepage)])
    ad2 = phenom.PhenomAdapter()
    recs2 = ad2.fetch_jobs("careers.thalesgroup.com", transport=tp2, rate_limiter=noop_rl(),
                           include_details=False)
    check("phenom unprovable cap flagged", ad2.last_board["capped"] and not ad2.last_board["partitioned"])
    check("phenom unprovable -> serial-fallback error note",
          any("cannot prove completeness" in e for e in ad2.last_board["errors"]))
    check("phenom unprovable -> no slice requests",
          all(not (r["body"] or {}).get("appliedFacets") for r in tp2.requests if r["body"]))
    check("phenom unprovable -> no records fabricated", recs2 == [])


def test_phenom_detail_jobdetail_and_ddo_fallback() -> None:
    def search_results(url, method, body):
        return 200, PHENOM_CSRF_PAGE, {"Set-Cookie": "XSRF-TOKEN=tok; Path=/"}

    def widgets(url, method, body):
        if body and body.get("ddoKey") == "jobDetail":
            if body.get("jobId") == "J1":
                return 200, {"description": "<p>Full avionics duties</p>"}
            return 404, b"{}"  # force the phApp.ddo page fallback for J2
        return 200, {"totalHits": 2, "jobs": [
            {"jobId": "J1", "title": "One", "postingStatus": "open"},
            {"jobId": "J2", "title": "Two", "postingStatus": "open"}]}

    def job_page(url, method, body):
        return 200, '<html><script>phApp.ddo = {"description": "<p>Page-embedded duties</p>"}</script></html>'

    tp = MockTransport([("/de/de/search-results", search_results), ("/widgets", widgets),
                        ("/de/de/job/", job_page),
                        ("careers.thalesgroup.com", _strict_homepage)])
    ad = phenom.PhenomAdapter()
    recs = ad.fetch_jobs("careers.thalesgroup.com", transport=tp, rate_limiter=noop_rl(),
                         include_details=True)
    by_id = {r.ats_id: r for r in recs}
    check("phenom jobDetail fills description", by_id["J1"].description == "<p>Full avionics duties</p>")
    check("phenom phApp.ddo page fallback fills description",
          by_id["J2"].description == "<p>Page-embedded duties</p>")


# ---------------------------------------------------------------------------
# TalentBrew — bidirectional walk, fail-closed
# ---------------------------------------------------------------------------

def _tb_fragment(ids: range, total_results: Optional[int] = None,
                 total_pages: Optional[int] = None) -> str:
    links = "".join(
        f'<a href="/job/berlin/engineer/{i}/job-{i}" data-job-id="{i}">Engineer {i}</a>'
        for i in ids)
    tr = f' data-total-results="{total_results}"' if total_results is not None else ""
    tp = f' data-total-pages="{total_pages}"' if total_pages is not None else ""
    return f'<div{tr}{tp}>{links}</div>'


def test_talentbrew_fragment_and_single_walk() -> None:
    entries, tr, tp = talentbrew.parse_fragment(
        _tb_fragment(range(3), total_results=3, total_pages=1))
    check("tb fragment entries", len(entries) == 3 and entries[0]["job_id"] == "0"
          and entries[0]["title"] == "Engineer 0" and entries[0]["city"] == "berlin")
    check("tb fragment totals", tr == 3 and tp == 1)

    def search(url, method, body):
        page = int(url.split("CurrentPage=")[1].split("&")[0])
        if page == 1:
            return 200, {"results": _tb_fragment(range(3), total_results=3, total_pages=1)}
        return 200, {"results": ""}

    tp2 = MockTransport([("/search-jobs/results", search)])
    ad = talentbrew.TalentBrewAdapter()
    recs = ad.fetch_jobs("https://jobs.example.com", transport=tp2, rate_limiter=noop_rl(),
                         include_details=False)
    check("tb single walk 3 records", len(recs) == 3, f"got {len(recs)}")
    check("tb announced total recorded", ad.last_board["announced"] == 3)


def test_talentbrew_bidirectional_walk_and_fail_closed() -> None:
    # Shrink the constants so the two-walk logic is testable offline.
    orig_cap, orig_rpp = talentbrew.RESULT_CAP, talentbrew.RECORDS_PER_PAGE
    talentbrew.RESULT_CAP = 6
    talentbrew.RECORDS_PER_PAGE = 3
    try:
        def search(url, method, body):
            page = int(url.split("CurrentPage=")[1].split("&")[0])
            oldest = "SortOrder" in url
            if not oldest:
                # walk 1: pages 1-2 give 6 ids (the cap), page 3 would give more.
                if page == 1:
                    return 200, {"results": _tb_fragment(range(0, 3), total_results=10, total_pages=4)}
                if page == 2:
                    return 200, {"results": _tb_fragment(range(3, 6))}
                return 200, {"results": _tb_fragment(range(6, 9))}
            # walk 2 (oldest-first): page 1 repeats walk-1 ids -> the walks MET.
            return 200, {"results": _tb_fragment(range(3, 6))}

        tp = MockTransport([("/search-jobs/results", search)])
        ad = talentbrew.TalentBrewAdapter()
        recs = ad.fetch_jobs("https://jobs.example.com", transport=tp,
                             rate_limiter=noop_rl(), include_details=False)
        check("tb cap reached -> two walks", ad.last_board["cap_reached"] and ad.last_board["walks"] == 2)
        check("tb walks met (oldest-first page repeated walk-1 ids)", ad.last_board["met"] is True)
        check("tb oldest-first sort parameter sent",
              any("SortOrder" in r["url"] for r in tp.requests))
        check("tb 6 distinct records", len(recs) == 6, f"got {len(recs)}")
        check("tb somewhat-short -> shortfall_warn (per-location counts)",
              ad.last_board["shortfall_warn"] is True)

        # FAIL-CLOSED: a walk-1 page repeating ids without adding new -> error.
        def search_repeat(url, method, body):
            page = int(url.split("CurrentPage=")[1].split("&")[0])
            if page == 1:
                return 200, {"results": _tb_fragment(range(0, 3), total_results=3, total_pages=2)}
            return 200, {"results": _tb_fragment(range(0, 3))}  # repeat, 0 new

        tp2 = MockTransport([("/search-jobs/results", search_repeat)])
        ad2 = talentbrew.TalentBrewAdapter()
        try:
            ad2.fetch_jobs("https://jobs.example.com", transport=tp2,
                           rate_limiter=noop_rl(), include_details=False)
            check("tb repeat page fails closed", False)
        except talentbrew.TalentBrewError as exc:
            check("tb repeat page fails closed", "looped" in str(exc) or "repeated" in str(exc))

        # FAIL-CLOSED: far fewer distinct than announced -> error.
        def search_short(url, method, body):
            page = int(url.split("CurrentPage=")[1].split("&")[0])
            if page == 1:
                return 200, {"results": _tb_fragment(range(0, 2), total_results=100, total_pages=1)}
            return 200, {"results": ""}

        tp3 = MockTransport([("/search-jobs/results", search_short)])
        ad3 = talentbrew.TalentBrewAdapter()
        try:
            ad3.fetch_jobs("https://jobs.example.com", transport=tp3,
                           rate_limiter=noop_rl(), include_details=False)
            check("tb shortfall fails closed", False)
        except talentbrew.TalentBrewError as exc:
            check("tb shortfall fails closed", "far" in str(exc) or "fewer" in str(exc))
    finally:
        talentbrew.RESULT_CAP = orig_cap
        talentbrew.RECORDS_PER_PAGE = orig_rpp


def test_talentbrew_details() -> None:
    def search(url, method, body):
        return 200, {"results": _tb_fragment(range(2), total_results=2, total_pages=1)}

    def detail(url, method, body):
        if "/job/berlin/engineer/0/" in url:
            return 200, """<html><head><script type="application/ld+json">
            {"@type":"JobPosting","title":"Engineer 0","description":"<p>Full TB duties</p>",
             "datePosted":"2026-06-01","identifier":"TB-REQ-0","employmentType":"FULL_TIME"}
            </script></head><body></body></html>"""
        if "/job/berlin/engineer/1/" in url:
            return 200, '<html><div class="ats-description">Fallback ATS description text.</div></html>'
        return 404, b"gone"

    tp = MockTransport([("/search-jobs/results", search), ("/job/berlin/", detail)])
    ad = talentbrew.TalentBrewAdapter()
    recs = ad.fetch_jobs("https://jobs.example.com", transport=tp, rate_limiter=noop_rl())
    by_id = {r.ats_id: r for r in recs}
    check("tb JSON-LD detail fills description", by_id["0"].description == "<p>Full TB duties</p>")
    check("tb detail fills posted + requisition", by_id["0"].posted_at == "2026-06-01"
          and by_id["0"].requisition_id == "TB-REQ-0")
    check("tb ats-description fallback", by_id["1"].description == "Fallback ATS description text.")
    check("tb list raw retained (entry as served)", json.loads(by_id["0"].raw)["job_id"] == "0")
    check("tb 45-key contract", all(contract_ok(r) for r in recs))


# ---------------------------------------------------------------------------
# career_site sitemap walker
# ---------------------------------------------------------------------------

SITEMAP = """<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://careers.example.com/en/job/1234</loc></url>
<url><loc>https://careers.example.com/en/job/5678</loc></url>
<url><loc>https://careers.example.com/en/initiativbewerbung</loc></url>
<url><loc>https://careers.example.com/de/job/9999</loc></url>
<url><loc>https://other.example.org/en/job/1111</loc></url>
</urlset>"""

SITEMAP_INDEX = """<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<sitemap><loc>https://careers.example.com/sitemap-jobs.xml</loc></sitemap>
<sitemap><loc>https://elsewhere.example.org/sitemap-x.xml</loc></sitemap>
</sitemapindex>"""

SITEMAP_JOBS = """<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://careers.example.com/en/job/1234</loc></url>
<url><loc>https://www.careers.example.com/en/job/5678</loc></url>
</urlset>"""


def _ld_posting(title: str, valid_through: Optional[str] = None) -> str:
    vt = f',"validThrough":"{valid_through}"' if valid_through else ""
    return f"""<html><head><script type="application/ld+json">
    {{"@type":"JobPosting","title":"{title}","description":"<p>Duties</p>",
     "hiringOrganization":{{"name":"Example Corp"}},"datePosted":"2026-11-01"{vt}}}
    </script></head><body></body></html>"""


def test_career_site_sitemap_walk() -> None:
    def sitemap(url, method, body):
        if url.endswith("/sitemap.xml"):
            return 200, SITEMAP
        return 404, b"{}"

    def page(url, method, body):
        if "/en/job/1234" in url:
            return 200, _ld_posting("Avionics Engineer")
        if "/en/job/5678" in url:
            return 200, _ld_posting("Expired Role", valid_through="2020-01-01")
        if "/de/job/9999" in url:
            return 200, _ld_posting("Wrong Prefix Role")
        return 404, b"{}"

    tp = MockTransport([("/sitemap.xml", sitemap), ("/en/job/", page), ("/de/job/", page)])
    ad = career_site.CareerSiteAdapter()
    recs = ad.fetch_jobs("https://careers.example.com/en/job/", transport=tp,
                         rate_limiter=noop_rl())
    # Prefix filter keeps /en/job/ only; 5678 expired; initiativbewerbung is
    # under /en/ but not the prefix -> filtered by prefix (not by marker);
    # other.example.org filtered (foreign host); /de/ filtered (prefix).
    check("career_site prefix+host filtered walk", len(recs) == 1, f"got {len(recs)}")
    check("career_site record mapped", recs and recs[0].title == "Avionics Engineer"
          and recs[0].company == "Example Corp" and recs[0].ats_type == "career_site")
    check("career_site expired skipped+counted", ad.last_board["expired_skipped"] == 1)
    check("career_site raw is the script block", recs[0].raw.startswith('{"@type"') or "{&quot;" not in recs[0].raw)
    check("career_site 45-key contract", contract_ok(recs[0]))

    # Open-application filtering (a dedicated single-URL sitemap).
    sitemap_init = """<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://careers.example.com/en/job/initiativbewerbung-2026</loc></url>
</urlset>"""

    def sitemap2(url, method, body):
        return 200, sitemap_init

    def page2(url, method, body):
        return 200, _ld_posting("Initiativbewerbung 2026")

    tp2 = MockTransport([("/sitemap.xml", sitemap2), ("/en/job/", page2)])
    ad2 = career_site.CareerSiteAdapter()
    recs2 = ad2.fetch_jobs("https://careers.example.com/en/job/", transport=tp2,
                           rate_limiter=noop_rl())
    check("career_site open application filtered+counted",
          recs2 == [] and ad2.last_board["open_application_skipped"] == 1,
          f"recs={len(recs2)} skipped={ad2.last_board['open_application_skipped']}")

    # Sitemap index -> one level of children, foreign host skipped,
    # www variant read at the prefix host.
    def sitemap_idx(url, method, body):
        if url.endswith("/sitemap.xml"):
            return 200, SITEMAP_INDEX
        if url.endswith("/sitemap-jobs.xml"):
            return 200, SITEMAP_JOBS
        return 404, b"{}"

    def page3(url, method, body):
        return 200, _ld_posting("Indexed Role")

    tp3 = MockTransport([("/sitemap.xml", sitemap_idx), ("/sitemap-jobs.xml", sitemap_idx),
                         ("/en/job/", page3)])
    ad3 = career_site.CareerSiteAdapter()
    recs3 = ad3.fetch_jobs("https://careers.example.com/en/job/", transport=tp3,
                           rate_limiter=noop_rl())
    check("career_site index walked (children filtered to site)",
          len(recs3) == 2 and ad3.last_board["children"] == 1,
          f"got {len(recs3)} children={ad3.last_board['children']}")


# ---------------------------------------------------------------------------
# Oracle ShortDescriptionStr replacement + SF intro-only detection
# ---------------------------------------------------------------------------

def test_oracle_short_description_replacement() -> None:
    items1 = [{"Id": "o1", "title": "Oracle Role", "PrimaryLocation": "Erlangen",
               "ShortDescriptionStr": "A short summary."}]

    def oracle(url, method, body):
        if "recruitingCEJobRequisitions?" in url or "recruitingCEJobRequisitions&" in url or \
           ("recruitingCEJobRequisitions" in url and "Details" not in url):
            offset = int(url.split("offset=")[1].split("&")[0]) if "offset=" in url else 0
            return 200, {"items": [{"items": items1 if offset == 0 else []}]}
        # detail
        if "Details" in url:
            return 200, {"items": [{
                "Id": "o1",
                "ExternalDescriptionStr": "<p>Full external duties</p>",
                "ExternalResponsibilitiesStr": "<p>Responsibilities</p>",
                "ContractType": "Full time",
            }]}
        return 404, b"{}"

    tp = MockTransport([("oraclecloud.com", oracle)])
    # Listing stage (details off): the ShortDescriptionStr summary stands.
    ad_l = company_pages.CompanyPagesAdapter()
    recs_l = ad_l.fetch_jobs("https://hdjq.fa.us2.oraclecloud.com?site_number=CX_1",
                             transport=tp, rate_limiter=noop_rl(), include_details=False)
    check("oracle listing summary from ShortDescriptionStr",
          recs_l and recs_l[0].description == "A short summary.",
          repr(recs_l[0].description if recs_l else None))
    # Full stage: the detail's External sections REPLACE the summary
    # (markup stripped, per the alpha's _sections).
    ad = company_pages.CompanyPagesAdapter()
    recs = ad.fetch_jobs("https://hdjq.fa.us2.oraclecloud.com?site_number=CX_1",
                         transport=tp, rate_limiter=noop_rl())
    check("oracle detail External sections REPLACE the summary",
          recs and recs[0].description == "Full external duties\n\nResponsibilities",
          repr(recs[0].description if recs else None))
    check("oracle ContractType -> engagement_type", recs[0].engagement_type == "Full time")

    # Empty items list -> posting no longer posted -> is_stale.
    def oracle_empty(url, method, body):
        if "Details" in url:
            return 200, {"items": []}
        offset = int(url.split("offset=")[1].split("&")[0]) if "offset=" in url else 0
        return 200, {"items": [{"items": items1 if offset == 0 else []}]}

    tp2 = MockTransport([("oraclecloud.com", oracle_empty)])
    ad2 = company_pages.CompanyPagesAdapter()
    recs2 = ad2.fetch_jobs("https://hdjq.fa.us2.oraclecloud.com?site_number=CX_1",
                           transport=tp2, rate_limiter=noop_rl())
    check("oracle empty detail items -> is_stale (row kept)",
          len(recs2) == 1 and recs2[0].is_stale is True)

    # No external sections + no listing description -> employer sections stand in.
    items_nod = [{"Id": "o2", "title": "No Desc Role"}]

    def oracle_corp(url, method, body):
        if "Details" in url:
            return 200, {"items": [{"Id": "o2",
                                    "CorporateDescriptionStr": "<p>About us</p>",
                                    "OrganizationDescriptionStr": "<p>About the team</p>"}]}
        offset = int(url.split("offset=")[1].split("&")[0]) if "offset=" in url else 0
        return 200, {"items": [{"items": items_nod if offset == 0 else []}]}

    tp3 = MockTransport([("oraclecloud.com", oracle_corp)])
    ad3 = company_pages.CompanyPagesAdapter()
    recs3 = ad3.fetch_jobs("https://hdjq.fa.us2.oraclecloud.com?site_number=CX_1",
                           transport=tp3, rate_limiter=noop_rl())
    check("oracle employer sections stand in",
          recs3 and "About us" in recs3[0].description and "About the team" in recs3[0].description,
          repr(recs3[0].description if recs3 else None))


def test_sf_intro_only_detection() -> None:
    check("intro: ellipsis marker", sap_hr_cloud.looks_like_intro_only("Wir suchen eine Kandidatin…"))
    check("intro: read-more marker", sap_hr_cloud.looks_like_intro_only("Great role. Read more"))
    check("intro: mid-sentence cut", sap_hr_cloud.looks_like_intro_only("Wir suchen dich fuer"))
    check("not intro: complete sentence", not sap_hr_cloud.looks_like_intro_only(
        "Wir suchen eine/n Senior Engineer mit fundierter Erfahrung in der Halbleitertechnologie."))
    check("not intro: empty", not sap_hr_cloud.looks_like_intro_only(""))

    SF_RSS_INTRO = """<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>Liebherr Intro Role</title><link>https://careers.liebherr.com/job/555</link>
<guid>555</guid><description>Ein spannendes Team wartet auf dich...</description></item>
</channel></rss>"""
    SF_DETAIL_FULL = """<html><head><meta name="datePosted" content="2026-12-02"></head>
<body><div itemprop="description"><p>The FULL description from the detail page.</p></div></body></html>"""

    def feed(url, method, body):
        return 200, SF_RSS_INTRO

    def detail(url, method, body):
        return 200, SF_DETAIL_FULL

    tp = MockTransport([("/sitemal.xml", feed), ("/job/555", detail)])
    ad = sap_hr_cloud.SapHrCloudAdapter()
    recs = ad.fetch_jobs("https://careers.liebherr.com", transport=tp, rate_limiter=noop_rl())
    check("sf intro-only feed description REPLACED by detail full text",
          len(recs) == 1 and recs[0].description == "<p>The FULL description from the detail page.</p>",
          repr(recs[0].description if recs else None))

    # A COMPLETE feed description is never overwritten by the detail pass.
    SF_RSS_FULL = SF_RSS_INTRO.replace(
        "Ein spannendes Team wartet auf dich...",
        "Ein spannendes Team wartet auf dich. Wir bieten Entwicklungsspielraum in Friedrichshafen.")
    tp2 = MockTransport([("/sitemal.xml", lambda u, m, b: (200, SF_RSS_FULL)),
                         ("/job/555", detail)])
    ad2 = sap_hr_cloud.SapHrCloudAdapter()
    recs2 = ad2.fetch_jobs("https://careers.liebherr.com", transport=tp2, rate_limiter=noop_rl())
    check("sf complete feed description kept (fill-only)",
          recs2 and recs2[0].description.startswith("Ein spannendes Team"))


# ---------------------------------------------------------------------------
# Registry + router wiring
# ---------------------------------------------------------------------------

def test_registry_and_router() -> None:
    provs = registry.registered_providers()
    for p in ("icims", "eightfold", "phenom", "talentbrew", "career_site"):
        check(f"registry has {p}", p in provs)
    from jobcrawl.hydration.adapters import jsonld_fallback
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://infineon.eightfold.ai/careers")
    check("router: eightfold auto-routes", strategy == "registry" and cls is eightfold.EightfoldAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://careers-acme.icims.com/jobs")
    check("router: icims auto-routes", strategy == "registry" and cls is icims.IcimsAdapter)
    # Branded-domain adapters are provider-specified by design (detect False);
    # the router must NOT invent them — unknown URLs still hit the JSON-LD fallback.
    check("phenom detect False (branded)", phenom.PhenomAdapter.detect("https://careers.thalesgroup.com/x") is False)
    check("talentbrew detect False (branded)", talentbrew.TalentBrewAdapter.detect("https://jobs.citi.com/x") is False)
    check("career_site detect False (prefix)", career_site.CareerSiteAdapter.detect("https://careers.example.com/en/job/") is False)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://careers.thalesgroup.com/x")
    check("router: branded phenom URL -> JSON-LD fallback (never invents provider)",
          strategy == "jsonld_fallback")


# ---------------------------------------------------------------------------


def main() -> int:
    tests = [
        test_icims_parsing_and_traps,
        test_icims_fetch_traps_raise,
        test_icims_pagination_and_details,
        test_eightfold_pagination_locations_policy,
        test_phenom_csrf_and_search,
        test_phenom_facet_partition_proven_and_unprovable,
        test_phenom_detail_jobdetail_and_ddo_fallback,
        test_talentbrew_fragment_and_single_walk,
        test_talentbrew_bidirectional_walk_and_fail_closed,
        test_talentbrew_details,
        test_career_site_sitemap_walk,
        test_oracle_short_description_replacement,
        test_sf_intro_only_detection,
        test_registry_and_router,
    ]
    for t in tests:
        print(f"\n== {t.__name__} ==")
        t()
    print(f"\n{'=' * 60}\nPASS: {PASS}  FAIL: {FAIL}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())