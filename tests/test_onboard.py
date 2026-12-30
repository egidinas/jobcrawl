import json

from jobcrawl.enrich import employer_meta, onboard as o


def test_websites_from_catalogue_declaration_and_career_address():
    names = {"OHB SE": ["https://career-ohb.csod.com/1"], "Vaeridion": ["https://jobs.example/1"], "Infineon Technologies": ["https://jobs.infineon.com/2"], "Autoflug": ["https://boards.greenhouse.io/autoflug/3"], "Göteborgs universitet": ["https://web103.reachmee.com/4"]}
    got = o.websites(names, {"https://jobs.example/1": "https://www.vaeridion.com"}, {"OHB SE": "https://www.ohb.de/en"})
    assert got == {"OHB SE": "ohb.de", "Vaeridion": "vaeridion.com", "Infineon Technologies": "infineon.com"}


def test_a_new_employer_is_read_once(tmp_path, monkeypatch):
    (tmp_path / "scan-history.tsv").write_text("https://jobs.infineon.com/2\tInfineon Technologies\tEngineer\tMunich\t2026-12-01\t2026-12-23\topen\t\n")
    (tmp_path / "companies.json").write_text(json.dumps({"tracked_companies": []}))
    seen = []

    def harvest(reg, out):
        rows = [json.loads(x) for x in open(reg)]
        seen.append(rows)
        json.dump({"by_key": {}, "fetched": {employer_meta.norm_name(r["name"]): "2026-12-23" for r in rows}}, open(out, "w"))
    monkeypatch.setattr(employer_meta, "harvest", harvest)
    args = ["--data", str(tmp_path), "--companies", str(tmp_path / "companies.json")]
    o.main(args)
    o.main(args)
    assert seen == [[{"name": "Infineon Technologies", "domain": "infineon.com", "hiring": True}]]


def test_help_does_nothing(capsys):
    assert o.main([]) == 0 and "--data" in capsys.readouterr().out
