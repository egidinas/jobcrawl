-- CanonicalJob v1 — DuckDB/Parquet DDL (42-field Stapply-aligned contract + P15 enrichment struct).
-- Column names/types mirror crawler/canonical.mjs normalizeJob() output (`job.canonical`) 1:1 so a
-- jobcrawl export and https://storage.stapply.ai/jobs/v1/all.parquet can be combined with
-- UNION ALL / ANTI JOIN without column mapping. `raw` is the capped residual-meta JSON (VARCHAR).

CREATE TABLE canonical_job (
  global_id VARCHAR,
  uuid VARCHAR,
  url VARCHAR,
  title VARCHAR,
  company VARCHAR,
  ats_type VARCHAR,
  ats_id VARCHAR,
  location VARCHAR,
  nuts_code VARCHAR,
  country_iso VARCHAR,
  region VARCHAR,
  lat DOUBLE,
  lon DOUBLE,
  is_remote BOOLEAN,
  workplace_type VARCHAR,
  locations STRUCT(label VARCHAR, city VARCHAR, region VARCHAR, country_iso VARCHAR, is_primary BOOLEAN)[],
  salary_currency VARCHAR,
  salary_period VARCHAR,
  salary_summary VARCHAR,
  salary_min DOUBLE,
  salary_max DOUBLE,
  compensation_components STRUCT(kind VARCHAR, source_label VARCHAR, unit VARCHAR, currency VARCHAR, period VARCHAR, minimum DOUBLE, maximum DOUBLE, tier VARCHAR, summary VARCHAR)[],
  experience INTEGER,
  employment_type VARCHAR,
  commitment VARCHAR,
  workload_percentages STRUCT(values DOUBLE[], minimum DOUBLE, maximum DOUBLE),
  department VARCHAR,
  team VARCHAR,
  job_category VARCHAR,
  engagement_type VARCHAR,
  requisition_id VARCHAR,
  apply_url VARCHAR,
  company_website VARCHAR,
  education_requirements STRUCT(label VARCHAR, requirement VARCHAR)[],
  skill_requirements STRUCT(label VARCHAR, requirement VARCHAR)[],
  description VARCHAR,
  posted_at TIMESTAMPTZ,
  source_created_at VARCHAR,
  source_updated_at VARCHAR,
  fetched_at TIMESTAMPTZ,
  is_stale BOOLEAN,
  application_deadline VARCHAR,
  language VARCHAR,
  raw VARCHAR,
  enrichment STRUCT(
    employer_scope VARCHAR,
    posting_scope VARCHAR,
    board VARCHAR,
    fn VARCHAR,
    f2 VARCHAR,
    lv VARCHAR,
    isco_08 VARCHAR,
    nace_rev21 VARCHAR,
    sen_band VARCHAR,
    clearance VARCHAR[],
    skill_grounding STRUCT(label VARCHAR, esco_uri VARCHAR, requirement VARCHAR, tier_basis VARCHAR, evidence_span VARCHAR, match_score DOUBLE)[],
    rejected_candidates STRUCT(label VARCHAR, candidate_uri VARCHAR, reason VARCHAR)[]
  )
);

-- Example: Stapply-compatible union (same column names/types/order for the core columns).
-- SELECT * FROM canonical_job
-- UNION ALL
-- SELECT * FROM read_parquet('https://storage.stapply.ai/jobs/v1/all.parquet');
--
-- Example: find Stapply postings for employers not yet in the jobcrawl canonical export.
-- SELECT s.* FROM read_parquet('https://storage.stapply.ai/jobs/v1/all.parquet') s
-- ANTI JOIN canonical_job c ON s.global_id = c.global_id;
