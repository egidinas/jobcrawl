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


def test_interrupted_run_goes_on_and_newest_wins(tmp_path):
    raw, out = tmp_path / "raw", tmp_path / "out"; (raw / "index").mkdir(parents=True); out.mkdir()

    def store(day, sha, category):
        (raw / "objects" / sha[:2]).mkdir(parents=True, exist_ok=True); (raw / "objects" / sha[:2] / (sha + ".gz")).write_bytes(gzip.compress(json.dumps({"jobs": [{"id_icims": "3183163", "title": "Brand Designer, Amazon Leo", "job_category": category}]}).encode()))
        with open(raw / "index" / (day + ".jsonl"), "a") as g: g.write(json.dumps({"url": "https://www.amazon.jobs/en/search.json", "status": 200, "ct": "application/json", "bytes": 999, "sha256": sha}) + "\n")
    get = lambda: dict((p, v) for p, v, _ in L.collect(str(raw), str(tmp_path), str(out), URLS, 1, lambda *a, **k: None)[0][URLS[0][0]])
    store("2026-12-22", "aa1", "Design"); assert get()["function"] == "Design"
    store("2026-12-20", "bb1", "Old"); assert get()["function"] == "Design"
    store("2026-12-23", "cc1", "Marketing"); assert get()["function"] == "Marketing"


def test_eures_with_lists_as_values(tmp_path):
    (tmp_path / "eures-lane").mkdir(); u = "https://europa.eu/eures/portal/jv-se/jv-details/ABC123?lang=en"
    with gzip.open(tmp_path / "eures-lane" / "a.json.gz", "wt") as g: json.dump({"jobs": [{"url": u, "meta": {"schedule": ["fulltime", "parttime"], "contract": ["directhire"], "categories": ["welder"]}}]}, g)
    f = {p: v for p, v, _ in L.eures(str(tmp_path), [u])[u]}; assert f["contract"] == "direct hire" and "fulltime" in f["hours"] and f["function"] == "welder"


def test_own_fields_sections_salary_and_hours():
    f, new = L.fields({"title": "Engineer", "departments": [{"id": 4, "name": "Avionics"}], "metadata": [{"id": 1, "name": "Employment Type", "value": "Permanent"}, {"id": 2, "name": "Cost pool", "value": "X9"}], "lists": [{"text": "What you will do", "content": "<li>Build things</li><li>Test things</li>"}, {"text": "Your profile", "content": "<li>Degree</li>"}],
                       "salaryRange": {"min": 60000, "max": 80000, "currency": "EUR", "interval": "per-year-salary"}, "min_hours_per_week": 32, "max_hours_per_week": 40, "on_site": True, "minimumYearsExperience": 3, "numberOfVacancies": 2})
    f = {k: v[0] for k, v in f.items()}
    assert f["department"] == "Avionics" and f["contract"] == "Permanent" and f["_tasks"].startswith("Build things") and "Test things" in f["_tasks"] and f["_requirements"] == "Degree"
    assert f["pay"].startswith("60000-80000 EUR") and f["weekly"] == "32-40" and f["workplace"] == "on site" and f["years"] == "3" and f["openings"] == "2" and new["metadata:Cost pool"] == 1
