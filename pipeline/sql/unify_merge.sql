-- CanonicalJob v1 warehouse DDL + upsert + dedupe view.
-- Mirrors schemas/canonical_job_parquet.sql column-for-column (plus crawl_runs telemetry);
-- the runner (pipeline/unify_canonical_jobs.py) executes everything above the MERGE marker
-- at init, stages each batch into `incoming_jobs`, then executes the MERGE below.

CREATE TABLE IF NOT EXISTS canonical_jobs (
  global_id VARCHAR PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS crawl_runs (
  run_id VARCHAR,
  source VARCHAR,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  rows_in INTEGER,
  rows_upserted INTEGER,
  note VARCHAR
);

-- Cross-ATS dedupe: one row per (lower(trim(company)), requisition_id); direct ATS boards win
-- over public aggregators; rows without a requisition_id always pass through.
CREATE OR REPLACE VIEW v_canonical_jobs_deduped AS
WITH ranked AS (
  SELECT *,
    ROW_NUMBER() OVER (
      PARTITION BY lower(trim(company)), requisition_id
      ORDER BY
        (CASE WHEN ats_type IN ('bundesagentur', 'eures', 'arbeitnow', 'jobroom', 'jobs.ch', 'mycareersfuture') THEN 1 ELSE 0 END),
        fetched_at DESC NULLS LAST,
        global_id
    ) AS rn
  FROM canonical_jobs
  WHERE requisition_id IS NOT NULL
)
SELECT * FROM canonical_jobs WHERE requisition_id IS NULL
UNION ALL
SELECT * EXCLUDE (rn) FROM ranked WHERE rn = 1;

-- === MERGE ===
-- Staging table `incoming_jobs` has the exact canonical_jobs shape (created by the runner).
-- MATCHED: mutable fields update; target.uuid is preserved (first-seen id), target.posted_at
-- is preserved when the source has none, and existing enrichment survives unless the core
-- title/description changed (then P15 must re-enrich the changed posting).
MERGE INTO canonical_jobs AS target
USING (
  SELECT * FROM incoming_jobs
  QUALIFY ROW_NUMBER() OVER (PARTITION BY global_id ORDER BY fetched_at DESC NULLS LAST) = 1
) AS source
ON target.global_id = source.global_id
WHEN MATCHED THEN UPDATE SET
  title = source.title,
  location = source.location,
  locations = source.locations,
  description = source.description,
  salary_currency = source.salary_currency,
  salary_period = source.salary_period,
  salary_summary = source.salary_summary,
  salary_min = source.salary_min,
  salary_max = source.salary_max,
  compensation_components = source.compensation_components,
  application_deadline = source.application_deadline,
  fetched_at = source.fetched_at,
  raw = source.raw,
  posted_at = COALESCE(source.posted_at, target.posted_at),
  -- changed core text or nothing enriched yet: take the fresh crawl-time struct (keeps source-stated clearance);
  -- otherwise keep the P15 enrichment
  enrichment = CASE
    WHEN target.title IS DISTINCT FROM source.title THEN source.enrichment
    WHEN target.description IS DISTINCT FROM source.description AND source.description IS NOT NULL THEN source.enrichment
    WHEN target.enrichment IS NULL
      OR (target.enrichment.employer_scope IS NULL AND target.enrichment.posting_scope IS NULL AND target.enrichment.board IS NULL
          AND target.enrichment.fn IS NULL AND target.enrichment.f2 IS NULL AND target.enrichment.lv IS NULL
          AND target.enrichment.isco_08 IS NULL AND target.enrichment.nace_rev21 IS NULL AND target.enrichment.sen_band IS NULL
          AND target.enrichment.skill_grounding IS NULL AND target.enrichment.rejected_candidates IS NULL)
      THEN COALESCE(source.enrichment, target.enrichment)
    ELSE target.enrichment
  END
WHEN NOT MATCHED THEN INSERT
  (global_id, uuid, url, title, company, ats_type, ats_id, location, nuts_code, country_iso, region,
   lat, lon, is_remote, workplace_type, locations, salary_currency, salary_period, salary_summary,
   salary_min, salary_max, compensation_components, experience, employment_type, commitment,
   workload_percentages, department, team, job_category, engagement_type, requisition_id, apply_url,
   company_website, education_requirements, skill_requirements, description, posted_at,
   source_created_at, source_updated_at, fetched_at, is_stale, application_deadline, language, raw, enrichment)
  VALUES
  (source.global_id, source.uuid, source.url, source.title, source.company, source.ats_type, source.ats_id,
   source.location, source.nuts_code, source.country_iso, source.region, source.lat, source.lon,
   source.is_remote, source.workplace_type, source.locations, source.salary_currency, source.salary_period,
   source.salary_summary, source.salary_min, source.salary_max, source.compensation_components,
   source.experience, source.employment_type, source.commitment, source.workload_percentages,
   source.department, source.team, source.job_category, source.engagement_type, source.requisition_id,
   source.apply_url, source.company_website, source.education_requirements, source.skill_requirements,
   source.description, source.posted_at, source.source_created_at, source.source_updated_at,
   source.fetched_at, source.is_stale, source.application_deadline, source.language, source.raw, source.enrichment);
