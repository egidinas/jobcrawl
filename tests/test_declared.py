import gzip
import hashlib
import json

import pytest

from jobcrawl.enrich import declared as d


def facts(kind, raw):
    how, _, got, new = d.one(("https://x.example/1", kind, raw if isinstance(raw, str) else json.dumps(raw)))
    return how, {p: v for p, v, _ in got}, new


def test_workday_detail_keeps_what_the_employer_declares():
    _, got, new = facts("workday", {"jobPostingInfo": {"title": "Engineer", "jobDescription": "x", "timeType": "Part time", "jobReqId": "JR1", "startDate": "2026-12-22", "country": {"descriptor": "Poland"}, "remoteType": "Hybrid"}})
    assert got == {"hours": "Part time", "reference": "JR1", "posted": "2026-12-22", "country": "Poland", "workplace": "Hybrid"} and not new


def test_job_posting_on_a_page_also_with_capital_keys():
    page = '<script type="application/ld+json">%s</script>' % json.dumps({"@type": "JobPosting", "DatePosted": "2026-12-01T08:00", "EmploymentType": ["FULL_TIME"], "validThrough": "2027-01-31", "baseSalary": {"currency": "EUR", "value": {"minValue": 50000, "maxValue": 60000, "unitText": "YEAR"}}})
    _, got, _ = facts("page", page)
    assert got["posted"] == "2026-12-01" and got["contract"] == "FULL_TIME" and got["deadline"] == "2027-01-31" and got["pay"] == "50000-60000 EUR per year"


def test_labelled_lines_german_and_english():
    page = "<div><p>Abteilung: Technology Systems</p><p>Vertragsart: Unbefristet</p><span>Vollzeit / Teilzeit:</span><span>Vollzeit</span><p>ID: 4030</p><p>Work Model: On-Site</p></div>"
    _, got, _ = facts("page", page)
    assert got == {"department": "Technology Systems", "contract": "Unbefristet", "hours": "Vollzeit", "reference": "4030", "workplace": "On-Site"}


@pytest.mark.parametrize("line", ["Bereich: ACME GmbH", "Vertragsart: Alle", "We offer a schedule that fits you", "Number of openings: several"])
def test_no_value_from_menus_legal_names_and_prose(line):
    assert facts("page", f"<p>{line}</p>")[1] == {}


def test_a_delivered_field_without_a_place_raises_the_alarm():
    _, _, new = facts("workday", {"jobPostingInfo": {"timeType": "Full time", "securityLevel": "Secret"}})
    assert new == {"workday.securityLevel": 1}
    assert d.unplaced({"workday": 1000}, {"workday.securityLevel": 40}) == ["workday.securityLevel"]
    assert d.unplaced({"workday": 10000}, {"workday.securityLevel": 40}) == []
    assert d.unplaced({"page": 33000}, {"schema.org.additionalProperty": 21}) == []
    assert d.unplaced({"page": 1000}, {"schema.org.additionalProperty": 21}) == ["schema.org.additionalProperty"]


def run(tmp_path, body, status="open"):
    raw, data = tmp_path / "raw", tmp_path / "data"
    url, sha = "https://acme.wd3.myworkdayjobs.com/en-US/Careers/job/Munich/Engineer_JR1", hashlib.sha256(body).hexdigest()
    (raw / "objects" / sha[:2]).mkdir(parents=True, exist_ok=True)
    (raw / "index").mkdir(exist_ok=True)
    data.mkdir(exist_ok=True)
    (raw / "objects" / sha[:2] / f"{sha}.gz").write_bytes(gzip.compress(body))
    with open(raw / "index" / "2026-12-23.jsonl", "a") as f:
        f.write(json.dumps({"t": "2026-12-23T00:00:00Z", "url": "https://acme.wd3.myworkdayjobs.com/wday/cxs/acme/Careers/job/Munich/Engineer_JR1", "sha256": sha}) + "\n")
    (data / "scan-history.tsv").write_text("\t".join([url, "Acme", "Engineer", "Munich", "2026-12-01", "2026-12-23", status, ""]) + "\nhttps://acme.example/2\tAcme\tB\tMunich\t2026-12-01\t2026-12-23\topen\t\n")
    code = d.main(["--raw", str(raw), "--data", str(data), "--workers", "1"])
    out = data / "declared"
    rows = [json.loads(x) for x in gzip.open(out / "declared.jsonl.gz", "rt")]
    return code, {r["part"]: r["value"] for r in rows}, json.load(open(out / "coverage.json")), (out / "missing.txt").read_text()


def test_a_whole_run_reads_the_store_caches_and_lists_what_is_missing(tmp_path, capsys):
    code, got, cov, missing = run(tmp_path, json.dumps({"jobPostingInfo": {"timeType": "Full time", "jobReqId": "JR1"}}).encode())
    assert code == 0 and got == {"hours": "Full time", "reference": "JR1"} and cov["answers"] == {"workday": 1} and missing == "https://acme.example/2"
    run(tmp_path, json.dumps({"jobPostingInfo": {"timeType": "Full time", "jobReqId": "JR1"}}).encode())
    assert "0 new or changed" in capsys.readouterr().out


def test_closed_postings_only_with_all(tmp_path):
    assert run(tmp_path, b'{"jobPostingInfo": {"timeType": "Full time"}}', status="gone")[1] == {}


def test_help_does_nothing(capsys):
    assert d.main([]) == 0 and "--raw" in capsys.readouterr().out
