#!/usr/bin/env python3
"""
Offline tests for Session C2 long-tail adapters (no live network):
manatal, dayforce, taleo, paycom, talentsoft, comeet, gem, jibe.

Run:
    python3 test_longtail_c2.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, canonical45,
    manatal, dayforce, taleo, paycom, talentsoft, comeet, gem, jibe,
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


def noop_rl() -> MinGapRateLimiter:
    return MinGapRateLimiter(0.0, sleeper=lambda s: None)


def reset_breakers() -> None:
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
                elif isinstance(payload, bytes):
                    pass
                else:
                    payload = str(payload).encode("utf-8")
                return status, payload, {"Content-Type": "application/json"}
        return 404, b"{}", {"Content-Type": "application/json"}


def assert_export(rec: JobRecord, raw_payload: Dict[str, Any], consumed_keys: set, provider: str) -> Dict[str, Any]:
    out = canonical45.to_canonical_45(rec, raw_payload=raw_payload, consumed_keys=consumed_keys)
    check(f"{provider} export has 45 keys", list(out.keys()) == list(canonical45.JS_45_KEYS))
    check(f"{provider} export uuid is null", out.get("uuid") is None)
    check(f"{provider} enrichment has 12 JS keys", list((out.get("enrichment") or {}).keys()) == list(canonical45.JS_ENRICHMENT_KEYS))
    clr = (out.get("enrichment") or {}).get("clearance")
    check(f"{provider} clearance is list[str]|None", clr is None or (isinstance(clr, list) and all(isinstance(x, str) for x in clr)))
    hmeta = canonical45._unpack_meta(out.get("raw"))
    check(f"{provider} hmeta present", isinstance(hmeta, dict) and hmeta.get("schema") == "hydration_internal_v1")
    return out


def test_manatal() -> None:
    reset_breakers()
    check("manatal detect", manatal.ManatalAdapter.detect("https://www.careers-page.com/acme"))
    check("manatal no-detect", not manatal.ManatalAdapter.detect("https://example.com/acme"))

    item = {
        "id": 101, "hash": "h101", "position_name": "Data Engineer", "description": "<p>Build</p>",
        "city": "Berlin", "country": "DE", "is_remote": True, "contract_details": "Full-time",
        "department": "Eng", "organization_name": "Acme", "published_at": "2026-01-02T03:04:05Z",
        "application_url": "https://www.careers-page.com/acme/job/h101/apply",
        "custom_bonus": "keep-me",
    }
    transport = MockTransport([
        ("page=2", lambda url, m, b: (200, {"count": 2, "next": None, "results": [{**item, "id": 102, "hash": "h102", "position_name": "Data Analyst"}]})),
        ("careers-page.com/api/v1.0/c/acme/jobs/", lambda url, m, b: (200, {"count": 2, "next": "https://www.careers-page.com/api/v1.0/c/acme/jobs/?page=2", "results": [item]})),
    ])
    a = manatal.ManatalAdapter()
    recs = a.fetch_jobs("acme", transport=transport, rate_limiter=noop_rl())
    check("manatal pagination fetched 2", len(recs) == 2)
    check("manatal ids", [r.ats_id for r in recs] == ["101", "102"])
    check("manatal posted_at normalized", recs[0].posted_at == "2026-01-02T03:04:05Z")
    check("manatal remote explicit", recs[0].is_remote is True)
    out = assert_export(recs[0], item, manatal.CONSUMED_KEYS, "manatal")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("manatal unmapped contains non-consumed key", "custom_bonus" in unm)
    check("manatal consumed key not leaked", "position_name" not in unm)

    reset_breakers()
    bad = MockTransport([
        ("page=2", lambda url, m, b: (500, {"error": "boom"})),
        ("careers-page.com/api/v1.0/c/acme/jobs/", lambda url, m, b: (200, {"count": 2, "next": "https://www.careers-page.com/api/v1.0/c/acme/jobs/?page=2", "results": [item]})),
    ])
    try:
        manatal.ManatalAdapter().fetch_jobs("acme", transport=bad, rate_limiter=noop_rl())
        check("manatal fail-loud later page", False, "expected error")
    except Exception:
        check("manatal fail-loud later page", True)


def test_gem() -> None:
    reset_breakers()
    check("gem detect", gem.GemAdapter.detect("https://jobs.gem.com/acme"))
    item = {
        "id": "gid1", "extId": "ext-1", "title": "PM", "descriptionHtml": "<p>Hello</p>",
        "locations": [{"name": "Paris", "isoCountry": "FR", "isRemote": False}],
        "job": {"department": {"name": "Product"}, "employmentType": "FULL_TIME", "locationType": "ONSITE"},
        "publishedAt": "2026-02-03T04:05:06Z", "mystery": "x",
    }
    transport = MockTransport([
        ("jobs.gem.com/api/public/graphql/batch", lambda url, m, b: (200, [{"data": {"oatsExternalJobPostings": {"jobPostings": [item]}}}])),
    ])
    a = gem.GemAdapter()
    recs = a.fetch_jobs("acme", transport=transport, rate_limiter=noop_rl())
    check("gem fetched 1", len(recs) == 1)
    check("gem ats_id extId", recs[0].ats_id == "ext-1")
    check("gem employment mapped", recs[0].employment_type == "FULL_TIME")
    check("gem remote explicit false", recs[0].is_remote is False)
    out = assert_export(recs[0], item, gem.CONSUMED_KEYS, "gem")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("gem unmapped keeps mystery", "mystery" in unm)
    check("gem consumed key not leaked", "title" not in unm)

    reset_breakers()
    bad = MockTransport([("jobs.gem.com/api/public/graphql/batch", lambda url, m, b: (200, [{"errors": [{"message": "nope"}]}]))])
    try:
        gem.GemAdapter().fetch_jobs("acme", transport=bad, rate_limiter=noop_rl())
        check("gem graphql error fail-loud", False)
    except Exception:
        check("gem graphql error fail-loud", True)


def test_comeet() -> None:
    reset_breakers()
    check("comeet detect", comeet.ComeetAdapter.detect("https://www.comeet.com/jobs/acme/99.006"))
    html = '''
    <html><script>var COMPANY_DATA = {"name":"Acme"};</script>
    <script>var COMPANY_POSITIONS_DATA = [
      {"uid":"A1.001","name":"Engineer","url_active_page":"https://www.comeet.com/jobs/acme/99.006/A1.001","location":{"city":"Berlin","country":"DE","is_remote":false},"employment_type":"full-time","department":"Eng","time_updated":1700000000,"custom_fields":{"details":[{"name":"Desc","value":"<p>Build</p>","order":1}]}, "extra_comeet":"y"},
      {"uid":"A1.002","name":"Internal","is_internal":true,"url_active_page":"https://www.comeet.com/jobs/acme/99.006/A1.002"}
    ];</script></html>
    '''
    transport = MockTransport([
        ("www.comeet.com/jobs/acme/99.006", lambda url, m, b: (200, html)),
    ])
    a = comeet.ComeetAdapter()
    recs = a.fetch_jobs("acme/99.006", transport=transport, rate_limiter=noop_rl())
    check("comeet fetched 1 (internal excluded)", len(recs) == 1)
    rec = recs[0]
    check("comeet ats_id", rec.ats_id == "A1.001")
    check("comeet employment mapped", rec.employment_type == "FULL_TIME")
    check("comeet posted_at normalized epoch", rec.posted_at == "2023-11-14T22:13:20Z")
    out = assert_export(rec, json.loads(rec.raw), comeet.CONSUMED_KEYS, "comeet")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("comeet unmapped keeps extra", "extra_comeet" in unm)
    check("comeet consumed key not leaked", "url_active_page" not in unm)

    reset_breakers()
    bad = MockTransport([("www.comeet.com/jobs/acme/99.006", lambda url, m, b: (404, "nope"))])
    try:
        comeet.ComeetAdapter().fetch_jobs("acme/99.006", transport=bad, rate_limiter=noop_rl())
        check("comeet 404 fail-loud", False)
    except Exception:
        check("comeet 404 fail-loud", True)


def test_jibe() -> None:
    reset_breakers()
    check("jibe detect api path", jibe.JibeAdapter.detect("https://careers.example.com/api/jobs?page=1"))
    item = {"data": {"req_id": "R1", "title": "Operator", "apply_url": "https://careers.example.com/jobs/r1", "city": "NYC", "state": "NY", "country": "US", "posted_date": "2026-03-01", "employment_type": "Full-Time", "company_name": "ExCo", "description": "<p>Do work</p>", "mystery_jibe": 1}}
    transport = MockTransport([
        ("page=1", lambda url, m, b: (200, {"totalCount": 2, "jobs": [item]})),
        ("page=2", lambda url, m, b: (200, {"totalCount": 2, "jobs": [{"data": {**item["data"], "req_id": "R2", "title": "Operator 2"}}]})),
    ])
    a = jibe.JibeAdapter()
    recs = a.fetch_jobs("careers.example.com", transport=transport, rate_limiter=noop_rl())
    check("jibe pagination fetched 2", len(recs) == 2)
    check("jibe posted_at normalized", recs[0].posted_at == "2026-03-01")
    check("jibe employment mapped", recs[0].employment_type == "FULL_TIME")
    out = assert_export(recs[0], item["data"], jibe.CONSUMED_KEYS, "jibe")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("jibe unmapped keeps mystery", "mystery_jibe" in unm)
    check("jibe consumed key not leaked", "apply_url" not in unm)

    reset_breakers()
    bad = MockTransport([
        ("page=1", lambda url, m, b: (200, {"totalCount": 2, "jobs": [item]})),
        ("page=2", lambda url, m, b: (500, {"e": 1})),
    ])
    try:
        jibe.JibeAdapter().fetch_jobs("careers.example.com", transport=bad, rate_limiter=noop_rl())
        check("jibe fail-loud later page", False)
    except Exception:
        check("jibe fail-loud later page", True)


def test_taleo() -> None:
    reset_breakers()
    base = "https://phe.tbe.taleo.net/phe01/ats/careers/v2/searchResults?org=ACME&cws=41"
    check("taleo detect", taleo.TaleoAdapter.detect(base))
    page1 = '''<html><body>
      <h4 class="oracletaleocwsv2-head-title"><a href="/phe01/ats/careers/v2/viewRequisition?org=ACME&cws=41&rid=100" class="viewJobLink">Engineer</a></h4>
      <a href="/phe01/ats/careers/v2/searchResults?next&rowFrom=10&org=ACME&cws=41">next</a>
    </body></html>'''
    page2 = '''<html><body>
      <h4 class="oracletaleocwsv2-head-title"><a href="/phe01/ats/careers/v2/viewRequisition?org=ACME&cws=41&rid=101" class="viewJobLink">Analyst</a></h4>
    </body></html>'''
    transport = MockTransport([
        ("rowFrom=10", lambda url, m, b: (200, page2)),
        ("searchResults", lambda url, m, b: (200, page1)),
    ])
    a = taleo.TaleoAdapter()
    recs = a.fetch_jobs(base, transport=transport, rate_limiter=noop_rl())
    check("taleo pagination fetched 2", len(recs) == 2)
    check("taleo ids", [r.ats_id for r in recs] == ["100", "101"])
    out = assert_export(recs[0], json.loads(recs[0].raw), taleo.CONSUMED_KEYS, "taleo")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("taleo unmapped empty for consumed-only payload", len(unm) == 0)

    reset_breakers()
    bad = MockTransport([
        ("rowFrom=10", lambda url, m, b: (500, "err")),
        ("searchResults", lambda url, m, b: (200, page1)),
    ])
    try:
        taleo.TaleoAdapter().fetch_jobs(base, transport=bad, rate_limiter=noop_rl())
        check("taleo fail-loud later page", False)
    except Exception:
        check("taleo fail-loud later page", True)

    reset_breakers()
    missing = MockTransport([("searchResults", lambda url, m, b: (404, "no"))])
    try:
        taleo.TaleoAdapter().fetch_jobs(base, transport=missing, rate_limiter=noop_rl())
        check("taleo 404 fail-loud", False)
    except Exception:
        check("taleo 404 fail-loud", True)


def test_dayforce() -> None:
    reset_breakers()
    check("dayforce detect", dayforce.DayforceAdapter.detect("https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL"))
    item = {"jobId": "J1", "title": "Dev", "city": "Toronto", "country": "CA", "datePosted": "2026-04-01", "employmentType": "Full-Time", "workLocationType": "Remote", "applyUrl": "https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL/jobs/1", "jobDescription": "<p>Hi</p>", "dayforce_extra": "z"}
    next_data = '<html><script id="__NEXT_DATA__" type="application/json">' + json.dumps({"props":{"pageProps":{"jobPostings":[item]}}}) + '</script></html>'
    transport = MockTransport([
        ("jobs.dayforcehcm.com", lambda url, m, b: (200, next_data)),
    ])
    a = dayforce.DayforceAdapter()
    recs = a.fetch_jobs("acme", transport=transport, rate_limiter=noop_rl())
    check("dayforce fetched 1", len(recs) == 1)
    rec = recs[0]
    check("dayforce posted_at normalized", rec.posted_at == "2026-04-01")
    check("dayforce remote explicit true", rec.is_remote is True)
    check("dayforce employment mapped", rec.employment_type == "FULL_TIME")
    out = assert_export(rec, item, dayforce.CONSUMED_KEYS, "dayforce")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("dayforce unmapped keeps extra", "dayforce_extra" in unm)
    check("dayforce consumed key not leaked", "applyUrl" not in unm)

    reset_breakers()
    bad = MockTransport([("jobs.dayforcehcm.com", lambda url, m, b: (410, "gone"))])
    try:
        dayforce.DayforceAdapter().fetch_jobs("acme", transport=bad, rate_limiter=noop_rl())
        check("dayforce 410 fail-loud", False)
    except Exception:
        check("dayforce 410 fail-loud", True)


def test_paycom() -> None:
    reset_breakers()
    check("paycom detect", paycom.PaycomAdapter.detect("https://www.paycomonline.net/v4/ats/web.php/portal/ABC/jobs"))
    item = {"id": 55, "title": "Nurse", "city": "Dallas", "state": "TX", "country": "US", "postedDate": "2026-05-06", "employmentType": "Part-Time", "description": "<p>Care</p>", "status": "Open", "paycom_extra": {"k": 1}}
    transport = MockTransport([
        ("web.php/jobs/search", lambda url, m, b: (200, {"jobs": [item]})),
        ("portal/ABC/jobs", lambda url, m, b: (404, {})),
        ("job-postings", lambda url, m, b: (404, {})),
    ])
    a = paycom.PaycomAdapter()
    recs = a.fetch_jobs("https://www.paycomonline.net/v4/ats/web.php/portal/ABC/jobs", transport=transport, rate_limiter=noop_rl())
    check("paycom fetched 1", len(recs) == 1)
    rec = recs[0]
    check("paycom posted_at normalized", rec.posted_at == "2026-05-06")
    check("paycom employment mapped", rec.employment_type == "PART_TIME")
    out = assert_export(rec, item, paycom.CONSUMED_KEYS, "paycom")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("paycom unmapped keeps extra", "paycom_extra" in unm)
    check("paycom consumed key not leaked", "employmentType" not in unm)

    # closed/stale marker
    closed = {**item, "id": 56, "status": "Closed"}
    transport2 = MockTransport([("web.php/jobs/search", lambda url, m, b: (200, {"jobs": [closed]}))])
    recs2 = paycom.PaycomAdapter().fetch_jobs("ABC", transport=transport2, rate_limiter=noop_rl())
    check("paycom closed marker sets stale", len(recs2) == 1 and recs2[0].is_stale is True)


def test_talentsoft() -> None:
    reset_breakers()
    check("talentsoft detect", talentsoft.TalentsoftAdapter.detect("https://acme.talent-soft.com/offre-de-emploi/liste-toutes-offres.aspx"))
    page1 = '''<html><body>
    <ul>
      <li class="ts-offer-list-item offerlist-item">
        <h3><a class="ts-offer-list-item__title-link" href="/offre-de-emploi/emploi-dev_100.aspx">Developer</a></h3>
        <span data-reference="REF100"></span>
        <ul class="ts-offer-list-item__description"><li>Réf. : REF100</li><li>13/11/2026</li><li>CDI</li><li>Paris</li></ul>
      </li>
      <li class="ts-offer-list-item offerlist-item">
        <h3><a class="ts-offer-list-item__title-link" href="/offre-de-emploi/emploi-ops_101.aspx">Ops</a></h3>
        <span data-reference="REF101"></span>
        <ul class="ts-offer-list-item__description"><li>14/11/2026</li><li>CDD</li><li>Lyon</li><li>mystery</li></ul>
      </li>
    </ul>
    <ul class="pager"><li class="active"><a>1</a></li><li><a href="?mode=list&page=2">2</a></li></ul>
    </body></html>'''
    page2 = '''<html><body><ul>
      <li class="ts-offer-list-item offerlist-item">
        <h3><a class="ts-offer-list-item__title-link" href="/offre-de-emploi/emploi-qa_102.aspx">QA</a></h3>
        <span data-reference="REF102"></span>
        <ul class="ts-offer-list-item__description"><li>15/11/2026</li><li>Stage</li><li>Lille</li></ul>
      </li>
    </ul>
    <ul class="pager"><li><a href="?mode=list&page=1">1</a></li><li class="active"><a>2</a></li></ul></body></html>'''
    transport = MockTransport([
        ("page=2", lambda url, m, b: (200, page2)),
        ("liste-toutes-offres.aspx", lambda url, m, b: (200, page1)),
    ])
    a = talentsoft.TalentsoftAdapter()
    recs = a.fetch_jobs("acme", transport=transport, rate_limiter=noop_rl())
    check("talentsoft pagination fetched 3", len(recs) == 3)
    check("talentsoft ids unique", len({r.ats_id for r in recs}) == 3)
    check("talentsoft date normalized", recs[0].posted_at == "2026-11-13")
    check("talentsoft employment mapped", recs[0].employment_type == "FULL_TIME")
    # positive unmapped: listed contains 'mystery' but listed is consumed; add a synthetic key by checking raw payload behavior
    raw0 = json.loads(recs[0].raw)
    raw0["talentsoft_extra"] = "keep"
    out = assert_export(recs[0], raw0, talentsoft.CONSUMED_KEYS, "talentsoft")
    hmeta = canonical45._unpack_meta(out.get("raw")) or {}
    unm = hmeta.get("unmapped_fields") or {}
    check("talentsoft unmapped keeps extra", "talentsoft_extra" in unm)
    check("talentsoft consumed key not leaked", "reference" not in unm)

    reset_breakers()
    bad = MockTransport([
        ("page=2", lambda url, m, b: (500, "err")),
        ("liste-toutes-offres.aspx", lambda url, m, b: (200, page1)),
    ])
    try:
        talentsoft.TalentsoftAdapter().fetch_jobs("acme", transport=bad, rate_limiter=noop_rl())
        check("talentsoft fail-loud later page", False)
    except Exception:
        check("talentsoft fail-loud later page", True)


def main() -> int:
    tests = [
        test_manatal,
        test_gem,
        test_comeet,
        test_jibe,
        test_taleo,
        test_dayforce,
        test_paycom,
        test_talentsoft,
    ]
    for t in tests:
        print(t.__name__)
        t()
    print(f"\n{'PASS' if not failures else 'FAIL'}: {PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


failures = []  # not used; we track PASS/FAIL
if __name__ == "__main__":
    raise SystemExit(main())
