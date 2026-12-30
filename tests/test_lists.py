import gzip
import json

from jobcrawl.enrich import lists as L

URLS = [("https://www.amazon.jobs/en/jobs/3183163/brand-designer", "Brand Designer, Amazon Leo"), ("https://jobs.dayforcehcm.com/en-US/fairbanksmorse/CANDIDATEPORTAL/jobs/8242", "Control Specialist"),
        ("https://jobs.dayforcehcm.com/en-US/chromalloy/CANDIDATEPORTAL/jobs/8242", "Control Specialist"), ("https://swissto12.careers.hibob.com/jobs/d2bb9c90-c263-43ed-b827-4c9f0fbee9aa", "Lead AIT Electrical Engineer (m/f/d)")]


def run(tmp_path, source, answer):
    p = tmp_path / "a.gz"; p.write_bytes(gzip.compress(json.dumps(answer).encode())); L.IDX.clear(); L.begin(L.postings(URLS)); _, hits, new = L.read((source, str(p)))
    return {u: {a: b for a, b, _ in f} for u, f in hits}, new


def test_fields_get_their_place(tmp_path):
    hits, _ = run(tmp_path, "https://www.amazon.jobs/en/search.json?offset=0", {"jobs": [{"id_icims": "3183163", "job_path": "/en/jobs/3183163/brand-designer", "title": "Brand Designer, Amazon Leo", "job_category": "Marketing & PR", "job_schedule_type": "full-time", "team": {"id": None, "label": "team-project-kuiper"}, "basic_qualifications": "- 3+ years<br/>of design"}]})
    f = hits[URLS[0][0]]; assert (f["function"], f["hours"], f["reference"], f["department"]) == ("Marketing & PR", "full-time", "3183163", "team-project-kuiper") and "3+ years" in f["_requirements"]


def test_same_number_at_two_tenants(tmp_path):
    hits, _ = run(tmp_path, "https://jobs.dayforcehcm.com/api/geo/fairbanksmorse/jobposting/search", {"jobPostings": [{"jobPostingId": 8242, "jobReqId": 1796, "jobTitle": "Control Specialist", "hasVirtualLocation": True, "postingStartTimestampUTC": "2026-09-17T06:00:00+00:00"}]})
    assert list(hits) == [URLS[1][0]] and hits[URLS[1][0]]["workplace"] == "remote" and hits[URLS[1][0]]["posted"] == "2026-09-17"


def test_other_title_is_another_job(tmp_path):
    hits, _ = run(tmp_path, "https://www.amazon.jobs/en/search.json", {"jobs": [{"id": "3183163", "title": "Warehouse Associate", "job_category": "Logistics"}]}); assert not hits


def test_pay_heading_and_unknown_names(tmp_path):
    hits, new = run(tmp_path, "https://swissto12.careers.hibob.com/api/job-ad", {"groups": [{"label": "AIT", "positions": [{"id": URLS[3][0].rsplit("/", 1)[-1], "title": "Lead AIT Electrical Engineer", "payTransparencyMinSalary": 90000, "payTransparencyMaxSalary": 110000, "payTransparencySalaryCurrency": "CHF", "departmentId": 26, "bonusScheme": "yes"}]}]})
    f = hits[URLS[3][0]]; assert f["pay"] == "90000-110000 CHF per year" and f["department"] == "AIT" and any(k.endswith("bonusScheme") for k in new)
