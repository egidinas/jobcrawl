"""Offline integration test for pipeline/unify_canonical_jobs.py: MERGE INTO upsert semantics,
idempotent re-runs (uuid/enrichment preservation), cross-ATS dedupe favouring direct boards,
holdout-domain exclusion, silent-drop board accounting, and P15/madenetwork/manifest exports.
Temp-dir DuckDB only; zero network calls. Run: python -m pytest tests/test_unify_canonical_jobs.py
(or: python -m unittest tests.test_unify_canonical_jobs). Requires duckdb (pipeline/requirements.txt).
"""
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import duckdb  # noqa: E402

_spec = importlib.util.spec_from_file_location('unify_canonical_jobs', ROOT / 'pipeline' / 'unify_canonical_jobs.py')
U = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(U)


def canon(**over):
    row = {c: None for c in U.COLUMNS}
    row.update({
        'global_id': 'greenhouse:acme:1', 'uuid': None, 'url': 'https://jobs.example.com/1',
        'title': 'Embedded Engineer', 'company': 'Acme', 'ats_type': 'greenhouse', 'ats_id': '1',
        'location': 'Berlin', 'country_iso': 'DE', 'region': 'Europe',
        'posted_at': '2026-12-01T00:00:00.000Z', 'fetched_at': '2026-12-11T00:00:00.000Z',
        'enrichment': None,
    })
    row.update(over)
    return row


class UnifyCanonicalJobs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.db = str(self.dir / 'warehouse.duckdb')
        # Loader A: three jobcrawl records (canonical attached as normalizeJob emits)
        jobs = [
            {'title': 'Embedded Engineer', 'url': 'https://jobs.example.com/1', 'canonical': canon()},
            {'title': 'Workday Role', 'url': 'https://acme.wd5.example.com/job/R2',
             'canonical': canon(global_id='workday:R2', ats_type='workday', ats_id='R2', company='Acme', title='Workday Role', requisition_id='REQ2')},
            {'title': 'Acme Direct Role', 'url': 'https://jobs.example.com/9',
             'canonical': canon(global_id='greenhouse:acme:9', ats_id='9', title='Acme Direct Role', requisition_id='REQ1')},
        ]
        self.jobcrawl_path = self.dir / 'jobcrawl.jsonl'
        self.jobcrawl_path.write_text('\n'.join(json.dumps(j, ensure_ascii=False) for j in jobs), encoding='utf-8')
        self.boards_path = self.dir / 'boards.json'
        self.boards_path.write_text(json.dumps([
            {'name': 'Acme', 'jobs': 3, 'empty_confirmed': True},
            {'name': 'Ghost GmbH', 'jobs': 0, 'empty_confirmed': False},
        ]), encoding='utf-8')
        self.exclude_path = self.dir / 'exclude.txt'
        self.exclude_path.write_text('holdout.example\n', encoding='utf-8')
        # Loader B: Stapply-shaped parquet slice
        self.stapply_path = str(self.dir / 'stapply.parquet')
        con = duckdb.connect()
        con.execute("""CREATE TABLE s (global_id VARCHAR, ats_type VARCHAR, ats_id VARCHAR, url VARCHAR,
            title VARCHAR, company VARCHAR, location VARCHAR, country_iso VARCHAR, description VARCHAR,
            posted_at VARCHAR, requisition_id VARCHAR, fetched_at VARCHAR)""")
        con.executemany("INSERT INTO s VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
            ('bundesagentur:55', 'bundesagentur', '55', 'https://www.arbeitsagentur.de/jobs/55',
             'Acme Engineer (via Bundesagentur)', 'Acme', 'Berlin', 'DE', 'desc', '2026-12-01T00:00:00.000Z', 'REQ1', '2026-12-11T00:00:00.000Z'),
            ('greenhouse:900', 'greenhouse', '900', 'https://jobs.example.com/900',
             'Lasercom Engineer (m/w/d)', 'Photonics Berlin GmbH', 'Berlin', 'DE', 'desc', '2026-12-01T00:00:00.000Z', 'REQ9', '2026-12-11T00:00:00.000Z'),
            ('greenhouse:901', 'greenhouse', '901', 'https://holdout.example/jobs/901',
             'Rocket Engineer', 'HoldoutCo', 'Munich', 'DE', 'desc', '2026-12-01T00:00:00.000Z', 'REQX', '2026-12-11T00:00:00.000Z'),
            ('lever:902', 'lever', '902', 'https://jobs.lever.co/usretail/902',
             'Cashier', 'US Retail Inc', 'Texas', 'US', 'desc', '2026-12-01T00:00:00.000Z', 'REQY', '2026-12-11T00:00:00.000Z'),
        ])
        con.execute(f"COPY s TO '{self.stapply_path}' (FORMAT PARQUET)")
        con.close()
        self.args = ['--db', self.db, '--jobcrawl-input', str(self.jobcrawl_path),
                     '--jobcrawl-boards', str(self.boards_path), '--stapply-input', self.stapply_path,
                     '--exclude-domains', str(self.exclude_path),
                     '--export-p15-queue', str(self.dir / 'p15.parquet'),
                     '--export-madenetwork', str(self.dir / 'jobs.json'),
                     '--manifest-out', str(self.dir / 'manifest.json')]

    def tearDown(self):
        self.tmp.cleanup()

    def _query(self, sql, params=()):
        con = duckdb.connect(self.db, read_only=True)
        try:
            return con.execute(sql, list(params)).fetchall()
        finally:
            con.close()

    def test_merge_dedupe_exports_and_idempotency(self):
        U.main(self.args)
        rows = self._query("SELECT global_id, ats_type FROM canonical_jobs ORDER BY global_id")
        self.assertEqual(len(rows), 5)  # 3 jobcrawl + bundesagentur dup + berlin lasercom; excluded/filtered absent
        self.assertNotIn('greenhouse:901', [r[0] for r in rows])
        self.assertNotIn('lever:902', [r[0] for r in rows])

        # seed first-seen uuid + enrichment on the greenhouse row, then re-run the same batch
        con = duckdb.connect(self.db)
        con.execute("UPDATE canonical_jobs SET uuid='uuid-first-seen', enrichment=? WHERE global_id='greenhouse:acme:1'",
                    [{'employer_scope': 'core', 'posting_scope': None, 'board': None, 'fn': None, 'f2': None, 'lv': None,
                      'isco_08': None, 'nace_rev21': None, 'sen_band': None, 'clearance': None,
                      'skill_grounding': None, 'rejected_candidates': None}])
        con.close()
        U.main(self.args)
        got = self._query("SELECT uuid, enrichment.employer_scope FROM canonical_jobs WHERE global_id='greenhouse:acme:1'")
        self.assertEqual(got[0][0], 'uuid-first-seen')
        self.assertEqual(got[0][1], 'core')
        self.assertEqual(self._query("SELECT count(*) FROM canonical_jobs")[0][0], 5)

        # dedupe view: Acme/REQ1 collapses to the direct greenhouse row, not bundesagentur
        deduped = self._query("SELECT global_id, ats_type FROM v_canonical_jobs_deduped WHERE requisition_id='REQ1'")
        self.assertEqual(deduped, [('greenhouse:acme:9', 'greenhouse')])
        self.assertEqual(self._query("SELECT count(*) FROM v_canonical_jobs_deduped")[0][0], 4)

        # exports
        con = duckdb.connect()
        n_p15 = con.execute("SELECT count(*) FROM read_parquet(?) WHERE enrichment IS NULL", [str(self.dir / 'p15.parquet')]).fetchone()[0]
        n_all = con.execute("SELECT count(*) FROM read_parquet(?)", [str(self.dir / 'p15.parquet')]).fetchone()[0]
        self.assertEqual(n_p15, n_all)
        self.assertEqual(n_all, 4)  # enriched greenhouse:acme:1 excluded
        con.close()
        mn = json.loads((self.dir / 'jobs.json').read_text(encoding='utf-8'))
        self.assertTrue(mn['items'])
        self.assertTrue(all(it.get('ec') == 1 for it in mn['items']))
        acme = [it for it in mn['items'] if it.get('req_id') == 'REQ1']
        self.assertEqual(len(acme), 1)
        manifest = json.loads((self.dir / 'manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['totals']['canonical_jobs'], 5)
        self.assertEqual(manifest['totals']['deduped'], 4)
        self.assertEqual(manifest['sources']['jobcrawl']['boards_skipped_no_confirmation'], 1)
        self.assertEqual(manifest['sources']['stapply']['rows_in_after_filter'], 2)
        for exp in manifest['exports'].values():
            self.assertEqual(exp['sha256'], hashlib.sha256(Path(exp['path']).read_bytes()).hexdigest())
        runs = self._query("SELECT source, rows_in FROM crawl_runs ORDER BY source")
        self.assertEqual(runs, [('jobcrawl', 3), ('jobcrawl', 3), ('stapply', 2), ('stapply', 2)])

    def test_duplicate_global_id_in_batch_collapses_to_newest(self):
        dup = {'title': 'Embedded Engineer (updated)', 'url': 'https://jobs.example.com/1',
               'canonical': canon(title='Embedded Engineer (updated)', fetched_at='2026-12-11T01:00:00.000Z')}
        with open(self.jobcrawl_path, 'a', encoding='utf-8') as f:
            f.write('\n' + json.dumps(dup, ensure_ascii=False))
        U.main(self.args)
        rows = self._query("SELECT title FROM canonical_jobs WHERE global_id='greenhouse:acme:1'")
        self.assertEqual(rows, [('Embedded Engineer (updated)',)])
        self.assertEqual(self._query("SELECT count(*) FROM canonical_jobs")[0][0], 5)

    def _enr(self, **over):
        e = {k: None for k in U.ENRICHMENT_KEYS}
        e.update(over)
        return e

    def test_crawl_time_enrichment_struct_is_queued_and_clearance_is_string_array(self):
        # canonical.mjs at 1491b27: non-null enrichment struct, all P15 fields null, clearance string[] | null
        recs = [
            {'title': 'Cleared Engineer', 'url': 'https://jobs.example.com/20',
             'canonical': canon(global_id='greenhouse:acme:20', ats_id='20', title='Cleared Engineer',
                                enrichment=self._enr(clearance=['SÜ2', 'Secret']))},
            {'title': 'Legacy Clearance', 'url': 'https://jobs.example.com/21',   # pre-1491b27 record: clearance was a string
             'canonical': canon(global_id='greenhouse:acme:21', ats_id='21', title='Legacy Clearance',
                                enrichment=self._enr(clearance='SÜ1'))},
        ]
        with open(self.jobcrawl_path, 'a', encoding='utf-8') as f:
            for r in recs:
                f.write('\n' + json.dumps(r, ensure_ascii=False))
        U.main(self.args)
        got = dict(self._query("SELECT global_id, enrichment.clearance FROM canonical_jobs WHERE global_id IN ('greenhouse:acme:20','greenhouse:acme:21')"))
        self.assertEqual(got['greenhouse:acme:20'], ['SÜ2', 'Secret'])
        self.assertEqual(got['greenhouse:acme:21'], ['SÜ1'])
        con = duckdb.connect()
        queued = {r[0] for r in con.execute("SELECT global_id FROM read_parquet(?)", [str(self.dir / 'p15.parquet')]).fetchall()}
        con.close()
        self.assertIn('greenhouse:acme:20', queued)   # all-null P15 fields with a source clearance still needs P15
        self.assertIn('greenhouse:acme:21', queued)

    def test_p15_enrichment_survives_rerun_and_resets_on_title_change(self):
        rec = {'title': 'Cleared Engineer', 'url': 'https://jobs.example.com/20',
               'canonical': canon(global_id='greenhouse:acme:20', ats_id='20', title='Cleared Engineer',
                                  enrichment=self._enr(clearance=['SÜ2']))}
        with open(self.jobcrawl_path, 'a', encoding='utf-8') as f:
            f.write('\n' + json.dumps(rec, ensure_ascii=False))
        U.main(self.args)
        con = duckdb.connect(self.db)
        con.execute("UPDATE canonical_jobs SET enrichment = ? WHERE global_id='greenhouse:acme:20'",
                    [self._enr(employer_scope='core', clearance=['SÜ2'])])
        con.close()
        U.main(self.args)
        self.assertEqual(self._query("SELECT enrichment.employer_scope FROM canonical_jobs WHERE global_id='greenhouse:acme:20'")[0][0], 'core')
        changed = dict(rec); changed['canonical'] = canon(global_id='greenhouse:acme:20', ats_id='20', title='Cleared Engineer II',
                                                           enrichment=self._enr(clearance=['SÜ2']))
        lines = self.jobcrawl_path.read_text(encoding='utf-8').splitlines()[:-1] + [json.dumps(changed, ensure_ascii=False)]
        self.jobcrawl_path.write_text('\n'.join(lines), encoding='utf-8')
        U.main(self.args)
        got = self._query("SELECT title, enrichment.employer_scope, enrichment.clearance FROM canonical_jobs WHERE global_id='greenhouse:acme:20'")
        self.assertEqual(got, [('Cleared Engineer II', None, ['SÜ2'])])


if __name__ == '__main__':
    unittest.main()
