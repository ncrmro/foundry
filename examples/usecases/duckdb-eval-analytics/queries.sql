-- queries.sql: Out-of-band DuckDB smoke queries over RustFS ATIF & panel-reduce JSON artifacts.
-- Load docs/runbooks/duckdb/evals/00_init.sql and 20_evals.sql first.

-- 1. Tokens used by model
SELECT
  model,
  COUNT(*) AS jobs_ran,
  SUM(prompt_tokens) AS total_prompt_tokens,
  SUM(completion_tokens) AS total_completion_tokens,
  SUM(prompt_tokens + completion_tokens) AS total_tokens
FROM atif_sessions('s3://foundry/pages/**/atif*.json')
GROUP BY 1
ORDER BY total_tokens DESC;

-- 2. Jobs ran by repo and verdict (including panel-reduce judge verdicts)
SELECT
  repo,
  COALESCE(verdict, CASE WHEN oracle_passed THEN 'APPROVE' ELSE 'FAIL' END) AS outcome,
  COUNT(*) AS jobs_ran
FROM atif_sessions('s3://foundry/pages/**/atif*.json')
GROUP BY 1, 2
ORDER BY 1, 2;

-- 3. Materialize a compact Parquet feature snapshot for downstream evals/dashboards
COPY (
  SELECT
    repo,
    benchmark,
    model,
    COUNT(*) AS jobs_ran,
    SUM(prompt_tokens + completion_tokens) AS total_tokens,
    AVG(CASE WHEN oracle_passed THEN 1.0 ELSE 0.0 END) AS pass_rate
  FROM atif_sessions('s3://foundry/pages/**/atif*.json')
  GROUP BY 1, 2, 3
) TO '/tmp/foundry-eval-feature-snapshot.parquet' (FORMAT PARQUET);
