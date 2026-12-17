#!/usr/bin/env python3
"""
Offline tests for Session C1 long-tail adapters (no live network):
pinpoint, jazzhr, zoho_recruit, dvinci, homerun, jobvite.

Covers: URL detection, pagination/errors, stale/closed markers, explicit
consumed_keys + positive non-duplicate unmapped_fields rescue, and 45-key JS
export validity.

Run:
    python3 test_longtail_c1.py
"""

from __future__ import annotations

import html as html_mod
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, canonical45,
    pinpoint, jazzhr, zoho_recruit, dvinci, homerun, jobvite,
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


# ---------------------------------------------------------------------------
# Pinpoint
# ---------------------------------------------------------------------------

def test_pinpoint() -> None:
    reset_breakers()
    check("pinpoint detect", pinpoint.PinpointAdapter.detect("https://acme.pinpointhq.com/postings.json"))
    check("pinpoint no-detect", not pinpoint.PinpointAdapter.detect("https://acme.greenhouse.io"))

    item = {
        "id": "abc-123", "title": "Backend Engineer", "url": "https://acme.pinpointhq.com/postings/abc-123",
        "location": {"name": "Berlin, Germany", "city": "Berlin", "country": "DE"},
        "compensation_minimum": 60000, "compensation_maximum": 80000,
        "compensation_currency": "EUR", "compensation_frequency": "yearly",
        "workplace_type": "remote", "employment_type": "full_time",
        "department": {"name": "Engineering"},
        "description": "<p>Build things</p>",
        "key_responsibilities": "<ul><li>Code</li></ul>",
        "key_responsibilities_header": "Responsibilities",
        "deadline_at": "2026-12-31T23:59:59Z",
        "created_at": "2026-12-01T10:00:00Z",
        "extra_pinpoint_field": "keep-me",
        "hiring_manager": "Jane Doe",
    }

    def handler(url, method, body):
        if url.endswith("/postings.json"):
            return 200, {"data": [item]}
        return None

    a = pinpoint.PinpointAdapter()
    recs = a.fetch_jobs("acme", transport=MockTransport([( "pinpointhq.com", handler)]), rate_limiter=noop_rl())
    check("pinpoint parsed 1 record", len(recs) == 1)
    r = recs[0]
    check("pinpoint title/url", r.title == "Backend Engineer" and r.url.endswith("/abc-123"))
    check("pinpoint remote explicit-only", r.is_remote is True)
    check("pinpoint employment mapped", r.employment_type == "FULL_TIME")
    check("pinpoint posted_at normalized", r.posted_at == "2026-12-01T10:00:00Z")
    check("pinpoint deadline normalized", r.application_deadline == "2026-12-31T23:59:59Z")
    check("pinpoint description joined", "Build things" in r.description and "Responsibilities" in r.description)

    out = assert_export(r, item, set(pinpoint.CONSUMED_KEYS), "pinpoint")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("pinpoint unmapped has extra field", um.get("extra_pinpoint_field") == "keep-me" and um.get("hiring_manager") == "Jane Doe")
    check("pinpoint unmapped excludes consumed", "title" not in um and "id" not in um and "description" not in um)

    # 404 closed marker
    reset_breakers()
    try:
        a.fetch_jobs("missing", transport=MockTransport([( "pinpointhq.com", lambda u,m,b: (404, {}))]), rate_limiter=noop_rl())
        check("pinpoint 404 raises", False)
    except Exception as e:
        check("pinpoint 404 raises", "not found" in str(e).lower() or "404" in str(e))


# ---------------------------------------------------------------------------
# JazzHR
# ---------------------------------------------------------------------------

def test_jazzhr() -> None:
    reset_breakers()
    check("jazzhr detect", jazzhr.JazzHRAdapter.detect("https://acme.applytojob.com/apply/jobs"))
    check("jazzhr no-detect", not jazzhr.JazzHRAdapter.detect("https://acme.lever.co"))

    listing_html = """
    <table><tr id="row_job_1" class="resumator_even_row"><td>
      <a class="job_title_link" href="/apply/jobs/details/12345?&">Data Engineer</a>
      <br /><span class="resumator_department">Engineering</span>
    </td><td>Berlin, Germany</td></tr></table>
    """
    detail_html = """
    <html><head>
    <script type="application/ld+json">{
      "@context":"http://schema.org","@type":"JobPosting",
      "title":"Data Engineer","datePosted":"2026-12-01",
      "employmentType":"FULL_TIME",
      "description":"<p>Build pipelines</p>",
      "jobLocation":{"@type":"Place","address":{"@type":"PostalAddress","addressLocality":"Berlin","addressCountry":"DE"}},
      "hiringOrganization":{"@type":"Organization","name":"Acme"}
    }</script>
    </head></html>
    """

    def handler(url, method, body):
        if url.endswith("/apply/jobs"):
            return 200, listing_html
        if "/apply/jobs/details/12345" in url:
            return 200, detail_html
        return None

    a = jazzhr.JazzHRAdapter()
    recs = a.fetch_jobs("acme", transport=MockTransport([( "applytojob.com", handler)]), rate_limiter=noop_rl())
    check("jazzhr parsed 1 record", len(recs) == 1)
    r = recs[0]
    check("jazzhr title/location", r.title == "Data Engineer" and "Berlin" in (r.location or ""))
    check("jazzhr posted_at preserved date-only", r.posted_at == "2026-12-01")
    check("jazzhr employment mapped", r.employment_type == "FULL_TIME")
    check("jazzhr description from jsonld", "Build pipelines" in (r.description or ""))

    raw_payload = {"id": "12345", "title": "Data Engineer", "department": "Engineering", "location": "Berlin, Germany", "_jsonld": {"@type":"JobPosting"}, "customBonus": "signing"}
    out = assert_export(r, raw_payload, set(jazzhr.CONSUMED_KEYS), "jazzhr")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("jazzhr unmapped keeps non-consumed", um.get("customBonus") == "signing")
    check("jazzhr unmapped excludes consumed", "title" not in um and "department" not in um)

    # 404 listing
    reset_breakers()
    try:
        a.fetch_jobs("missing", transport=MockTransport([( "applytojob.com", lambda u,m,b: (404, "nope"))]), rate_limiter=noop_rl())
        check("jazzhr 404 raises", False)
    except Exception:
        check("jazzhr 404 raises", True)

    # detail 410 stale marker => skipped
    reset_breakers()
    def handler_410(url, method, body):
        if url.endswith("/apply/jobs"):
            return 200, listing_html
        if "/apply/jobs/details/12345" in url:
            return 410, "gone"
        return None
    recs2 = a.fetch_jobs("acme", transport=MockTransport([( "applytojob.com", handler_410)]), rate_limiter=noop_rl())
    check("jazzhr 410 detail skipped (closed marker)", len(recs2) == 0)


# ---------------------------------------------------------------------------
# Zoho Recruit
# ---------------------------------------------------------------------------

def test_zoho_recruit() -> None:
    reset_breakers()
    check("zoho detect", zoho_recruit.ZohoRecruitAdapter.detect("https://acme.zohorecruit.eu/jobs/Careers"))
    check("zoho no-detect", not zoho_recruit.ZohoRecruitAdapter.detect("https://acme.lever.co"))

    jobs = [{
        "id": "1001", "Posting_Title": "Sales Engineer", "City": "Munich", "Country": "DE",
        "Remote_Job": False, "Job_Type": "Full time",
        "Date_Opened": "2026-12-01", "Job_Description": "<p>Sell stuff</p>",
        "Department": "Sales", "mystery_code": "X9"
    }]
    page = f"""<html><body>
      <input id="jobs" value="{html_mod.escape(json.dumps(jobs))}" />
      <input id="meta" value="{html_mod.escape(json.dumps({'company_name':'Acme GmbH'}))}" />
    </body></html>"""

    def handler(url, method, body):
        if "/jobs/Careers" in url:
            return 200, page
        return None

    a = zoho_recruit.ZohoRecruitAdapter()
    recs = a.fetch_jobs("acme", transport=MockTransport([( "zohorecruit", handler)]), rate_limiter=noop_rl())
    check("zoho parsed 1 record", len(recs) == 1)
    r = recs[0]
    check("zoho title/company", r.title == "Sales Engineer" and r.company == "Acme GmbH")
    check("zoho location", "Munich" in (r.location or ""))
    check("zoho posted_at date-only", r.posted_at == "2026-12-01")
    check("zoho employment mapped", r.employment_type == "FULL_TIME")
    check("zoho description html stripped", "Sell stuff" in (r.description or ""))

    out = assert_export(r, jobs[0], set(zoho_recruit.CONSUMED_KEYS), "zoho_recruit")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("zoho unmapped keeps mystery field", um.get("mystery_code") == "X9")
    check("zoho unmapped excludes consumed", "Posting_Title" not in um and "Job_Description" not in um)

    # 404
    reset_breakers()
    try:
        a.fetch_jobs("https://acme.zohorecruit.eu/jobs/Careers", transport=MockTransport([( "zohorecruit", lambda u,m,b: (404, "no"))]), rate_limiter=noop_rl())
        check("zoho 404 raises", False)
    except Exception:
        check("zoho 404 raises", True)


# ---------------------------------------------------------------------------
# d.vinci
# ---------------------------------------------------------------------------

def test_dvinci() -> None:
    reset_breakers()
    check("dvinci detect", dvinci.DvinciAdapter.detect("https://jobs.example.dvinci-hr.com/en/jobs"))
    check("dvinci no-detect", not dvinci.DvinciAdapter.detect("https://acme.teamtailor.com"))

    items = [
        {"id": 77, "title": "Ingenieur (m/w/d)", "location": {"city": "Hamburg", "countryCode": "DE"},
         "employmentType": "Vollzeit", "description": "<p>Entwickeln</p>",
         "publishedAt": "2026-12-01T08:00:00Z", "url": "/job/77", "internalRef": "REF-77"},
        {"id": 77, "title": "Engineer", "location": {"city": "Hamburg", "countryCode": "DE"},
         "employmentType": "Full-time", "description": "<p>Develop</p>",
         "publishedAt": "2026-12-01T08:00:00Z", "url": "/job/77-en"},
    ]

    def handler(url, method, body):
        if url.endswith("/jobPublication/list.json"):
            return 200, items
        return None

    a = dvinci.DvinciAdapter()
    recs = a.fetch_jobs("https://jobs.example.dvinci-hr.com", transport=MockTransport([( "dvinci-hr.com", handler)]), rate_limiter=noop_rl())
    check("dvinci dedup same id keeps first", len(recs) == 1)
    r = recs[0]
    check("dvinci title", r.title == "Ingenieur (m/w/d)")
    check("dvinci employment mapped", r.employment_type == "FULL_TIME")
    check("dvinci posted_at normalized", r.posted_at == "2026-12-01T08:00:00Z")
    check("dvinci country", r.country_iso == "DE")

    out = assert_export(r, items[0], set(dvinci.CONSUMED_KEYS), "dvinci")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("dvinci unmapped keeps internalRef", um.get("internalRef") == "REF-77")
    check("dvinci unmapped excludes consumed", "title" not in um and "location" not in um)

    # 410 closed
    reset_breakers()
    try:
        a.fetch_jobs("https://jobs.example.dvinci-hr.com", transport=MockTransport([( "dvinci-hr.com", lambda u,m,b: (410, {}))]), rate_limiter=noop_rl())
        check("dvinci 410 raises", False)
    except Exception:
        check("dvinci 410 raises", True)


# ---------------------------------------------------------------------------
# Homerun
# ---------------------------------------------------------------------------

def test_homerun() -> None:
    reset_breakers()
    check("homerun detect", homerun.HomerunAdapter.detect("https://acme.homerun.co/"))
    check("homerun no-detect", not homerun.HomerunAdapter.detect("https://acme.bamboohr.com"))

    feed = """<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>https://acme.homerun.co/jobs/123-sre</id>
        <title>Site Reliability Engineer</title>
        <updated>2026-12-01T10:00:00Z</updated>
        <published>2026-11-20T10:00:00Z</published>
        <link rel="alternate" href="https://acme.homerun.co/jobs/123-sre"/>
        <content type="html">&lt;p&gt;Keep systems up&lt;/p&gt; Location: Amsterdam Department: Platform</content>
        <author><name>Acme</name></author>
      </entry>
    </feed>"""

    def handler(url, method, body):
        if "/feed" in url or "feed.homerun.co" in url:
            return 200, feed
        return None

    a = homerun.HomerunAdapter()
    recs = a.fetch_jobs("acme", transport=MockTransport([( "homerun.co", handler)]), rate_limiter=noop_rl())
    check("homerun parsed 1 record", len(recs) == 1)
    r = recs[0]
    check("homerun title", r.title == "Site Reliability Engineer")
    check("homerun url", r.url.endswith("/123-sre"))
    check("homerun posted_at normalized", r.posted_at == "2026-11-20T10:00:00Z")
    check("homerun updated normalized", r.source_updated_at == "2026-12-01T10:00:00Z")
    check("homerun description text", "Keep systems up" in (r.description or ""))
    check("homerun explicit-only remote (missing)", r.is_remote is None)

    raw_payload = {"id": r.ats_id, "title": "Site Reliability Engineer", "url": r.url, "content": "x", "teamMood": "great"}
    out = assert_export(r, raw_payload, set(homerun.CONSUMED_KEYS), "homerun")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("homerun unmapped keeps extra", um.get("teamMood") == "great")
    check("homerun unmapped excludes consumed", "title" not in um and "url" not in um)

    # 404
    reset_breakers()
    try:
        a.fetch_jobs("missing", transport=MockTransport([( "homerun.co", lambda u,m,b: (404, "gone"))]), rate_limiter=noop_rl())
        check("homerun 404 raises", False)
    except Exception:
        check("homerun 404 raises", True)


# ---------------------------------------------------------------------------
# Jobvite
# ---------------------------------------------------------------------------

def test_jobvite() -> None:
    reset_breakers()
    check("jobvite detect", jobvite.JobviteAdapter.detect("https://jobs.jobvite.com/acme/search"))
    check("jobvite no-detect", not jobvite.JobviteAdapter.detect("https://acme.lever.co"))

    listing_p1 = """
    <html><body>
      <a href="/acme/job/oABC123">Product Manager</a>
      <a href="/acme/job/oDEF456">Designer</a>
      <a href="?page=2">Next</a>
    </body></html>
    """
    listing_p2 = """<html><body>No jobs found</body></html>"""
    detail = """
    <html><head>
      <script type="application/ld+json">{
        "@type":"JobPosting","title":"Product Manager","datePosted":"2026-12-01",
        "employmentType":"Full-time","description":"<p>Lead product</p>",
        "jobLocation":{"@type":"Place","address":{"addressLocality":"Berlin","addressCountry":"DE"}}
      }</script>
    </head><body><h1>Product Manager</h1></body></html>
    """
    detail2 = """<html><body><h1>Designer</h1></body></html>"""

    def handler(url, method, body):
        if "/acme/search" in url and "page=2" in url:
            return 200, listing_p2
        if "/acme/search" in url:
            return 200, listing_p1
        if "/acme/job/oABC123" in url:
            return 200, detail
        if "/acme/job/oDEF456" in url:
            return 200, detail2
        return None

    a = jobvite.JobviteAdapter()
    recs = a.fetch_jobs("acme", transport=MockTransport([( "jobvite.com", handler)]), rate_limiter=noop_rl(), limit=10)
    check("jobvite parsed 2 records across pages", len(recs) == 2)
    r = recs[0]
    check("jobvite title", r.title == "Product Manager")
    check("jobvite posted_at normalized", r.posted_at == "2026-12-01")
    check("jobvite employment mapped", r.employment_type == "FULL_TIME")
    check("jobvite description", "Lead product" in (r.description or ""))

    raw_payload = {"jobId": "oABC123", "title": "Product Manager", "url": r.url, "companySlug": "acme", "internalCode": "PM-1"}
    out = assert_export(r, raw_payload, set(jobvite.CONSUMED_KEYS), "jobvite")
    um = canonical45._unpack_meta(out.get("raw")).get("unmapped_fields", {})
    check("jobvite unmapped keeps internalCode", um.get("internalCode") == "PM-1")
    check("jobvite unmapped excludes consumed", "jobId" not in um and "title" not in um)

    # fail-loud on later page error
    reset_breakers()
    def handler_page2_err(url, method, body):
        if "/acme/search" in url and "page=2" in url:
            return 500, "boom"
        if "/acme/search" in url:
            return 200, listing_p1
        if "/acme/job/" in url:
            return 200, detail2
        return None
    try:
        jobvite.JobviteAdapter().fetch_jobs("acme", transport=MockTransport([( "jobvite.com", handler_page2_err)]), rate_limiter=noop_rl(), limit=10)
        check("jobvite later-page error fails loud", False)
    except Exception as e:
        check("jobvite later-page error fails loud", "page 2" in str(e).lower() or "500" in str(e))

    # closed/stale detail marker (410) skipped
    reset_breakers()
    def handler_410(url, method, body):
        if "/acme/search" in url:
            return 200, '<html><body><a href="/acme/job/oABC123">Product Manager</a></body></html>'
        if "/acme/job/oABC123" in url:
            return 410, "gone"
        return None
    recs2 = jobvite.JobviteAdapter().fetch_jobs("acme", transport=MockTransport([( "jobvite.com", handler_410)]), rate_limiter=noop_rl(), limit=10)
    check("jobvite 410 detail skipped", len(recs2) == 0)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> int:
    tests = [
        test_pinpoint,
        test_jazzhr,
        test_zoho_recruit,
        test_dvinci,
        test_homerun,
        test_jobvite,
    ]
    for t in tests:
        print(t.__name__)
        t()
    print(f"\n{'PASS' if not FAIL else 'FAIL'}: {PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
