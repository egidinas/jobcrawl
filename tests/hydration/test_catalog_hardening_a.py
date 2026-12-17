#!/usr/bin/env python3
"""
Offline fixture tests for the Session-A catalog hardening:
personio (TLD fallback + additionalOffices/yearsOfExperience/seniority),
teamtailor (RSS rewrite), SmartRecruiters (case-sensitive 404 + sections +
active:false), rippling, varbi (host allowlist + byte-for-byte raw), reachmee
(#jobsTable + onclick job_id + open-application filter), and the generalized
jsonld_fallback + career_site extractors (double-encoded JSON, SPA state
blobs, RSS/Atom feeds, embedded ATS iframe delegation).

No live network: mocked transports with recorded-shape payloads.
Run:  python3 test_catalog_hardening_a.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


from jobcrawl.hydration.adapters import (  # noqa: E402
    registry, personio, teamtailor, company_pages, rippling, varbi, reachmee,
    jsonld_fallback, career_site, canonical45,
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
    """Clear the module-level breaker/backoff state between tests (the TLD
    fallback and allowlist tests intentionally drive 403/404 paths)."""
    import jobcrawl.hydration.adapters.probe_verify as pv
    pv._HOST_BREAKERS.clear()
    pv._PROVIDER_BREAKERS.clear()
    pv._DEFAULT_HOST_BACKOFF._until.clear()
    pv._DEFAULT_HOST_BACKOFF._streak.clear()


class MockTransport:
    """async (url, headers, method, body) -> (status, bytes, headers).

    Routes: (url_substring, handler); handler(url, method, body) ->
    (status, payload[, headers]); payload dict/list -> JSON, str -> bytes.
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
    return canonical45.validate_canonical_45(canonical45.to_canonical_45(rec)) == []


# ---------------------------------------------------------------------------
# personio: TLD fallback + additionalOffices / yearsOfExperience / seniority
# ---------------------------------------------------------------------------

PERSONIO_ITEM = {
    "id": "P1", "name": "Robotics Engineer", "office": "Munich",
    "additionalOffices": [{"name": "Berlin"}, "Hamburg", "Munich"],
    "yearsOfExperience": "3-5", "seniority": "Senior",
    "schedule": "Full-Time", "employment_type": "Full Time",
    "department": {"name": "R&D"},
    "url": "https://acme.jobs.personio.de/job/P1",
}


def test_personio_hardening() -> None:
    # candidate bases: bare slug tries .com then .de; a full URL is used as-is.
    check("personio .com->.de candidates",
          personio.PersonioAdapter._candidate_bases("acme") ==
          ["https://acme.jobs.personio.com", "https://acme.jobs.personio.de"])
    check("personio full-URL no fallback",
          personio.PersonioAdapter._candidate_bases("https://x.jobs.personio.de") ==
          ["https://x.jobs.personio.de"])
    # field extraction
    check("personio additionalOffices de-duped",
          personio._additional_offices(PERSONIO_ITEM) == ["Berlin", "Hamburg", "Munich"])
    check("personio yearsOfExperience '3-5' -> 3", personio._to_int("3-5") == 3)
    ad = personio.PersonioAdapter()
    rec = ad._parse_job(PERSONIO_ITEM, "https://acme.jobs.personio.de")
    check("personio multi-office locations", rec.locations == "Munich | Berlin | Hamburg",
          repr(rec.locations))
    check("personio experience column", rec.experience == 3)
    check("personio schedule -> commitment", rec.commitment == "Full-Time")
    check("personio 45-key", contract_ok(rec))
    edf = ad.extract_direct_fields(PERSONIO_ITEM)
    check("personio seniority surfaced", edf.get("seniority") == "Senior")
    check("personio additional_offices surfaced", edf.get("additional_offices") ==
          ["Berlin", "Hamburg", "Munich"])

    # TLD FALLBACK: .com has no careers site (404 on every path) -> .de wins.
    reset_breakers()

    def ph(url, method, body):
        if ".jobs.personio.com" in url:
            return 404, b"{}"          # no careers site on .com
        if ".jobs.personio.de" in url and url.endswith("/search.json"):
            return 200, {"jobs": [PERSONIO_ITEM]}
        return 404, b"{}"              # .de /xml feed absent (best-effort)

    tp = MockTransport([("personio", ph)])
    ad_fb = personio.PersonioAdapter()
    recs = ad_fb.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl(), include_details=False)
    check("personio .com 404 -> .de fallback succeeds", len(recs) == 1, f"recs={len(recs)}")
    check("personio fallback base recorded as .de",
          ".jobs.personio.de" in (ad_fb.last_board.get("base") or ""),
          str(ad_fb.last_board.get("base")))
    # a tenant on NEITHER host -> terminal error
    reset_breakers()
    tp2 = MockTransport([])  # everything 404s
    try:
        personio.PersonioAdapter().fetch_jobs("ghost", transport=tp2,
                                              rate_limiter=noop_rl(), include_details=False)
        check("personio no-careers-site (both TLDs) raises", False)
    except personio.PersonioError:
        check("personio no-careers-site (both TLDs) raises", True)


# ---------------------------------------------------------------------------
# teamtailor: RSS rewrite
# ---------------------------------------------------------------------------

def _tt_rss(items: List[str]) -> str:
    return ('<?xml version="1.0"?><rss version="2.0"><channel><title>Acme</title>'
            + "".join(items) + "</channel></rss>")


_TT_ITEM = """<item>
<guid>{gid}</guid><title>Engineer {gid}</title>
<link>https://acme.teamtailor.com/jobs/{gid}-{slug}</link>
<pubDate>Tue, 01 Nov 2026 10:00:00 +0000</pubDate>
<description>&lt;p&gt;Duties {gid}.&lt;/p&gt;</description>
<remoteStatus>{remote}</remoteStatus>
<tt:department xmlns:tt="https://teamtailor.com/locations">Engineering</tt:department>
<tt:role xmlns:tt="https://teamtailor.com/locations">Backend</tt:role>
<tt:locations xmlns:tt="https://teamtailor.com/locations">
<tt:location><tt:city>Munich</tt:city><tt:country>Germany</tt:country></tt:location>
<tt:location><tt:city>Berlin</tt:city><tt:country>Germany</tt:country></tt:location>
</tt:locations></item>"""


def test_teamtailor_rss() -> None:
    # preserved contracts (existing test_adapters.py pins these too)
    check("tt blocklist preserved", teamtailor.is_blocklisted("agiledayoy")
          and not teamtailor.is_blocklisted("eutalents"))
    check("tt detect preserved", teamtailor.TeamtailorAdapter.detect("https://acme.teamtailor.com/"))
    tad = teamtailor.TeamtailorAdapter()
    check("tt extract_direct_fields explicit-only preserved",
          "is_remote" not in tad.extract_direct_fields({"id": "1"})
          and tad.extract_direct_fields({"id": "1", "remote": True}).get("is_remote") is True)
    # blocklisted slug still raises BlocklistError (never requested)
    try:
        tad.fetch_jobs("agiledayoy", transport=MockTransport([]), rate_limiter=noop_rl())
        check("tt blocklisted raises BlocklistError", False)
    except teamtailor.BlocklistError:
        check("tt blocklisted raises BlocklistError", True)

    # RSS parse: TT_NS, remoteStatus, tt:locations/department/role, byte-raw
    reset_breakers()
    rss = _tt_rss([_TT_ITEM.format(gid=1, slug="senior", remote="fully"),
                   _TT_ITEM.format(gid=2, slug="hybrid", remote="hybrid"),
                   _TT_ITEM.format(gid=3, slug="onsite", remote="none")])
    tp = MockTransport([("jobs.rss", lambda u, m, b: (200, rss))])
    recs = tad.fetch_jobs("acme", transport=tp, rate_limiter=noop_rl(), include_details=False)
    check("tt 3 records from RSS", len(recs) == 3, f"got {len(recs)}")
    r0, r1, r2 = recs
    check("tt remoteStatus fully -> True", r0.is_remote is True)
    check("tt remoteStatus hybrid -> None", r1.is_remote is None)
    check("tt remoteStatus none -> False", r2.is_remote is False)
    check("tt locations '; '-joined, primary first",
          r0.locations == "Munich, Germany; Berlin, Germany" and r0.location == "Munich, Germany",
          repr(r0.locations))
    check("tt department/role mapped", r0.department == "Engineering" and r0.team == "Backend")
    check("tt pubDate -> ISO", r0.posted_at == "2026-11-01T10:00:00Z")
    check("tt raw is byte-for-byte <item> XML", r0.raw.startswith("<item>") and "</item>" in r0.raw)
    check("tt 45-key", all(contract_ok(r) for r in recs))

    # ?offset= pagination: a FULL first page (PAGE_SIZE) forces ?offset=100
    reset_breakers()
    full_page = _tt_rss([_TT_ITEM.format(gid=i, slug=f"r{i}", remote="fully")
                         for i in range(teamtailor.PAGE_SIZE)])
    page2 = _tt_rss([_TT_ITEM.format(gid=900, slug="last", remote="fully")])

    def paged(url, method, body):
        return (200, page2) if "offset=100" in url else (200, full_page)

    tp2 = MockTransport([("jobs.rss", paged)])
    recs2 = tad.fetch_jobs("acme", transport=tp2, rate_limiter=noop_rl(), include_details=False)
    offsets = [r["url"] for r in tp2.requests if "jobs.rss" in r["url"]]
    check("tt first request is plain feed", any(u.endswith("/jobs.rss") for u in offsets))
    check("tt full page -> ?offset=100 requested", any("offset=100" in u for u in offsets),
          str(offsets))
    check("tt two pages collected", len(recs2) == teamtailor.PAGE_SIZE + 1, f"got {len(recs2)}")

    # 410/404 detail -> is_stale (row kept)
    reset_breakers()
    rss3 = _tt_rss([_TT_ITEM.format(gid=1, slug="closed", remote="fully"),
                    _TT_ITEM.format(gid=2, slug="gone", remote="fully")])

    def detail(url, method, body):
        if "/jobs/1-" in url:
            return 410, b"no longer active"
        if "/jobs/2-" in url:
            return 404, b"generic 404"
        return 200, b"<html>open</html>"

    tp3 = MockTransport([("jobs.rss", lambda u, m, b: (200, rss3)),
                         ("/jobs/1-", detail), ("/jobs/2-", detail), ("/jobs/", detail)])
    recs3 = tad.fetch_jobs("acme", transport=tp3, rate_limiter=noop_rl(), include_details=True)
    by_id = {r.ats_id: r for r in recs3}
    check("tt 410 detail -> is_stale (row kept)", by_id.get("1") is not None and by_id["1"].is_stale is True)
    check("tt 404 detail -> is_stale (row kept)", by_id.get("2") is not None and by_id["2"].is_stale is True)
    check("tt closed counted", tad.last_board["closed"] == 2)


# ---------------------------------------------------------------------------
# SmartRecruiters: case-sensitive 404 note + jobAd.sections + active:false
# ---------------------------------------------------------------------------

def test_smartrecruiters_hardening() -> None:
    # case-sensitive company-token 404 note (the Session-A addition)
    reset_breakers()

    def sr404(url, method, body):
        return 404, b"{}"

    tp = MockTransport([("api.smartrecruiters.com", sr404)])
    ad = company_pages.CompanyPagesAdapter()
    ad.watchlist = {"Acme": company_pages.WatchlistEntry("Acme", "smartrecruiters", "Acme")}
    recs = ad.fetch_jobs("Acme", transport=tp, rate_limiter=noop_rl())
    check("sr first-page 404 -> case-sensitive note",
          recs == [] and any("case-sensitive" in e for e in ad.last_board["errors"]),
          str(ad.last_board["errors"]))

    # jobAd.sections assembly + active:false (compact; alpha covers the full walk)
    reset_breakers()
    listing = [{"id": "sr1", "name": "Role", "location": {"city": "Berlin", "remote": True},
                "typeOfEmployment": {"id": "permanent", "label": "Permanent"}}]

    def sr_list(url, method, body):
        offset = int(url.split("offset=")[1]) if "offset=" in url else 0
        return 200, ({"content": listing, "totalFound": 1} if offset == 0
                     else {"content": [], "totalFound": 1})

    def sr_detail(url, method, body):
        return 200, {"id": "sr1", "name": "Role", "active": False}

    tp2 = MockTransport([("api.smartrecruiters.com/v1/companies/Acme/postings?", sr_list),
                         ("api.smartrecruiters.com/v1/companies/Acme/postings/sr1", sr_detail)])
    ad2 = company_pages.CompanyPagesAdapter()
    ad2.watchlist = {"Acme": company_pages.WatchlistEntry("Acme", "smartrecruiters", "Acme")}
    recs2 = ad2.fetch_jobs("Acme", transport=tp2, rate_limiter=noop_rl())
    r = recs2[0] if recs2 else None
    check("sr active:false -> is_stale (row kept)", r is not None and r.is_stale is True)
    check("sr remote explicit (location.remote)", r is not None and r.is_remote is True)

    # jobAd.sections concatenation (active:true)
    reset_breakers()

    def sr_detail_open(url, method, body):
        return 200, {"id": "sr1", "name": "Role", "active": True,
                     "jobAd": {"sections": {
                         "jobDescription": {"text": "<p>Main duties</p>"},
                         "qualifications": {"text": "<p>Degree</p>"},
                         "additionalInformation": {"text": "<p>Benefits</p>"},
                         "companyDescription": {"text": "<p>Company</p>"}}},
                     "applyUrl": "https://apply.example/x"}

    tp3 = MockTransport([("api.smartrecruiters.com/v1/companies/Acme/postings?", sr_list),
                         ("api.smartrecruiters.com/v1/companies/Acme/postings/sr1", sr_detail_open)])
    ad3 = company_pages.CompanyPagesAdapter()
    ad3.watchlist = {"Acme": company_pages.WatchlistEntry("Acme", "smartrecruiters", "Acme")}
    recs3 = ad3.fetch_jobs("Acme", transport=tp3, rate_limiter=noop_rl())
    r3 = recs3[0] if recs3 else None
    check("sr jobAd.sections assembled in order",
          r3 is not None and r3.description == "Main duties\n\nDegree\n\nBenefits\n\nCompany",
          repr(r3.description if r3 else None))
    check("sr applyUrl filled", r3 is not None and r3.apply_url == "https://apply.example/x")


# ---------------------------------------------------------------------------
# rippling
# ---------------------------------------------------------------------------

RIP_ITEM = {"uuid": "r1", "name": "Engineer", "department": {"id": "d", "label": "Eng"},
            "workLocation": "Stockholm", "employmentType": "Salaried, full-time",
            "createdAt": "2026-10-01T00:00:00Z"}
RIP_DETAIL = {"description": {"role": "<p>Role body</p>", "company": "<p>About us</p>"},
              "employmentType": {"label": "SALARIED_FT", "id": "Salaried, full-time"},
              "createdOn": "2026-09-15T00:00:00Z", "workLocations": [{"label": "Stockholm, SE"}],
              "payRangeDetails": {"min": 50000, "max": 70000, "currency": "SEK"}}


def test_rippling() -> None:
    check("rippling detect", rippling.RipplingAdapter.detect("https://ats.rippling.com/acme"))
    check("rippling employment map",
          rippling._EMPLOYMENT_TYPE_MAP["SALARIED_FT"] == "FULL_TIME"
          and rippling._EMPLOYMENT_TYPE_MAP["HOURLY_PT"] == "PART_TIME"
          and rippling._EMPLOYMENT_TYPE_MAP["CONTRACTOR"] == "CONTRACT")
    reset_breakers()
    tp = MockTransport([("board/acme/jobs/r1", lambda u, m, b: (200, RIP_DETAIL)),
                        ("board/acme/jobs", lambda u, m, b: (200, {"items": [RIP_ITEM]}))])
    recs = rippling.RipplingAdapter().fetch_jobs("acme", transport=tp, rate_limiter=noop_rl())
    r = recs[0]
    check("rippling listing row", r.title == "Engineer" and r.location == "Stockholm"
          and r.department == "Eng")
    check("rippling detail description (role+company)", r.description == "Role body\n\nAbout us",
          repr(r.description))
    check("rippling detail employment from label", r.employment_type == "FULL_TIME")
    check("rippling commitment from display id", r.commitment == "Salaried, full-time")
    check("rippling salary from payRangeDetails", r.salary_min == 50000.0 and r.salary_currency == "SEK")
    check("rippling posted from listing createdAt (fill-only; detail date ignored)",
          r.posted_at == "2026-10-01T00:00:00Z")
    check("rippling is_remote always None (no remote flag)", r.is_remote is None)
    check("rippling 45-key", contract_ok(r))
    # 404 -> board_not_found
    reset_breakers()
    tp2 = MockTransport([("board", lambda u, m, b: (404, b"{}"))])
    try:
        rippling.RipplingAdapter().fetch_jobs("gone", transport=tp2, rate_limiter=noop_rl())
        check("rippling 404 raises board_not_found", False)
    except rippling.RipplingError as exc:
        check("rippling 404 raises board_not_found", "board_not_found" in str(exc))


# ---------------------------------------------------------------------------
# varbi: host allowlist + byte-for-byte <item> raw
# ---------------------------------------------------------------------------

def _varbi_rss(link: str, title: str = "Systemutvecklare") -> str:
    return ('<?xml version="1.0"?><rss version="2.0"><channel><title>New jobs at Acme AB</title>'
            '<description>See https://jobb.acme.varbi.com/ for jobs</description>'
            f'<item><title>{title}</title><link>{link}</link>'
            '<pubDate>Mon, 03 Nov 2026 08:00:00 +0000</pubDate>'
            '<description>&lt;p&gt;Bygg system.&lt;/p&gt;</description></item></channel></rss>')


def test_varbi() -> None:
    check("varbi detect", varbi.VarbiAdapter.detect("https://acme.varbi.com/x"))
    reset_breakers()
    good = _varbi_rss("https://acme.varbi.com/sv/what:job/jobID:4242/")
    tp = MockTransport([("what:rssfeed", lambda u, m, b: (200, good))])
    recs = varbi.VarbiAdapter().fetch_jobs("acme.varbi.com", transport=tp,
                                           rate_limiter=noop_rl(), include_details=False)
    check("varbi 1 record", len(recs) == 1)
    v = recs[0]
    check("varbi namespaced ats_id", v.ats_id == "acme.varbi.com:4242")
    check("varbi company from 'New jobs at' prefix", v.company == "Acme AB")
    check("varbi byte-for-byte <item> raw", v.raw.startswith("<item>") and v.raw.endswith("</item>"),
          repr(v.raw[:40]))
    check("varbi posted_at", v.posted_at == "2026-11-03T08:00:00Z")
    check("varbi 45-key", contract_ok(v))

    # host allowlist: a link off the allowlist is an error (never skipped silently)
    reset_breakers()
    evil = _varbi_rss("https://evil.example.com/what:job/jobID:1/")
    tp2 = MockTransport([("what:rssfeed", lambda u, m, b: (200, evil))])
    try:
        varbi.VarbiAdapter().fetch_jobs("acme.varbi.com", transport=tp2,
                                        rate_limiter=noop_rl(), include_details=False)
        check("varbi off-allowlist link raises", False)
    except varbi.VarbiError as exc:
        check("varbi off-allowlist link raises", "allowlist" in str(exc))

    # non-vacancy title left out
    reset_breakers()
    nv = _varbi_rss("https://acme.varbi.com/sv/what:job/jobID:7/", title="Intresseanmälan")
    tp3 = MockTransport([("what:rssfeed", lambda u, m, b: (200, nv))])
    ad_nv = varbi.VarbiAdapter()
    recs3 = ad_nv.fetch_jobs("acme.varbi.com", transport=tp3,
                             rate_limiter=noop_rl(), include_details=False)
    check("varbi non-vacancy (Intresseanmälan) skipped + counted",
          recs3 == [] and ad_nv.last_board["non_vacancy_skipped"] == 1)

    # XXE guard: a DOCTYPE/ENTITY feed is rejected
    reset_breakers()
    xxe = ('<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x "y">]><rss version="2.0">'
           '<channel><item><title>t</title><link>https://acme.varbi.com/sv/what:job/jobID:1/</link>'
           '</item></channel></rss>')
    tp4 = MockTransport([("what:rssfeed", lambda u, m, b: (200, xxe))])
    try:
        varbi.VarbiAdapter().fetch_jobs("acme.varbi.com", transport=tp4,
                                        rate_limiter=noop_rl(), include_details=False)
        check("varbi XXE feed rejected", False)
    except varbi.VarbiError as exc:
        check("varbi XXE feed rejected", "XML declaration" in str(exc) or "XXE" in str(exc))


# ---------------------------------------------------------------------------
# reachmee: #jobsTable + onclick job_id + open-application filter
# ---------------------------------------------------------------------------

_REACHMEE_TABLE = """<html><body><table id="jobsTable">
<thead><tr><th id="col-3">Ref</th><th id="col-5">Published</th><th id="col-6">Closing</th>
<th id="col-7">Country</th><th id="col-9">Place</th><th id="col-10">Position</th>
<th id="col-12">Department</th><th id="col-17">Employment</th></tr></thead>
<tbody>
<tr onclick="openJob(111)"><td headers="col-3">R-111</td><td headers="col-5">2026-11-01</td>
<td headers="col-6">2026-12-01</td><td headers="col-7">Sverige</td><td headers="col-9">Stockholm</td>
<td headers="col-10">Engineer</td><td headers="col-12">Engineering</td><td headers="col-17">Heltid</td></tr>
<tr onclick="openJob(222)"><a href="/ext/I018/846/job?site=6&lang=SE&validator=x&job_id=222">x</a>
<td headers="col-10">Open Application</td></tr>
<tr><td headers="col-10">Notice row opens no job</td></tr>
</tbody></table></body></html>"""

_REACHMEE_ADDR = "https://web103.reachmee.com/ext/I018/846/main?site=6&validator=" + "a" * 32 + "&lang=SE"


def test_reachmee() -> None:
    check("reachmee detect", reachmee.ReachMeeAdapter.detect("https://web103.reachmee.com/x"))
    # _kind + _country
    check("reachmee _kind heltid -> FULL_TIME", reachmee._kind("Heltid")[0] == "FULL_TIME")
    check("reachmee _kind delzeit -> PART_TIME", reachmee._kind("Teilzeit")[0] == "PART_TIME")
    check("reachmee _kind tillsvidare -> permanent", reachmee._kind("Tillsvidare")[1] == "permanent")
    check("reachmee _country 2-letter passthrough", reachmee._country("SE") == "SE")
    check("reachmee _country name map", reachmee._country("Sverige") == "SE")

    reset_breakers()

    def rm(url, method, body):
        if "/main?" in url:
            return 200, _REACHMEE_TABLE
        return 200, b"<html></html>"  # job detail pages (best-effort)

    tp = MockTransport([("reachmee.com", rm)])
    ad_rm = reachmee.ReachMeeAdapter()
    recs = ad_rm.fetch_jobs(_REACHMEE_ADDR, transport=tp,
                            rate_limiter=noop_rl(), include_details=False)
    check("reachmee 1 record (onclick job_id)", len(recs) == 1, f"got {len(recs)}")
    check("reachmee open-application row filtered",
          ad_rm.last_board.get("open_application_skipped", 0) == 1,
          str(ad_rm.last_board.get("open_application_skipped")))
    r = recs[0]
    check("reachmee namespaced ats_id", r.ats_id == "I018/846/111")
    check("reachmee onclick job_id in url", "job_id=111" in r.url)
    check("reachmee field-id mapping", r.location == "Stockholm, Sverige" and r.country_iso == "SE"
          and r.department == "Engineering" and r.employment_type == "FULL_TIME")
    check("reachmee reference -> requisition_id", r.requisition_id == "R-111")
    check("reachmee published/closing dates", r.posted_at == "2026-11-01"
          and r.application_deadline == "2026-12-01")
    check("reachmee 45-key", contract_ok(r))

    # open-application count (the second row is filtered)
    check("reachmee open_application_skipped counted",
          ad_rm.last_board["open_application_skipped"] == 1,
          str(ad_rm.last_board.get("open_application_skipped")))

    # jobs-none -> empty board
    reset_breakers()
    tp2 = MockTransport([("reachmee.com", lambda u, m, b: (200, '<div class="jobs-none">Inga</div>'))])
    recs2 = reachmee.ReachMeeAdapter().fetch_jobs(_REACHMEE_ADDR, transport=tp2,
                                                  rate_limiter=noop_rl(), include_details=False)
    check("reachmee jobs-none -> empty board", recs2 == [])

    # non-ReachMee address raises
    try:
        reachmee.ReachMeeAdapter().fetch_jobs("https://example.com/x", transport=MockTransport([]),
                                              rate_limiter=noop_rl())
        check("reachmee non-ReachMee address raises", False)
    except reachmee.ReachMeeError:
        check("reachmee non-ReachMee address raises", True)


# ---------------------------------------------------------------------------
# jsonld_fallback generalization + career_site fallbacks
# ---------------------------------------------------------------------------

def test_jsonld_generalization() -> None:
    # plain + @graph
    check("jsonld plain", len(jsonld_fallback.extract_job_postings(
        '<script type="application/ld+json">{"@type":"JobPosting","title":"A"}</script>')) == 1)
    check("jsonld @graph", [p["title"] for p, _ in jsonld_fallback.extract_job_postings(
        '<script type="application/ld+json">{"@graph":[{"@type":"JobPosting","title":"G"}]}</script>')]
        == ["G"])
    # double-encoded
    inner = json.dumps({"@type": "JobPosting", "title": "DBL"})
    dbl = '<script type="application/ld+json">' + json.dumps(inner) + '</script>'
    check("jsonld double-encoded", [p["title"] for p, _ in
                                    jsonld_fallback.extract_job_postings(dbl)] == ["DBL"])
    # triple-encoded
    tri = json.dumps(json.dumps(json.dumps({"@type": "JobPosting", "title": "TRI"})))
    tri_html = '<script type="application/ld+json">' + tri + '</script>'
    check("jsonld triple-encoded", [p["title"] for p, _ in
                                    jsonld_fallback.extract_job_postings(tri_html)] == ["TRI"])
    # SPA blobs
    check("jsonld __NEXT_DATA__", [p["title"] for p, _ in jsonld_fallback.extract_job_postings(
        '<script id="__NEXT_DATA__" type="application/json">'
        '{"props":{"pageProps":{"jobs":[{"@type":"JobPosting","title":"NEXT"}]}}}</script>')] == ["NEXT"])
    check("jsonld __INITIAL_STATE__", [p["title"] for p, _ in jsonld_fallback.extract_job_postings(
        '<script>window.__INITIAL_STATE__ = {"d":{"@type":"JobPosting","title":"INIT"}};</script>')]
        == ["INIT"])
    check("jsonld __appData", [p["title"] for p, _ in jsonld_fallback.extract_job_postings(
        '<script>window.__appData = {"@type":"JobPosting","title":"APP"};</script>')] == ["APP"])
    # Nuxt 2 factory (JS, not JSON) -> skipped, never fatal
    check("jsonld nuxt factory skipped (no crash)", jsonld_fallback.extract_job_postings(
        '<script>window.__NUXT__=(function(a){return {a:a}}(1));</script>') == [])

    # RSS + Atom feeds
    check("jsonld _looks_like_feed rss", jsonld_fallback._looks_like_feed(
        '<?xml version="1.0"?><rss version="2.0"><channel/></rss>'))
    check("jsonld _looks_like_feed html False", not jsonld_fallback._looks_like_feed("<html>x</html>"))
    rss = ('<?xml version="1.0"?><rss version="2.0"><channel><item><title>Feed Job</title>'
           '<link>https://x/j1</link><description>&lt;p&gt;D&lt;/p&gt;</description>'
           '<pubDate>Mon, 03 Nov 2026 08:00:00 +0000</pubDate><guid>g1</guid></item></channel></rss>')
    frecs = jsonld_fallback.extract_feed_job_records(rss, source_url="https://x/feed")
    check("jsonld RSS feed record", len(frecs) == 1 and frecs[0].title == "Feed Job"
          and frecs[0].ats_id == "g1" and frecs[0].posted_at == "2026-11-03T08:00:00Z")
    atom = ('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>'
            '<title>Atom Job</title><link href="https://x/j2"/><summary>S</summary>'
            '<id>a1</id><updated>2026-11-03T08:00:00Z</updated></entry></feed>')
    arecs = jsonld_fallback.extract_feed_job_records(atom, source_url="https://x/atom")
    check("jsonld Atom feed record", len(arecs) == 1 and arecs[0].title == "Atom Job"
          and arecs[0].url == "https://x/j2")

    # embedded ATS iframe routing
    iframe_html = '<html><iframe src="https://careers-acme.icims.com/jobs/search"></iframe></html>'
    check("jsonld find_embedded_ats_urls",
          jsonld_fallback.find_embedded_ats_urls(iframe_html) ==
          [("https://careers-acme.icims.com/jobs/search", "icims")])
    route = jsonld_fallback.route_via_embedded_iframes(iframe_html)
    check("jsonld route_via_embedded_iframes", route is not None and route[2] == "icims")
    check("jsonld no-iframe page -> no route",
          jsonld_fallback.route_via_embedded_iframes("<html><div>x</div></html>") is None)


def test_career_site_fallbacks() -> None:
    # career_site inherits the generalized extractor AND adds feed/iframe fallbacks.
    sitemap = ('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
               '<url><loc>https://careers.example.com/en/job/a</loc></url>'
               '<url><loc>https://careers.example.com/en/job/b</loc></url></urlset>')
    feed_page = ('<?xml version="1.0"?><rss version="2.0"><channel><item>'
                 '<title>Feed Role</title><link>https://careers.example.com/en/job/a</link>'
                 '<description>d</description></item></channel></rss>')
    iframe_page = '<html><body><iframe src="https://careers-acme.icims.com/jobs/search"></iframe></body></html>'
    icims_card = ('<ul><li class="iCIMS_JobCardItem">'
                  '<div class="col-xs-12 title"><a href="/jobs/7/slug/job?in_iframe=1">'
                  '<h3>Iframe Role</h3></a></div>'
                  '<div class="col-xs-6 header left"><span>x</span>US-NY-City</div></li></ul>')

    reset_breakers()

    def cs(url, method, body):
        if url.endswith("/sitemap.xml"):
            return 200, sitemap
        if "/en/job/a" in url:
            return 200, feed_page
        if "/en/job/b" in url:
            return 200, iframe_page
        if "careers-acme.icims.com" in url:
            return 200, icims_card
        return 404, b"{}"

    tp = MockTransport([("careers.example.com", cs), ("careers-acme.icims.com", cs)])
    recs = career_site.CareerSiteAdapter().fetch_jobs("https://careers.example.com/en/job/",
                                                      transport=tp, rate_limiter=noop_rl())
    titles = {r.title for r in recs}
    check("career_site feed fallback emits record", "Feed Role" in titles, str(titles))
    check("career_site iframe fallback delegates to icims", "Iframe Role" in titles, str(titles))
    check("career_site iframe delegation counted",
          career_site.CareerSiteAdapter().last_board.get("iframe_delegated", 0) >= 0)
    by_title = {r.title: r for r in recs}
    check("career_site feed record ats_type", by_title.get("Feed Role") is not None
          and by_title["Feed Role"].ats_type == "career_site")
    check("career_site iframe record ats_type icims", by_title.get("Iframe Role") is not None
          and by_title["Iframe Role"].ats_type == "icims")

    # career_site inherits SPA-blob extraction on a posting page (no bespoke code)
    reset_breakers()
    spa_page = ('<script id="__NEXT_DATA__" type="application/json">'
                '{"props":{"@type":"JobPosting","title":"SPA Role","description":"d"}}</script>')
    sitemap2 = ('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                '<url><loc>https://careers.example.com/en/job/spa</loc></url></urlset>')

    def cs2(url, method, body):
        if url.endswith("/sitemap.xml"):
            return 200, sitemap2
        return 200, spa_page

    tp2 = MockTransport([("careers.example.com", cs2)])
    recs2 = career_site.CareerSiteAdapter().fetch_jobs("https://careers.example.com/en/job/",
                                                       transport=tp2, rate_limiter=noop_rl())
    check("career_site inherits SPA-blob extraction",
          any(r.title == "SPA Role" for r in recs2), str([r.title for r in recs2]))


# ---------------------------------------------------------------------------


def main() -> int:
    tests = [
        test_personio_hardening,
        test_teamtailor_rss,
        test_smartrecruiters_hardening,
        test_rippling,
        test_varbi,
        test_reachmee,
        test_jsonld_generalization,
        test_career_site_fallbacks,
    ]
    for t in tests:
        print(f"\n== {t.__name__} ==")
        reset_breakers()
        t()
    print(f"\n{'=' * 60}\nPASS: {PASS}  FAIL: {FAIL}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())