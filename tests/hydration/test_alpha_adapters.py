#!/usr/bin/env python3
"""
Offline tests for the alpha adapters + extractors (no live network):
workday, join_com, personio, company_pages (greenhouse/smartrecruiters/
oracle_hcm), sap_hr_cloud, jsonld_fallback, canonical45, live_runner.

Fixtures are recorded-shape payloads (mocked transports). Run:
    python3 test_alpha_adapters.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, workday, join_com, personio, company_pages, sap_hr_cloud,
    jsonld_fallback, canonical45, live_runner,
)
from jobcrawl.hydration.adapters.base import JobRecord  # noqa: E402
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


def eq(a: Any, b: Any) -> bool:
    return a == b


def noop_rl() -> MinGapRateLimiter:
    return MinGapRateLimiter(0.0, sleeper=lambda s: None)


def reset_breakers() -> None:
    """Clear the module-level breaker/backoff state between tests.

    Several tests intentionally drive 403/404 paths (e.g. the personio
    all-404 test now probes BOTH regional TLDs); the shared per-provider
    circuit breaker would otherwise open ACROSS tests and mask the doctrine
    under test. Test-only state reset — probe_verify itself is untouched.
    """
    import jobcrawl.hydration.adapters.probe_verify as pv
    pv._HOST_BREAKERS.clear()
    pv._PROVIDER_BREAKERS.clear()
    pv._DEFAULT_HOST_BACKOFF._until.clear()
    pv._DEFAULT_HOST_BACKOFF._streak.clear()


# ---------------------------------------------------------------------------
# Generic mock transport (routes by URL substring; records requests)
# ---------------------------------------------------------------------------


class MockTransport:
    """async (url, headers, method, body) -> (status, bytes, headers).

    `routes`: list of (url_substring, handler). handler(url, method, body_dict)
    -> (status, body_bytes|dict|str) or None (no match -> 404).
    """

    def __init__(self, routes: List[Tuple[str, Any]]):
        self.routes = routes
        self.requests: List[Dict[str, Any]] = []

    async def __call__(self, url: str, headers: Dict[str, str], method: str,
                       body: Optional[bytes]) -> Tuple[int, bytes, Dict[str, str]]:
        body_dict = json.loads(body.decode("utf-8")) if body else None
        self.requests.append({"url": url, "method": method, "body": body_dict,
                              "headers": dict(headers)})
        for needle, handler in self.routes:
            if needle in url:
                result = handler(url, method, body_dict)
                if result is None:
                    continue
                status, payload = result
                if isinstance(payload, (dict, list)):
                    payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                elif isinstance(payload, str):
                    payload = payload.encode("utf-8")
                return status, payload, {"Content-Type": "application/json"}
        return 404, b"{}", {"Content-Type": "application/json"}


def jv(i: int, path_suffix: str = "") -> Dict[str, Any]:
    return {
        "title": f"Engineer {i}",
        "externalPath": f"/job/site/Engineer_{i}{path_suffix}",
        "postedOn": "Posted 5 Days Ago",
        "timeType": "Full time",
        "locationsText": "Munich, Germany",
        "bulletFields": ["Munich"],
    }


# ---------------------------------------------------------------------------
# Workday
# ---------------------------------------------------------------------------


def test_workday_detect_and_parse() -> None:
    check("workday detect", workday.WorkdayAdapter.detect("https://accenture.wd103.myworkdayjobs.com/accenturecareers"))
    check("workday no-detect", not workday.WorkdayAdapter.detect("https://acme.teamtailor.com/"))
    parsed = workday.parse_workday_url("https://accenture.wd103.myworkdayjobs.com/accenturecareers")
    check("workday url parse", parsed == (
        "https://accenture.wd103.myworkdayjobs.com/wday/cxs/accenture/accenturecareers",
        "accenture", "accenturecareers"), str(parsed))
    check("workday PAGE_LIMIT is 20 (hard cap)", workday.PAGE_LIMIT == 20)
    check("workday QUERY_TOTAL_CAP is 2000", workday.QUERY_TOTAL_CAP == 2000)


def test_workday_posted_on_and_requisition() -> None:
    check("posted today", workday.posted_on_to_iso("Posted Today") is not None)
    check("posted 5 days", workday.posted_on_to_iso("Posted 5 Days Ago", ).endswith("T00:00:00Z"))
    check("posted 30+ -> None (lower bound, never invented)",
          workday.posted_on_to_iso("Posted 30+ Days Ago") is None)
    check("posted garbage -> None", workday.posted_on_to_iso("Posted sometime") is None)
    # bullet-confirmed requisition with repost counter: R123 confirmed, path _R123-1 -> R123
    check("requisition bullet-confirmed",
          workday.requisition_from_item(["R123"], "/job/site/Engineer_R123-1") == "R123")
    check("requisition bullet whole-kept",
          workday.requisition_from_item(["R-2026-12"], "/job/site/Engineer_R-2026-12") == "R-2026-12")
    check("requisition no bullets -> regex whole token",
          workday.requisition_from_item(["Munich"], "/job/site/Engineer_R456") == "R456")


def test_workday_pagination_and_completeness() -> None:
    # total=25 -> page1 (20, full) + page2 (5, short) -> complete (seen >= total).
    def search(url, method, body):
        off = (body or {}).get("offset", 0)
        if off == 0:
            return 200, {"total": 25, "jobPostings": [jv(i) for i in range(20)], "facets": []}
        if off == 20:
            return 200, {"total": 25, "jobPostings": [jv(i) for i in range(20, 25)], "facets": []}
        return 200, {"total": 25, "jobPostings": [], "facets": []}

    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("workday 25 records over 2 pages", len(recs) == 25, f"got {len(recs)}")
    check("workday complete (seen>=total)", ad.last_sweep["complete"] is True, str(ad.last_sweep))
    check("workday offsets 0 then 20 (limit cap 20)",
          [r["body"]["offset"] for r in tp.requests if r["body"] and "offset" in r["body"]] == [0, 20])
    check("workday limit param always 20",
          all(r["body"]["limit"] == 20 for r in tp.requests if r["body"]))
    r0 = recs[0]
    check("workday posted_at from label", r0.posted_at is not None and r0.posted_at.endswith("T00:00:00Z"))
    check("workday employment from timeType", r0.employment_type == "FULL_TIME")
    check("workday raw retained", r0.raw and json.loads(r0.raw)["title"] == "Engineer 0")
    check("workday ats_id = externalPath", r0.ats_id == "/job/site/Engineer_0")


def test_workday_cap_proven_subdivision() -> None:
    # total==2000 with jobFamilyGroup counts summing to 2000 -> PROVEN exhaustive
    # subdivision -> slices paginate cleanly -> complete.
    def search(url, method, body):
        facets = (body or {}).get("appliedFacets") or {}
        off = (body or {}).get("offset", 0)
        if not facets:
            return 200, {"total": 2000, "jobPostings": [], "facets": [
                {"name": "jobFamilyGroup", "values": [
                    {"value": "Engineering", "count": 1200},
                    {"value": "Sales", "count": 800}]}]}
        val = facets.get("jobFamilyGroup", [""])[0]
        n = 2 if val == "Engineering" else 1
        if off == 0:
            return 200, {"total": n, "jobPostings": [jv(i, f"-{val}") for i in range(n)], "facets": []}
        return 200, {"total": n, "jobPostings": [], "facets": []}

    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("workday capped subdivided", ad.last_sweep["capped"] and ad.last_sweep["subdivided"])
    check("workday subdivision proven -> complete",
          ad.last_sweep["subdivision_proven"] and ad.last_sweep["complete"], str(ad.last_sweep))
    check("workday slice union collected", len(recs) == 3, f"got {len(recs)}")
    facet_requests = [r for r in tp.requests if r["body"] and r["body"].get("appliedFacets")]
    check("workday facet slices requested", len(facet_requests) == 2)


def test_workday_cap_unprovable_flagged() -> None:
    # total==2000 but facet counts sum to 1500 != 2000 -> cannot prove
    # completeness -> capped + error note + NO slice requests + incomplete.
    def search(url, method, body):
        return 200, {"total": 2000, "jobPostings": [], "facets": [
            {"name": "jobFamilyGroup", "values": [
                {"value": "Engineering", "count": 1000},
                {"value": "Sales", "count": 500}]}]}

    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("workday unprovable cap flagged", ad.last_sweep["capped"] and not ad.last_sweep["complete"])
    check("workday unprovable cap incomplete", ad.last_sweep["complete"] is False)
    check("workday unprovable cap: no slice requests",
          all(not (r["body"] or {}).get("appliedFacets") for r in tp.requests))
    check("workday unprovable cap: error note", any("cannot prove completeness" in e for e in ad.last_sweep["errors"]),
          str(ad.last_sweep["errors"]))
    check("workday unprovable cap: no records fabricated", recs == [])


def test_workday_capped_sum_exceeds_total() -> None:
    # Capped tenant where facet counts sum > 2000 (display cap) must be accepted.
    def search(url, method, body):
        applied = (body or {}).get("appliedFacets") or {}
        off = (body or {}).get("offset", 0)
        if not applied:
            return 200, {"total": 2000, "jobPostings": [], "facets": [
                {"facetParameter": "timeType", "descriptor": "Time Type", "values": [
                    {"descriptor": "Full time", "id": "tt-ft", "count": 1800},
                    {"descriptor": "Part time", "id": "tt-pt", "count": 250}]}]}
        val = applied.get("timeType", [""])[0]
        n = 2 if val == "tt-ft" else 1
        if off == 0:
            return 200, {"total": n, "jobPostings": [jv(i, f"-{val}") for i in range(n)], "facets": []}
        return 200, {"total": n, "jobPostings": [], "facets": []}
    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("capped sum>total subdivided", ad.last_sweep["subdivided"] is True, str(ad.last_sweep))
    check("capped sum>total proven", ad.last_sweep["subdivision_proven"] is True, str(ad.last_sweep))
    check("capped sum>total complete", ad.last_sweep["complete"] is True, str(ad.last_sweep))
    check("capped sum>total records", len(recs) == 3, f"got {len(recs)}")


def test_workday_airbus_8facet_subdivision_and_limit() -> None:
    # Airbus Defence and Space shape: total=2000, 8 facets using
    # facetParameter/values[{descriptor,id,count}] schema. locationCountry sums
    # to 2000 (provably exhaustive) while jobFamilyGroup does not.
    # Subdivision must pick an exhaustive facet, dedup overlapping postings
    # across slices by externalPath, and respect --limit early.
    facets = [
        {"facetParameter": "jobFamilyGroup", "descriptor": "Job Family Group", "values": [
            {"descriptor": "Engineering", "id": "jfg-eng", "count": 900},
            {"descriptor": "Sales", "id": "jfg-sales", "count": 800}]},
        {"facetParameter": "locationCountry", "descriptor": "Country", "values": [
            {"descriptor": "Germany", "id": "lc-de", "count": 1200},
            {"descriptor": "France", "id": "lc-fr", "count": 800}]},
        {"facetParameter": "hiringCompany", "descriptor": "Hiring Company", "values": [
            {"descriptor": "Airbus", "id": "hc-a", "count": 2000}]},
        {"facetParameter": "jobFamily", "descriptor": "Job Family", "values": [
            {"descriptor": "Software", "id": "jf-sw", "count": 500}]},
        {"facetParameter": "locations", "descriptor": "Locations", "values": [
            {"descriptor": "Munich", "id": "loc-muc", "count": 100}]},
        {"facetParameter": "startDate", "descriptor": "Start Date", "values": [
            {"descriptor": "2026", "id": "sd-2026", "count": 2000}]},
        {"facetParameter": "workerSubType", "descriptor": "Worker Sub Type", "values": [
            {"descriptor": "Regular", "id": "wst-reg", "count": 2000}]},
        {"facetParameter": "timeType", "descriptor": "Time Type", "values": [
            {"descriptor": "Full time", "id": "tt-ft", "count": 1800},
            {"descriptor": "Part time", "id": "tt-pt", "count": 200}]},
    ]

    def search(url, method, body):
        applied = (body or {}).get("appliedFacets") or {}
        off = (body or {}).get("offset", 0)
        if not applied:
            return 200, {"total": 2000, "jobPostings": [], "facets": facets}
        # Any provably-exhaustive facet is acceptable; jobFamilyGroup is NOT (sums to 1700).
        if "jobFamilyGroup" in applied:
            return 500, {"error": "unexpected non-exhaustive facet"}
        if len(applied) == 1:
            key = next(iter(applied))
            val = applied[key][0]
            # return 2 slices worth of postings with one cross-slice duplicate
            if off == 0:
                # deterministic: first value gets 2 postings, second gets 2 (one shared), rest 1
                vals = [v["id"] for f in facets for v in f["values"] if f["facetParameter"] == key]
                idx = vals.index(val) if val in vals else 0
                if idx == 0:
                    postings = [jv(1, f"-{key}-0"), jv(2, f"-{key}-shared")]
                elif idx == 1:
                    postings = [jv(2, f"-{key}-shared"), jv(3, f"-{key}-1")]
                else:
                    postings = [jv(10 + idx, f"-{key}-{idx}")]
                return 200, {"total": len(postings), "jobPostings": postings, "facets": []}
            return 200, {"total": 0, "jobPostings": [], "facets": []}
        return 500, {"error": "unexpected facet"}

    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://ag.wd3.myworkdayjobs.com/Airbus", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("airbus subdivided", ad.last_sweep["subdivided"] is True, str(ad.last_sweep))
    check("airbus subdivision proven", ad.last_sweep["subdivision_proven"] is True, str(ad.last_sweep))
    picked = ad.last_sweep.get("subdivision_facet")
    check("airbus picked exhaustive facet (not jobFamilyGroup)", picked is not None and picked != "jobFamilyGroup", str(ad.last_sweep))
    # cross-facet dedup: shared posting appears once
    ids = [r.ats_id for r in recs]
    check("airbus cross-facet dedup", len(ids) == len(set(ids)) and len(ids) >= 3, str(ids))
    check("airbus no unexpected 500 facet", not any("unexpected" in e.lower() for e in ad.last_sweep.get("errors", [])), str(ad.last_sweep))

    # early limit stop
    tp2 = MockTransport([("wday/cxs", search)])
    ad2 = workday.WorkdayAdapter()
    recs2 = ad2.fetch_jobs("https://ag.wd3.myworkdayjobs.com/Airbus", transport=tp2,
                           rate_limiter=noop_rl(), include_details=False, limit=1)
    check("airbus limit respected", len(recs2) == 1, f"got {len(recs2)}")
    check("airbus limit marked truncated", ad2.last_sweep.get("limit_truncated") is True, str(ad2.last_sweep))


def test_workday_wrap_guard() -> None:
    # The silent-loop wrap: every page returns the SAME 20 postings (total=1000).
    def search(url, method, body):
        return 200, {"total": 1000, "jobPostings": [jv(i) for i in range(20)], "facets": []}

    tp = MockTransport([("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=False)
    check("workday wrap detected (never loops)", ad.last_sweep["wrap_detected"] is True)
    check("workday wrap stops at first page", len(recs) == 20, f"got {len(recs)}")
    check("workday wrap -> incomplete", ad.last_sweep["complete"] is False)


def test_workday_details_and_limit() -> None:
    def search(url, method, body):
        off = (body or {}).get("offset", 0)
        if off == 0:
            return 200, {"total": 3, "jobPostings": [jv(i) for i in range(3)], "facets": []}
        return 200, {"total": 3, "jobPostings": [], "facets": []}

    def detail(url, method, body):
        if url.endswith("/job/site/Engineer_1"):
            return 404, b"{}"  # removed posting
        return 200, {"jobPostingInfo": {"title": "x", "jobDescription": "<p>Full body</p>",
                                        "startDate": "2026-12-01T00:00:00Z"},
                     "hiringOrganization": {"name": "X Corp"}}

    # Detail URLs also contain "wday/cxs" (api_base + externalPath), so the
    # more specific "/job/site/" route must come FIRST.
    tp = MockTransport([("/job/site/", detail), ("wday/cxs", search)])
    ad = workday.WorkdayAdapter()
    recs = ad.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp,
                         rate_limiter=noop_rl(), include_details=True)
    by_id = {r.ats_id: r for r in recs}
    check("workday detail description filled", by_id["/job/site/Engineer_0"].description == "<p>Full body</p>")
    check("workday detail company filled", by_id["/job/site/Engineer_0"].company == "X Corp")
    check("workday detail 404 -> is_stale (row kept)", by_id["/job/site/Engineer_1"].is_stale is True)
    check("workday detail miss keeps row", len(recs) == 3)

    # limit -> intentional early stop flagged
    tp2 = MockTransport([("wday/cxs", search)])
    ad2 = workday.WorkdayAdapter()
    recs2 = ad2.fetch_jobs("https://x.wd3.myworkdayjobs.com/xcareers", transport=tp2,
                           rate_limiter=noop_rl(), include_details=False, limit=2)
    check("workday limit truncation flagged", len(recs2) == 2 and ad2.last_sweep["limit_truncated"])


# ---------------------------------------------------------------------------
# join.com
# ---------------------------------------------------------------------------

COMPANY_PAGE = """<html><script id="x">{"company":{"id":"123","name":"Acme GmbH","domain":"acme-gmbh"},
"jobs":{"items":[],"pagination":{"page":1,"pageSize":20,"total":42},"filters":{}}}</script></html>"""


def test_join_company_resolution_and_guards() -> None:
    # domain-validated resolution + listed total
    def company(url, method, body):
        return 200, COMPANY_PAGE

    tp = MockTransport([("join.com/companies", company)])
    ad = join_com.JoinComAdapter()
    cid, total = ad._resolve_company("acme-gmbh", noop_rl(), tp, None, None)
    check("join company id resolved", cid == "123")
    check("join listed total read", total == 42)

    # placeholder page naming ANOTHER tenant -> error, never mis-attribution
    def placeholder(url, method, body):
        return 200, COMPANY_PAGE.replace('"domain":"acme-gmbh"', '"domain":"greenteg"')

    tp2 = MockTransport([("join.com/companies", placeholder)])
    ad2 = join_com.JoinComAdapter()
    try:
        ad2._resolve_company("acme-gmbh", noop_rl(), tp2, None, None)
        check("join domain mismatch raises", False)
    except join_com.JoinComError:
        check("join domain mismatch raises (placeholder guard)", True)

    # 410 -> deleted company
    tp3 = MockTransport([("join.com/companies", lambda u, m, b: (410, b"{}"))])
    try:
        join_com.JoinComAdapter()._resolve_company("gone", noop_rl(), tp3, None, None)
        check("join 410 raises", False)
    except join_com.JoinComError:
        check("join 410 raises (deleted company)", True)

    # listed total 0 -> board not queried
    def zero(url, method, body):
        return 200, COMPANY_PAGE.replace('"total":42', '"total":0')

    tp4 = MockTransport([("join.com/companies", zero),
                         ("candidate-api/graphql", lambda u, m, b: (200, {"data": {"publicJobs": {"items": [], "pageInfo": {"pageCount": 0, "rowCount": 0}}}}))])
    recs = join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp4, rate_limiter=noop_rl())
    graphql_calls = [r for r in tp4.requests if "graphql" in r["url"]]
    check("join listed total 0 -> graphql never called", recs == [] and graphql_calls == [])


def _gql_page(items: List[Optional[dict]], page_count: int, row_count: int) -> bytes:
    return json.dumps({"data": {"publicJobs": {
        "items": items, "pageInfo": {"pageCount": page_count, "rowCount": row_count}}}}).encode()


def _gitem(i: int, **kw) -> dict:
    d = {"id": str(1000 + i), "idParam": f"job-{i}", "title": f"Role {i}",
         "createdAt": "2026-12-01T00:00:00Z", "workplaceType": "ONSITE",
         "city": {"cityName": "Berlin", "countryName": "Germany"},
         "category": {"name": "Engineering"}, "employmentType": {"name": "Full Time"}}
    d.update(kw)
    return d


def test_join_graphql_pagination_rules() -> None:
    def graphql(url, method, body):
        page = body["variables"]["input"]["paginationPage"]["page"]
        size = body["variables"]["input"]["paginationPage"]["pageSize"]
        if page == 1:
            return 200, _gql_page([_gitem(0), None, _gitem(1)], 2, 4)  # null dropped
        if page == 2:
            return 200, _gql_page([_gitem(2), _gitem(3)], 2, 4)
        return 200, _gql_page([], 2, 4)

    tp = MockTransport([("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                        ("candidate-api/graphql", graphql)])
    recs = join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp, rate_limiter=noop_rl(),
                                                include_details=False)
    check("join null items dropped, 4 records", len(recs) == 4, f"got {len(recs)}")
    gql = [r for r in tp.requests if "graphql" in r["url"]]
    check("join pageSize 100", all(r["body"]["variables"]["input"]["paginationPage"]["pageSize"] == 100 for r in gql))
    check("join content-language header", all(r["headers"].get("content-language") == "en-us" for r in gql))
    check("join honest UA on graphql", "jobcrawl" in gql[0]["headers"].get("User-Agent", ""))
    r0 = recs[0]
    check("join city flattened", r0.location == "Berlin, Germany", r0.location)
    check("join url uses idParam", "/jobs/job-0" in r0.url, r0.url)
    check("join workplace ONSITE explicit", r0.is_remote is False and r0.workplace_type == "onsite")
    check("join employment mapped", r0.employment_type == "FULL_TIME")

    # empty page mid-pagination -> refuse partial board
    def graphql_empty_mid(url, method, body):
        page = body["variables"]["input"]["paginationPage"]["page"]
        if page == 1:
            return 200, _gql_page([_gitem(0)], 3, 3)
        if page == 2:
            return 200, _gql_page([], 3, 3)  # EMPTY mid-pagination
        return 200, _gql_page([_gitem(1)], 3, 3)

    tp2 = MockTransport([("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                         ("candidate-api/graphql", graphql_empty_mid)])
    try:
        join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp2, rate_limiter=noop_rl(),
                                             include_details=False)
        check("join empty mid-page raises (no partial board)", False)
    except join_com.JoinComError as exc:
        check("join empty mid-page raises (no partial board)", "partial-board" in str(exc) or "empty page" in str(exc))

    # rowCount > 0 but zero items -> error
    def graphql_none(url, method, body):
        return 200, _gql_page([], 1, 5)

    tp3 = MockTransport([("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                         ("candidate-api/graphql", graphql_none)])
    try:
        join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp3, rate_limiter=noop_rl(),
                                             include_details=False)
        check("join rowCount/items mismatch raises", False)
    except join_com.JoinComError:
        check("join rowCount/items mismatch raises", True)


JOIN_DETAIL = """<html>
<script id="island-page-data">{"pageData":{"job":{"id":"1000","status":"ONLINE","title":"Role 0"}}}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting",
"title":"Role 0","description":"&lt;p&gt;Build &lt;b&gt;robots&lt;/b&gt;&lt;/p&gt;",
"employmentType":"FULL_TIME","jobLocationType":"TELECOMMUTE",
"baseSalary":{"@type":"MonetaryAmount","currency":"EUR","value":{"@type":"QuantitativeValue","minValue":60000,"maxValue":80000,"unitText":"YEAR"}}}</script>
</html>"""


def test_join_detail_enrichment() -> None:
    def graphql(url, method, body):
        # HYBRID keeps is_remote None (explicit-only), so the detail page's
        # TELECOMMUTE can fill it — a listing-ONSITE conflict would correctly
        # keep the listing value (fill-only semantics, MIT parity).
        return 200, _gql_page([_gitem(0, workplaceType="HYBRID")], 1, 1)

    def detail(url, method, body):
        return 200, JOIN_DETAIL

    # The detail URL (…/companies/acme-gmbh/job-0) contains "join.com/companies",
    # so the specific job-page route must come FIRST.
    tp = MockTransport([("acme-gmbh/job", detail),
                        ("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                        ("candidate-api/graphql", graphql)])
    recs = join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp, rate_limiter=noop_rl())
    r = recs[0]
    check("join detail description decoded+stripped", r.description == "Build robots", repr(r.description))
    check("join detail salary", r.salary_min == 60000.0 and r.salary_max == 80000.0 and r.salary_currency == "EUR"
          and r.salary_period == "YEAR", str(r.salary_min))
    check("join TELECOMMUTE -> is_remote explicit", r.is_remote is True)
    check("join detail raw untouched (listing item)", json.loads(r.raw)["id"] == "1000")

    # closed: island status ARCHIVED -> is_stale (row kept, never dropped)
    def detail_archived(url, method, body):
        return 200, JOIN_DETAIL.replace('"status":"ONLINE"', '"status":"ARCHIVED","closedAt":"2026-12-01"')

    tp2 = MockTransport([("acme-gmbh/job", detail_archived),
                         ("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                         ("candidate-api/graphql", graphql)])
    recs2 = join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp2, rate_limiter=noop_rl())
    check("join ARCHIVED -> is_stale (row kept)", len(recs2) == 1 and recs2[0].is_stale is True)

    # 410 detail page -> closed
    def detail_410(url, method, body):
        return 410, b"no longer available"

    tp3 = MockTransport([("acme-gmbh/job", detail_410),
                         ("join.com/companies", lambda u, m, b: (200, COMPANY_PAGE)),
                         ("candidate-api/graphql", graphql)])
    recs3 = join_com.JoinComAdapter().fetch_jobs("acme-gmbh", transport=tp3, rate_limiter=noop_rl())
    check("join 410 detail -> is_stale", len(recs3) == 1 and recs3[0].is_stale is True)


def test_join_listed_total_semantics() -> None:
    check("total unfiltered", join_com._listed_total('{"pagination": {"total": 42}, "filters": {}}') == 42)
    check("total filtered -> None", join_com._listed_total('{"pagination": {"total": 5}, "filters": {"city": "X"}}') is None)
    check("total conflicting searches -> None",
          join_com._listed_total('{"pagination": {"total": 5}, "filters": {}} {"pagination": {"total": 7}, "filters": {}}') is None)
    check("strip double-encoded", join_com._strip_double_encoded("&lt;p&gt;Hi &lt;b&gt;you&lt;/b&gt;&lt;/p&gt;") == "Hi you")


# ---------------------------------------------------------------------------
# Personio
# ---------------------------------------------------------------------------

PERSONIO_ITEM = {"id": "P1", "name": "Engineer", "office": {"name": "Munich"},
                 "department": {"name": "R&D"}, "employment_type": "Working student",
                 "schedule": "Part time", "url": "https://acme.jobs.personio.com/job/P1"}

PERSONIO_FEED = """<?xml version="1.0"?><feed>
<position><id>P1</id><createdAt>2026-11-01T00:00:00Z</createdAt>
<jobDescription><name>Aufgabe</name><value>&lt;p&gt;Robots&lt;/p&gt;</value></jobDescription>
</position></feed>"""

PERSONIO_DETAIL = """<html><body>
<div class="page_jobDescription_abc123"><p>Detail <b>body</b> text</p></div>
<div class="page_footer">x</div></body></html>"""


def test_personio_listing_and_feed() -> None:
    def listing(url, method, body):
        if url.endswith("/search.json"):
            return 200, {"data": [PERSONIO_ITEM]}
        return 404, b"{}"

    def feed(url, method, body):
        return 200, PERSONIO_FEED

    tp = MockTransport([("/search.json", listing), ("/xml", feed),
                        ("/job/P1", lambda u, m, b: (404, b"{}"))])
    ad = personio.PersonioAdapter()
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("personio 1 record", len(recs) == 1)
    r = recs[0]
    check("personio feed fills posted_at", r.posted_at == "2026-11-01T00:00:00Z", str(r.posted_at))
    check("personio feed fills description", r.description == "Aufgabe\nRobots", repr(r.description))
    check("personio employment mapped (working student)", r.employment_type == "INTERN")
    check("personio location from office dict", r.location == "Munich")
    check("personio department dict->name", r.department == "R&D")
    check("personio is_remote None (no explicit flag)", r.is_remote is None)
    check("personio listing path recorded", ad.last_board["listing_path"] == "/search.json")


def test_personio_endpoint_fallback_and_404s() -> None:
    # search.json 404 -> /api/careers/jobs/list/ answers
    def listing(url, method, body):
        if url.endswith("/search.json"):
            return 404, b"{}"
        if url.endswith("/api/careers/jobs/list/"):
            return 200, {"jobs": [PERSONIO_ITEM]}
        return 404, b"{}"

    tp = MockTransport([("/search.json", listing), ("/api/careers/jobs/list/", listing),
                        ("/xml", lambda u, m, b: (404, b"{}"))])
    recs = personio.PersonioAdapter().fetch_jobs("acme", transport=tp, rate_limiter=noop_rl(),
                                                 include_details=False)
    check("personio endpoint fallback works", len(recs) == 1)

    # 404 on EVERY listing path -> terminal PersonioError
    tp2 = MockTransport([])  # everything 404s
    try:
        personio.PersonioAdapter().fetch_jobs("ghost", transport=tp2, rate_limiter=noop_rl())
        check("personio all-404 raises", False)
    except personio.PersonioError as exc:
        check("personio all-404 raises (no careers site)", "no careers site" in str(exc))


def test_personio_detail_fallback() -> None:
    def listing(url, method, body):
        if url.endswith("/search.json"):
            return 200, {"data": [PERSONIO_ITEM]}
        return 404, b"{}"

    def detail(url, method, body):
        return 200, PERSONIO_DETAIL

    tp = MockTransport([("/search.json", listing), ("/xml", lambda u, m, b: (404, b"{}")),
                        ("/job/P1", detail)])
    recs = personio.PersonioAdapter().fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    check("personio detail fallback fills description",
          recs[0].description == "Detail body text", repr(recs[0].description))


# ---------------------------------------------------------------------------
# company_pages: greenhouse content=true + smartrecruiters pagination/details
# ---------------------------------------------------------------------------


def test_greenhouse_content_true() -> None:
    gh_item = {
        "id": 777, "title": "Robotics Engineer", "absolute_url": "https://boards.greenhouse.io/acme/jobs/777",
        "location": {"name": "Munich"}, "departments": [{"name": "Engineering"}],
        "content": "&lt;div&gt;&lt;p&gt;Build robots&lt;/p&gt;&lt;/div&gt;",
        "first_published": "2026-11-01T00:00:00-04:00", "updated_at": "2026-12-01T00:00:00-05:00",
        "requisition_id": "See Opening ID", "company_name": "Acme Inc",
        "metadata": [{"name": "Team", "value": "R&D"}],
    }
    gh_item2 = dict(gh_item, id=778, title="Second", requisition_id="REQ-42")

    def gh(url, method, body):
        return 200, {"jobs": [gh_item, gh_item2]}

    tp = MockTransport([("boards-api.greenhouse.io", gh)])
    ad = company_pages.CompanyPagesAdapter()
    # A bare token routes through the watchlist (resolve_ats needs a URL).
    ad.watchlist = {"acme": company_pages.WatchlistEntry("Acme Inc", "greenhouse", "acme")}
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    url_used = tp.requests[0]["url"]
    check("greenhouse boards-api + content=true",
          "boards-api.greenhouse.io/v1/boards/acme/jobs?content=true" in url_used, url_used)
    check("greenhouse 2 records", len(recs) == 2)
    r = recs[0]
    check("greenhouse content unescaped once, tags kept",
          r.description.startswith("<div><p>Build robots"), repr(r.description[:40]))
    check("greenhouse first_published -> posted_at", r.posted_at == "2026-11-01T00:00:00-04:00")
    check("greenhouse updated_at -> source_updated_at", r.source_updated_at == "2026-12-01T00:00:00-05:00")
    check("greenhouse placeholder requisition filtered", r.requisition_id is None)
    check("greenhouse real requisition kept", recs[1].requisition_id == "REQ-42")
    check("greenhouse company_name used", r.company == "Acme Inc")
    check("greenhouse department", r.department == "Engineering")


def test_smartrecruiters_pagination_and_details() -> None:
    page1 = [{"id": f"sr{i}", "name": f"Role {i}", "location": {"city": "Berlin", "country": "Germany", "remote": True},
              "typeOfEmployment": {"id": "permanent", "label": "Permanent"}, "refNumber": f"REF-{i}",
              "releasedDate": "2026-11-15T00:00:00Z", "department": {"label": "Eng"},
              "function": {"label": "Software"}} for i in range(100)]
    page2 = [dict(page1[0], id="sr100", name="Role 100", location={"city": "Munich", "remote": False})]

    def sr_list(url, method, body):
        offset = int(url.split("offset=")[1]) if "offset=" in url else 0
        if offset == 0:
            return 200, {"content": page1, "totalFound": 101}
        if offset == 100:
            return 200, {"content": page2, "totalFound": 101}
        return 200, {"content": [], "totalFound": 101}

    def sr_detail(url, method, body):
        if url.endswith("/sr0"):
            return 200, {"id": "sr0", "name": "Role 0", "active": False}
        if url.endswith("/sr1"):
            return 400, {"code": "ILLEGAL_ARGUMENT", "message": "posting of another company"}
        return 200, {"id": url.rsplit("/", 1)[-1], "name": "x", "active": True,
                     "jobAd": {"sections": {
                         "companyDescription": {"text": "<p>Company</p>"},
                         "jobDescription": {"text": "<p>Main <b>duties</b></p>"},
                         "qualifications": {"text": "<p>Degree</p>"},
                         "additionalInformation": {"text": "<p>Benefits</p>"}}},
                     "applyUrl": "https://apply.example/x"}

    tp = MockTransport([("api.smartrecruiters.com/v1/companies/acme/postings?", sr_list),
                        ("api.smartrecruiters.com/v1/companies/acme/postings/sr", sr_detail)])
    ad = company_pages.CompanyPagesAdapter()
    ad.watchlist = {"acme": company_pages.WatchlistEntry("Acme", "smartrecruiters", "acme")}
    recs = ad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    offsets = [r["url"].split("offset=")[1] for r in tp.requests if "postings?" in r["url"]]
    check("sr offset pagination 0 then 100", offsets[:2] == ["0", "100"], str(offsets))
    check("sr 101 records", len(recs) == 101, f"got {len(recs)}")
    r0 = next(r for r in recs if r.ats_id == "sr0")
    check("sr closed (active:false) -> is_stale, row kept", r0.is_stale is True)
    r1 = next(r for r in recs if r.ats_id == "sr1")
    check("sr wrong-company 400 -> row kept + error note",
          r1 is not None and any("400" in e for e in ad.last_board["errors"]))
    r2 = next(r for r in recs if r.ats_id == "sr2")
    check("sr sections concatenated in order",
          r2.description == "Main duties\n\nDegree\n\nBenefits\n\nCompany", repr(r2.description))
    check("sr applyUrl filled", r2.apply_url == "https://apply.example/x")
    check("sr refNumber -> requisition_id", r2.requisition_id == "REF-2")
    check("sr releasedDate -> posted_at", r2.posted_at == "2026-11-15T00:00:00Z")
    check("sr employment from typeOfEmployment.id", r2.employment_type == "FULL_TIME")
    check("sr remote explicit", r2.is_remote is True and r2.workplace_type == "remote")
    r100 = next(r for r in recs if r.ats_id == "sr100")
    check("sr remote=False explicit", r100.is_remote is False)


def test_oracle_listing_pagination() -> None:
    items1 = [{"Id": f"o{i}", "title": f"Oracle Role {i}", "PrimaryLocation": "Erlangen",
               "RequisitionNumber": f"ORN-{i}"} for i in range(2)]
    # envelope: {"items": [{"items": [...]}]}
    def oracle(url, method, body):
        if "recruitingCEJobRequisitions" in url:
            offset = int(url.split("offset=")[1].split("&")[0]) if "offset=" in url else 0
            return 200, {"items": [{"items": items1 if offset == 0 else []}]}
        return 200, {"ExternalDescriptionStr": "<p>Oracle duties</p>"}

    tp = MockTransport([("oraclecloud.com", oracle)])
    ad = company_pages.CompanyPagesAdapter()
    recs = ad.fetch_jobs("https://hdjq.fa.us2.oraclecloud.com?site_number=CX_1",
                         transport=tp, rate_limiter=noop_rl())
    check("oracle 2 records (short 2nd page stops)", len(recs) == 2, f"got {len(recs)}")
    check("oracle finder+siteNumber in URL",
          any("finder=findReqs;siteNumber=CX_1" in r["url"] for r in tp.requests))
    check("oracle detail description filled (stripped)", recs[0].description == "Oracle duties", repr(recs[0].description))
    check("oracle requisition from RequisitionNumber", recs[0].requisition_id == "ORN-0")


# ---------------------------------------------------------------------------
# SuccessFactors
# ---------------------------------------------------------------------------


# Feed item WITHOUT description/pubDate: the microdata detail page fills the
# gaps (feed-first precedence: whatever the feed carries wins and is never
# overwritten by the detail pass).
SF_RSS = """<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>Liebherr Engineer</title><link>https://careers.liebherr.com/job/123</link>
<guid>123</guid></item>
</channel></rss>"""

SF_LEGACY_XML = """<?xml version="1.0"?><xml><item>
<label>Position</label><value>Engineer Legacy</value>
<label>Location</label><value>Friedrichshafen</value>
<label>Req ID</label><value>REQ-9</value>
<link>https://career1.successfactors.com/job/REQ-9</link>
</item></xml>"""

SF_DETAIL_PAGE = """<html><head>
<meta name="datePosted" content="2026-12-02">
<meta name="validThrough" content="2027-01-31">
<meta name="streetAddress" content="Otto-Hahn-Str. 26">
</head><body>
<div itemprop="description"><p>Microdata duties</p></div>
</body></html>"""


def test_sap_rm_feed_and_details() -> None:
    def feed(url, method, body):
        return 200, SF_RSS

    def detail(url, method, body):
        return 200, SF_DETAIL_PAGE

    tp = MockTransport([("/sitemal.xml", feed), ("/job/123", detail)])
    ad = sap_hr_cloud.SapHrCloudAdapter()
    recs = ad.fetch_jobs("https://careers.liebherr.com", transport=tp, rate_limiter=noop_rl())
    check("sap rm feed url (typo path)", "/sitemal.xml" in tp.requests[0]["url"], tp.requests[0]["url"])
    check("sap 1 record", len(recs) == 1)
    r = recs[0]
    check("sap title", r.title == "Liebherr Engineer")
    check("sap detail description (microdata)", r.description == "<p>Microdata duties</p>", repr(r.description))
    check("sap detail datePosted", r.posted_at == "2026-12-02")
    check("sap validThrough -> application_deadline", r.application_deadline == "2027-01-31")
    check("sap streetAddress -> location", r.location == "Otto-Hahn-Str. 26")
    check("sap raw retained", json.loads(r.raw)["title"] == "Liebherr Engineer")


def test_sap_legacy_and_closed() -> None:
    def legacy_feed(url, method, body):
        check("legacy feed params", "career_ns=job_listing_summary" in url and "resultType=XML" in url, url)
        return 200, SF_LEGACY_XML

    def closed_page(url, method, body):
        return 200, f"<html><body><p>{sap_hr_cloud.LEGACY_CLOSED_TEXT}</p></body></html>"

    tp = MockTransport([("successfactors.com/career", legacy_feed), ("/job/", closed_page)])
    ad = sap_hr_cloud.SapHrCloudAdapter()
    recs = ad.fetch_jobs("https://career1.successfactors.com/career?company=LIEB",
                         transport=tp, rate_limiter=noop_rl())
    check("sap legacy 1 record", len(recs) == 1)
    if recs:
        check("sap legacy title from labeled field", recs[0].title == "Engineer Legacy", recs[0].title)
        check("sap legacy location", recs[0].location == "Friedrichshafen")
        check("sap legacy closed text -> is_stale", recs[0].is_stale is True)

    # bare slug refused (no host guessing)
    try:
        sap_hr_cloud.SapHrCloudAdapter().fetch_jobs("lumbering-tenant", transport=tp, rate_limiter=noop_rl())
        check("sap bare slug refused", False)
    except sap_hr_cloud.SapError:
        check("sap bare slug refused (URL form required)", True)

    # 410 feed -> retired
    tp2 = MockTransport([("/sitemal.xml", lambda u, m, b: (410, b"{}"))])
    try:
        sap_hr_cloud.SapHrCloudAdapter().fetch_jobs("https://gone.example.com", transport=tp2, rate_limiter=noop_rl())
        check("sap 410 feed raises", False)
    except sap_hr_cloud.SapError:
        check("sap 410 feed raises (retired site)", True)


# ---------------------------------------------------------------------------
# JSON-LD fallback + router
# ---------------------------------------------------------------------------

JD_PAGE = """<html><head>
<script type="application/ld+json">{"@type":"JobPosting","title":"Avionics Engineer",
"hiringOrganization":{"@type":"Organization","name":"Diehl","url":"https://diehl.example"},
"jobLocation":{"@type":"PostalAddress","addressLocality":"Friedrichshafen","addressRegion":"BW","addressCountry":"Germany"},
"datePosted":"2026-12-01","validThrough":"2027-03-01","employmentType":"CONTRACTOR",
"identifier":{"@type":"PropertyValue","value":"DIEH-42"},
"baseSalary":{"@type":"MonetaryAmount","currency":"EUR","value":{"@type":"QuantitativeValue","minValue":70000,"unitText":"YEAR"}},
"description":"<p>Avionics work</p>"}</script>
<script type="application/ld+json">not json at all</script>
<script type="application/ld+json">{"@type":"WebSite","name":"x"}</script>
<script type="application/ld+json">[{"@graph":[{"@type":"JobPosting","title":"Graph Role","datePosted":"2026-11-01"}]}]</script>
</head><body></body></html>"""


def test_jsonld_extraction_and_mapping() -> None:
    postings = jsonld_fallback.extract_job_postings(JD_PAGE)
    check("jsonld extracts 2 JobPostings (malformed + non-JP skipped)", len(postings) == 2, f"got {len(postings)}")
    titles = {p[0].get("title") for p in postings}
    check("jsonld titles", titles == {"Avionics Engineer", "Graph Role"}, str(titles))
    raw0 = postings[0][1]
    check("jsonld raw is exact block text", raw0.startswith('{"@type":"JobPosting"') and raw0.endswith("}"), raw0[:40])

    rec = jsonld_fallback.job_posting_to_record(postings[0][0], postings[0][1],
                                                source_url="https://diehl.example/job/1")
    check("jsonld rec title", rec is not None and rec.title == "Avionics Engineer")
    check("jsonld company", rec.company == "Diehl")
    check("jsonld location locality+region", rec.location == "Friedrichshafen, BW", rec.location)
    check("jsonld country name -> ISO", rec.country_iso == "DE")
    check("jsonld datePosted", rec.posted_at == "2026-12-01")
    check("jsonld validThrough -> application_deadline", rec.application_deadline == "2027-03-01")
    check("jsonld CONTRACTOR -> CONTRACT", rec.employment_type == "CONTRACT")
    check("jsonld identifier -> requisition_id", rec.requisition_id == "DIEH-42")
    check("jsonld salary", rec.salary_min == 70000.0 and rec.salary_currency == "EUR" and rec.salary_period == "YEAR")
    check("jsonld description kept as served", rec.description == "<p>Avionics work</p>")
    check("jsonld is_remote None (no TELECOMMUTE)", rec.is_remote is None)
    check("jsonld raw byte-for-byte", rec.raw == postings[0][1])

    # TELECOMMUTE -> explicit remote; placeholder identifier filtered
    p2 = {"@type": "JobPosting", "title": "Remote", "jobLocationType": "TELECOMMUTE",
          "identifier": "TBD"}
    rec2 = jsonld_fallback.job_posting_to_record(p2, "{}", source_url="https://x/y")
    check("jsonld TELECOMMUTE -> is_remote True", rec2.is_remote is True)
    check("jsonld placeholder identifier -> None", rec2.requisition_id is None)


def test_router_routing() -> None:
    cls, strategy, reason = jsonld_fallback.get_scraper_for_url("https://acme.wd3.myworkdayjobs.com/x")
    check("router workday -> registry/workday", strategy == "registry" and reason == "provider=workday")
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://job-boards.greenhouse.io/acme")
    check("router greenhouse -> company_pages", strategy == "registry" and cls is company_pages.CompanyPagesAdapter)
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("https://careers.rheinmetall.com/de/job/xyz")
    check("router career_site-ish -> jsonld_fallback", strategy == "jsonld_fallback")
    cls, strategy, _ = jsonld_fallback.get_scraper_for_url("")
    check("router empty -> none", strategy == "none" and cls is None)


# ---------------------------------------------------------------------------
# canonical45
# ---------------------------------------------------------------------------


def test_canonical45_emit_and_clearance() -> None:
    rec = JobRecord(global_id="g1", uuid="u1", ats_id="a1",
                    description="Wirbenötigen eine Sicherheitsfreigabe für die Rolle."
                    .replace("Wirbenötigen", "Wir benötigen"))
    d = canonical45.to_canonical_45(rec)
    check("canonical45 has 45 keys", len(d) == 45 and len(canonical45.CANONICAL_45_KEYS) == 45)
    check("canonical45 validates", canonical45.validate_canonical_45(d) == [],
          str(canonical45.validate_canonical_45(d)))
    clr = d["enrichment"]["clearance"]
    hmeta = canonical45._unpack_meta(d.get("raw"))
    clr_detail = hmeta.get("clearance_detail") or (clr if isinstance(clr, dict) else None)
    if isinstance(clr, dict):
        clr_detail = clr
    check("clearance stated detected", bool(clr_detail) and clr_detail.get("stated") is True and clr_detail.get("basis") == "sicherheitsfreigabe")
    check("clearance span recorded", bool(clr_detail) and clr_detail.get("span") == [19, 38], str((clr_detail or {}).get("span")))
    derived = hmeta.get("derived") or (d["enrichment"].get("derived") if isinstance(d["enrichment"].get("derived"), dict) else {})
    check("derived slots null-initialized",
          isinstance(derived, dict) and all(v is None for v in derived.values()))

    clean = JobRecord(global_id="g2", uuid="u2", ats_id="a2", description="Plain role, no clearance.")
    d2 = canonical45.to_canonical_45(clean)
    check("clearance None when not stated", d2["enrichment"]["clearance"] is None)

    en = JobRecord(global_id="g3", uuid="u3", ats_id="a3", description="A Top Secret security clearance is required.")
    check("EN security clearance detected",
          canonical45.detect_stated_clearance(en.description)["basis"] == "security clearance")

    check("requisition placeholder filtered", canonical45.is_real_requisition_id("See Opening ID") is None)
    check("requisition real kept", canonical45.is_real_requisition_id("REQ-42") == "REQ-42")

    # invalid record rejected at emit
    bad = JobRecord(global_id="", uuid="u", ats_id="a")
    try:
        canonical45.to_canonical_45(bad)
        check("canonical45 rejects invalid record", False)
    except ValueError:
        check("canonical45 rejects invalid record", True)


# ---------------------------------------------------------------------------
# live_runner (plan mode is offline; merge uses fixtures)
# ---------------------------------------------------------------------------


def test_live_runner_plan_mode() -> None:
    import io
    from contextlib import redirect_stdout

    buf = io.StringIO()
    with redirect_stdout(buf):
        rc = live_runner.main(["--provider", "workday",
                               "--url", "https://x.wd3.myworkdayjobs.com/xcareers",
                               "--limit", "7"])
    out = json.loads(buf.getvalue())
    check("plan mode exit 0", rc == 0)
    check("plan mode adapter", out["adapter"] == "WorkdayAdapter" and out["provider"] == "workday")
    check("plan mode board/limit", out["board"] == "https://x.wd3.myworkdayjobs.com/xcareers" and out["limit"] == 7)
    check("plan mode notes offline", "fetches nothing" in out["note"])

    buf2 = io.StringIO()
    with redirect_stdout(buf2):
        rc2 = live_runner.main(["--url", "https://careers.rheinmetall.com/de/job/xyz", "--limit", "3"])
    out2 = json.loads(buf2.getvalue())
    check("auto-route plan", out2["strategy"] == "jsonld_fallback" and rc2 == 0)


def _old_record(gid: str, title: str = "Old Title", desc: str = "Old description",
                req: str = "OLD-REQ") -> Dict[str, Any]:
    d = canonical45.empty_enrichment()
    return {
        "global_id": gid, "uuid": f"u-{gid}", "ats_id": gid, "requisition_id": req,
        "url": f"https://x/{gid}", "title": title, "company": "Old Co", "ats_type": "personio",
        "location": "Berlin", "country_iso": "DE", "region": None, "language": None,
        "lat": None, "lon": None, "is_remote": None,
        "salary_min": None, "salary_max": None, "salary_currency": None,
        "salary_period": None, "salary_summary": None, "compensation_components": None,
        "employment_type": "FULL_TIME", "department": None, "team": None,
        "experience": None, "workload_percentages": None, "engagement_type": None,
        "job_category": None, "education_requirements": None, "skill_requirements": None,
        "description": desc, "posted_at": "2026-01-01T00:00:00Z",
        "apply_url": None, "company_website": None, "commitment": None,
        "fetched_at": "2026-01-01T00:00:00Z", "source_created_at": None,
        "source_updated_at": None, "application_deadline": None,
        "workplace_type": None, "locations": None, "raw": "{}",
        "is_stale": None, "nuts_code": None, "enrichment": d,
    }


def test_live_runner_merge_hydration() -> None:
    old = [_old_record("gid-1", desc="Short"), _old_record("gid-2", title="Only In Old")]
    new_live = [_old_record("gid-1", title="Fresh Live Title", desc="A much longer verified live description here",
                            req="NEW-REQ")]
    merged, stats = live_runner.merge_snapshots(old, new_live,
                                                old_provenance={"gid-1": {"title": "static_snapshot",
                                                                           "description": "static_snapshot",
                                                                           "requisition_id": "static_snapshot"}})
    by_gid = {r["global_id"]: r for r in merged}
    check("merge keeps old-only row", "gid-2" in by_gid and stats["kept_old_only"] == 1)
    check("merge upgraded live fields", by_gid["gid-1"]["title"] == "Fresh Live Title")
    check("merge longer description wins", by_gid["gid-1"]["description"].startswith("A much longer"))
    check("merge requisition upgraded (live > static)", by_gid["gid-1"]["requisition_id"] == "NEW-REQ")
    check("merge stats", stats["merged"] == 1 and stats["new_only"] == 0)
    check("merged records still 45-key valid",
          all(canonical45.validate_canonical_45(r) == [] for r in merged))

    # NULL preservation: a live fetch with NULL title/desc must NOT wipe stored values
    null_live = [_old_record("gid-1", title="", desc="")]
    null_live[0]["title"] = None
    null_live[0]["description"] = None
    merged2, _ = live_runner.merge_snapshots(old, null_live,
                                             old_provenance={"gid-1": {"title": "live_verified_ats",
                                                                        "description": "live_verified_ats"}})
    by2 = {r["global_id"]: r for r in merged2}
    check("merge NULL never overwrites (same-rank live keeps existing)",
          by2["gid-1"]["title"] == "Old Title" and by2["gid-1"]["description"] == "Short",
          f"{by2['gid-1']['title']!r} / {by2['gid-1']['description']!r}")


# ---------------------------------------------------------------------------
# Registry sanity
# ---------------------------------------------------------------------------


def test_registry_includes_new_adapters() -> None:
    provs = registry.registered_providers()
    for p in ("workday", "jsonld_fallback", "join_com", "personio", "company_pages", "sap_hr_cloud"):
        check(f"registry has {p}", p in provs)


# ---------------------------------------------------------------------------


def main() -> int:
    tests = [
        test_workday_detect_and_parse,
        test_workday_posted_on_and_requisition,
        test_workday_pagination_and_completeness,
        test_workday_cap_proven_subdivision,
        test_workday_cap_unprovable_flagged,
        test_workday_capped_sum_exceeds_total,
        test_workday_airbus_8facet_subdivision_and_limit,
        test_workday_wrap_guard,
        test_workday_details_and_limit,
        test_join_company_resolution_and_guards,
        test_join_graphql_pagination_rules,
        test_join_detail_enrichment,
        test_join_listed_total_semantics,
        test_personio_listing_and_feed,
        test_personio_endpoint_fallback_and_404s,
        test_personio_detail_fallback,
        test_greenhouse_content_true,
        test_smartrecruiters_pagination_and_details,
        test_oracle_listing_pagination,
        test_sap_rm_feed_and_details,
        test_sap_legacy_and_closed,
        test_jsonld_extraction_and_mapping,
        test_router_routing,
        test_canonical45_emit_and_clearance,
        test_live_runner_plan_mode,
        test_live_runner_merge_hydration,
        test_registry_includes_new_adapters,
    ]
    for t in tests:
        print(f"\n== {t.__name__} ==")
        reset_breakers()
        t()
    print(f"\n{'=' * 60}\nPASS: {PASS}  FAIL: {FAIL}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())