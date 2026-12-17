"""CanonicalJob v1 unification runner: merge jobcrawl crawl output and Stapply CC0 slices
into one DuckDB warehouse (`canonical_jobs`), with dedupe view, P15 queue export and
madenetwork.de slim export.

Sources
  Loader A (jobcrawl): JSONL of job records as emitted by core/run-board.mjs /
    crawler/crawl.mjs — each record carries the `canonical` object attached by
    crawler/canonical.mjs normalizeJob(). Plain canonical-shaped records (top-level
    global_id) are accepted too.
  Loader B (Stapply CC0): Parquet file(s)/glob/URL in Stapply canonical shape, filtered
    to DACH (DE/AT/CH) or aerospace/deep-tech keywords, minus excluded domains
    (pass eval-holdout domains via --exclude-domains; the runner never reads
    employers.parquet itself).

Safety properties
  * Upsert-only: the warehouse never deletes rows. A board whose crawl returns 0 jobs
    without an explicit empty-board confirmation (see --jobcrawl-boards) is recorded in
    crawl_runs/manifest as skipped_no_confirmation instead of retiring its postings
    (T-A2 silent-drop protection is structural: MERGE has no delete path).
  * Idempotent re-runs: matched rows keep target.uuid; enrichment survives unless the
    core title/description changed (see pipeline/sql/unify_merge.sql).
  * No network unless a remote parquet URL is passed explicitly to Loader B.

Requires: duckdb (see pipeline/requirements.txt).
"""
import argparse
import hashlib
import json
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import duckdb

HERE = Path(__file__).resolve().parent
SQL_FILE = HERE / 'sql' / 'unify_merge.sql'

COLUMNS = [
    'global_id', 'uuid', 'url', 'title', 'company', 'ats_type', 'ats_id', 'location',
    'nuts_code', 'country_iso', 'region', 'lat', 'lon', 'is_remote', 'workplace_type',
    'locations', 'salary_currency', 'salary_period', 'salary_summary', 'salary_min',
    'salary_max', 'compensation_components', 'experience', 'employment_type', 'commitment',
    'workload_percentages', 'department', 'team', 'job_category', 'engagement_type',
    'requisition_id', 'apply_url', 'company_website', 'education_requirements',
    'skill_requirements', 'description', 'posted_at', 'source_created_at',
    'source_updated_at', 'fetched_at', 'is_stale', 'application_deadline', 'language',
    'raw', 'enrichment',
]
DACH_COUNTRIES = ('DE', 'AT', 'CH')
DACH_WORDS = ('germany', 'deutschland', 'münchen', 'munich', 'bayern', 'bavaria', 'gilching',
              'oberpfaffenhofen', 'garching', 'ottobrunn', 'taufkirchen', 'immenstaad',
              'friedrichshafen', 'manching', 'bremen', 'hamburg', 'berlin', 'austria',
              'österreich', 'switzerland', 'schweiz')
KEYWORDS = ('aerospace', 'defense', 'defence', 'satellite', 'lasercom', 'laser communications',
            'robotics', 'photonics')


# enrichment contract (jobcrawl crawler/canonical.mjs at 1491b27): 12 keys, all null at crawl time except `clearance`,
# which is string[] | null when the source states one. A crawl-time record therefore carries a NON-NULL struct whose
# P15 fields are all null, so "needs P15 enrichment" is "NULL, or every non-clearance field null", not just IS NULL.
ENRICHMENT_KEYS = ('employer_scope', 'posting_scope', 'board', 'fn', 'f2', 'lv', 'isco_08', 'nace_rev21',
                   'sen_band', 'clearance', 'skill_grounding', 'rejected_candidates')
P15_FIELDS = tuple(k for k in ENRICHMENT_KEYS if k != 'clearance')


def unenriched_sql(col='enrichment'):
    return f"({col} IS NULL OR (" + ' AND '.join(f"{col}.{k} IS NULL" for k in P15_FIELDS) + "))"


def normalize_enrichment(e):
    """Dict with exactly the 12 contract keys; legacy string clearance (pre-1491b27 records) becomes a one-item list."""
    if not isinstance(e, dict):
        return None
    out = {k: e.get(k) for k in ENRICHMENT_KEYS}
    c = out['clearance']
    if isinstance(c, str):
        out['clearance'] = [c.strip()] if c.strip() else None
    elif isinstance(c, (list, tuple)):
        out['clearance'] = [str(x).strip() for x in c if str(x).strip()] or None
    elif c is not None:
        out['clearance'] = None
    return out


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def empty_row(**over):
    row = {c: None for c in COLUMNS}
    row['enrichment'] = None
    row.update(over)
    return row


def canonical_from_jobcrawl(record, fetched_at):
    canon = record.get('canonical') if isinstance(record.get('canonical'), dict) else record
    row = empty_row()
    for c in COLUMNS:
        if c == 'raw':
            v = canon.get('raw')
            row[c] = json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v
        elif c == 'enrichment':
            row[c] = normalize_enrichment(canon.get('enrichment'))
        else:
            row[c] = canon.get(c)
    if not row['fetched_at']:
        row['fetched_at'] = canon.get('fetched_at') or fetched_at
    # Jobs emitted before wiring (no canonical) cannot be keyed: skip them loudly via caller.
    return row


def load_jobcrawl(con, path, boards_path, fetched_at):
    rows, skipped_records = [], 0
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            canon = rec.get('canonical') if isinstance(rec.get('canonical'), dict) else rec
            if not canon.get('global_id'):
                skipped_records += 1
                continue
            rows.append(canonical_from_jobcrawl(rec, fetched_at))
    boards_skipped = 0
    if boards_path:
        boards = json.loads(Path(boards_path).read_text(encoding='utf-8'))
        for b in boards if isinstance(boards, list) else []:
            if int(b.get('jobs', 0) or 0) == 0 and not b.get('empty_confirmed'):
                boards_skipped += 1
    insert_staging(con, rows)
    return {'rows_in': len(rows) + skipped_records, 'rows_staged': len(rows),
            'records_without_canonical_skipped': skipped_records,
            'boards_skipped_no_confirmation': boards_skipped}


def _explicit_select(cols):
    """Named-column projection for Loader B: every canonical column selected explicitly
    (NULL when the slice lacks it), numeric/boolean/timestamp columns cast in SQL.
    nuts_code/enrichment are always NULL here (enrichment is ours to set later)."""
    parts = []
    for c in COLUMNS:
        if c in ('nuts_code', 'enrichment') or c not in cols:
            parts.append(f"NULL AS {c}")
        elif c in ('lat', 'lon', 'salary_min', 'salary_max'):
            parts.append(f"try_cast({c} AS DOUBLE) AS {c}")
        elif c == 'experience':
            parts.append(f"try_cast({c} AS INTEGER) AS {c}")
        elif c == 'is_remote':
            parts.append(f"try_cast({c} AS BOOLEAN) AS {c}")
        elif c in ('posted_at', 'source_created_at', 'source_updated_at', 'fetched_at', 'application_deadline'):
            parts.append(f"try_cast({c} AS TIMESTAMPTZ) AS {c}")
        else:
            parts.append(c)
    return ', '.join(parts)


def _normalize_stapply_row(r):
    """Python-side normalization after the SQL casts: datetimes to ISO strings, JSON-encoded
    structured columns parsed back to objects (Stapply slices may carry them as VARCHAR JSON)."""
    from datetime import datetime as _dt
    for k, v in list(r.items()):
        if isinstance(v, _dt):
            r[k] = v.isoformat()
        elif k in ('locations', 'compensation_components', 'workload_percentages',
                   'education_requirements', 'skill_requirements', 'raw') and isinstance(v, str) and v.strip():
            try:
                r[k] = json.loads(v)
            except Exception:
                pass
    return r


def load_stapply(con, source, exclude_domains, fetched_at):
    files = [source] if isinstance(source, str) else list(source)
    rows_all = []
    cols_seen = set()
    for src in files:
        cur = con.execute("SELECT * FROM read_parquet(?, union_by_name=true) LIMIT 0", [src])
        cols = [d[0] for d in cur.description]
        cols_seen |= set(cols)
        clauses = []
        if 'country_iso' in cols:
            clauses.append("country_iso IN ('DE','AT','CH')")
        loc_expr = "lower(coalesce(location, ''))"
        alt = '|'.join(re.escape(w) for w in DACH_WORDS)
        clauses.append(f"regexp_matches({loc_expr}, '{alt}')")
        kw = '|'.join(re.escape(w) for w in KEYWORDS)
        title_expr = "lower(coalesce(title, '') || ' ' || coalesce(company, ''))"
        clauses.append(f"regexp_matches({title_expr}, '{kw}')")
        where = '((' + ') OR ('.join(clauses) + '))'
        for dom in exclude_domains:
            d = dom.strip().lower()
            if not d:
                continue
            for col in ('url', 'apply_url', 'company_website'):
                if col in cols:
                    where += f" AND NOT contains(lower(coalesce({col}, '')), '{d.replace(chr(39), chr(39)*2)}')"
        q = f"SELECT {_explicit_select(cols)} FROM read_parquet(?, union_by_name=true) WHERE {where}"
        cur = con.execute(q, [src])
        names = [d[0] for d in cur.description]
        for tup in cur.fetchall():
            rows_all.append(_normalize_stapply_row(dict(zip(names, tup))))
    rows = []
    for r in rows_all:
        row = empty_row()
        for c in COLUMNS:
            if c == 'raw' and isinstance(r.get('raw'), (dict, list)):
                row[c] = json.dumps(r['raw'], ensure_ascii=False)
            else:
                row[c] = r.get(c)
        if not row.get('global_id') and row.get('ats_type') and row.get('ats_id'):
            row['global_id'] = f"{row['ats_type']}:{row['ats_id']}"
        if not row.get('global_id'):
            continue
        if not row.get('fetched_at'):
            row['fetched_at'] = fetched_at
        rows.append(row)
    insert_staging(con, rows)
    return {'rows_in_after_filter': len(rows), 'source_columns': sorted(cols_seen)}


def insert_staging(con, rows):
    con.execute("DELETE FROM incoming_jobs")
    if not rows:
        return
    placeholders = ','.join('?' * len(COLUMNS))
    cols_sql = ','.join(COLUMNS)
    con.executemany(f"INSERT INTO incoming_jobs ({cols_sql}) VALUES ({placeholders})",
                    [[r.get(c) for c in COLUMNS] for r in rows])


def run_merge(con, merge_sql):
    con.execute(merge_sql)


def record_run(con, source, started, rows_in, note=''):
    con.execute(
        "INSERT INTO crawl_runs (run_id, source, started_at, finished_at, rows_in, rows_upserted, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [str(uuid.uuid4()), source, started, now_iso(), rows_in, rows_in, note])


def export_p15_queue(con, path):
    con.execute(f"COPY (SELECT * FROM canonical_jobs WHERE {unenriched_sql()}) TO ? (FORMAT PARQUET)", [str(path)])
    n = con.execute("SELECT count(*) FROM read_parquet(?)", [str(path)]).fetchone()[0]
    return {'path': str(path), 'rows': int(n), 'sha256': sha256_file(path)}


def export_madenetwork(con, path):
    rows = con.execute("""
        SELECT global_id, url, title, company, location, posted_at, requisition_id, ats_id,
               enrichment
        FROM v_canonical_jobs_deduped
        ORDER BY company, title, global_id
    """).fetchall()
    names = [d[0] for d in con.description]
    items = []
    for tup in rows:
        r = dict(zip(names, tup))
        enr = r.get('enrichment') or {}
        if isinstance(enr, str):
            try:
                enr = json.loads(enr)
            except Exception:
                enr = {}
        item = {
            'ec': 1,
            'id': r['global_id'],
            'url': r['url'],
            'title': r['title'],
            'company': r['company'],
            'location': r['location'],
            'posted': str(r['posted_at'])[:10] if r['posted_at'] else None,
            'req_id': r.get('requisition_id') or r.get('ats_id'),
        }
        if enr.get('board') == 'out' or enr.get('posting_scope') == 'out':
            item['so'] = 1
        if enr.get('posting_scope') == 'out':
            item['rl0'] = 1
        for k in ('fn', 'f2', 'lv'):
            if enr.get(k):
                item[k] = enr[k]
        items.append(item)
    payload = {'version': 1, 'generated_at': now_iso(), 'items': items}
    Path(path).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding='utf-8')
    return {'path': str(path), 'rows': len(items), 'sha256': sha256_file(path)}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--db', required=True, help='DuckDB warehouse file path')
    ap.add_argument('--jobcrawl-input', help='JSONL of jobcrawl job records (with .canonical)')
    ap.add_argument('--jobcrawl-boards', help='JSON list of {name/company, jobs, empty_confirmed} board results (T-A2 guard telemetry)')
    ap.add_argument('--stapply-input', action='append', help='Parquet file/glob/URL (repeatable)')
    ap.add_argument('--exclude-domains', help='File with eval-holdout domains to exclude, one per line')
    ap.add_argument('--export-p15-queue', help='Parquet path for rows still needing P15 enrichment (enrichment NULL or all P15 fields null)')
    ap.add_argument('--export-madenetwork', help='jobs.json path for the slim madenetwork export')
    ap.add_argument('--manifest-out', help='manifest.json path (default: <db>.manifest.json)')
    a = ap.parse_args(argv)

    sql_text = SQL_FILE.read_text(encoding='utf-8')
    ddl, _, merge_sql = sql_text.partition('-- === MERGE ===')
    exclude_domains = []
    if a.exclude_domains:
        exclude_domains = [l.strip() for l in Path(a.exclude_domains).read_text(encoding='utf-8').splitlines() if l.strip()]

    con = duckdb.connect(a.db)
    con.execute(ddl)
    con.execute(f"CREATE TEMP TABLE incoming_jobs ({', '.join(c + ' ' + _coltype(c) for c in COLUMNS)})")
    sources = {}

    if a.jobcrawl_input:
        t0 = now_iso()
        info = load_jobcrawl(con, a.jobcrawl_input, a.jobcrawl_boards, t0)
        run_merge(con, merge_sql)
        record_run(con, 'jobcrawl', t0, info['rows_staged'], f"boards_skipped_no_confirmation={info['boards_skipped_no_confirmation']}")
        sources['jobcrawl'] = info

    if a.stapply_input:
        t0 = now_iso()
        info = load_stapply(con, a.stapply_input, exclude_domains, t0)
        run_merge(con, merge_sql)
        record_run(con, 'stapply', t0, info['rows_in_after_filter'], '')
        sources['stapply'] = info

    exports = {}
    if a.export_p15_queue:
        exports['p15_queue'] = export_p15_queue(con, a.export_p15_queue)
    if a.export_madenetwork:
        exports['madenetwork'] = export_madenetwork(con, a.export_madenetwork)

    totals = {
        'canonical_jobs': int(con.execute("SELECT count(*) FROM canonical_jobs").fetchone()[0]),
        'deduped': int(con.execute("SELECT count(*) FROM v_canonical_jobs_deduped").fetchone()[0]),
    }
    con.close()

    manifest = {
        'generated_at': now_iso(),
        'db': str(a.db),
        'sources': sources,
        'totals': totals,
        'exports': exports,
    }
    manifest_path = a.manifest_out or (str(a.db) + '.manifest.json')
    Path(manifest_path).write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding='utf-8')
    print(json.dumps(manifest, ensure_ascii=False))
    return manifest


def _coltype(col):
    return {
        'global_id': 'VARCHAR', 'uuid': 'VARCHAR', 'url': 'VARCHAR', 'title': 'VARCHAR',
        'company': 'VARCHAR', 'ats_type': 'VARCHAR', 'ats_id': 'VARCHAR', 'location': 'VARCHAR',
        'nuts_code': 'VARCHAR', 'country_iso': 'VARCHAR', 'region': 'VARCHAR', 'lat': 'DOUBLE',
        'lon': 'DOUBLE', 'is_remote': 'BOOLEAN', 'workplace_type': 'VARCHAR',
        'locations': 'STRUCT(label VARCHAR, city VARCHAR, region VARCHAR, country_iso VARCHAR, is_primary BOOLEAN)[]',
        'salary_currency': 'VARCHAR', 'salary_period': 'VARCHAR', 'salary_summary': 'VARCHAR',
        'salary_min': 'DOUBLE', 'salary_max': 'DOUBLE',
        'compensation_components': 'STRUCT(kind VARCHAR, source_label VARCHAR, unit VARCHAR, currency VARCHAR, period VARCHAR, minimum DOUBLE, maximum DOUBLE, tier VARCHAR, summary VARCHAR)[]',
        'experience': 'INTEGER', 'employment_type': 'VARCHAR', 'commitment': 'VARCHAR',
        'workload_percentages': 'STRUCT(values DOUBLE[], minimum DOUBLE, maximum DOUBLE)',
        'department': 'VARCHAR', 'team': 'VARCHAR', 'job_category': 'VARCHAR', 'engagement_type': 'VARCHAR',
        'requisition_id': 'VARCHAR', 'apply_url': 'VARCHAR', 'company_website': 'VARCHAR',
        'education_requirements': 'STRUCT(label VARCHAR, requirement VARCHAR)[]',
        'skill_requirements': 'STRUCT(label VARCHAR, requirement VARCHAR)[]',
        'description': 'VARCHAR', 'posted_at': 'TIMESTAMPTZ', 'source_created_at': 'VARCHAR',
        'source_updated_at': 'VARCHAR', 'fetched_at': 'TIMESTAMPTZ', 'is_stale': 'BOOLEAN',
        'application_deadline': 'VARCHAR', 'language': 'VARCHAR', 'raw': 'VARCHAR',
        'enrichment': "STRUCT(employer_scope VARCHAR, posting_scope VARCHAR, board VARCHAR, fn VARCHAR, f2 VARCHAR, lv VARCHAR, isco_08 VARCHAR, nace_rev21 VARCHAR, sen_band VARCHAR, clearance VARCHAR[], skill_grounding STRUCT(label VARCHAR, esco_uri VARCHAR, requirement VARCHAR, tier_basis VARCHAR, evidence_span VARCHAR, match_score DOUBLE)[], rejected_candidates STRUCT(label VARCHAR, candidate_uri VARCHAR, reason VARCHAR)[])",
    }[col]


if __name__ == '__main__':
    sys.exit(0 if main() else 1)
