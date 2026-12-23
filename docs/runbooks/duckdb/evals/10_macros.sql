-- 10_macros.sql: Natural-interval rollups (30s Silver base grain) & snapshot-aware DB macros.

-- Natural-interval usage rollup from 30-second Silver Parquet buckets
-- Examples:
--   SELECT * FROM foundry_usage(INTERVAL '30 seconds', INTERVAL '15 minutes');
--   SELECT * FROM foundry_usage(INTERVAL '5 minutes',  INTERVAL '6 hours');
--   SELECT * FROM foundry_usage(INTERVAL '1 day',      INTERVAL '30 days');
--   SELECT * FROM foundry_usage(INTERVAL '1 week',     INTERVAL '12 weeks');
CREATE OR REPLACE MACRO foundry_usage(
  every_interval,
  past_window,
  metrics_glob := 's3://foundry-lake/silver/metrics_30s/dt=*/data.parquet'
) AS TABLE (
  SELECT
    time_bucket(every_interval, bucket_30s)                                        AS period,
    model,
    repo,
    SUM(requests)                                                                  AS requests,
    SUM(prompt_tokens + completion_tokens)                                         AS total_tokens,
    SUM(cached_tokens)                                                             AS cached_tokens,
    ROUND(SUM(cached_tokens) * 1.0 / NULLIF(SUM(prompt_tokens), 0), 3)             AS cache_hit_ratio,
    ROUND(SUM(cost_usd), 4)                                                        AS cost_usd,
    ROUND(AVG(human_present), 2)                                                   AS human_present_ratio,
    ROUND(QUANTILE_CONT(duration_ms_p95, 0.95), 0)                                 AS p95_ms
  FROM read_parquet(metrics_glob, hive_partitioning = true)
  WHERE bucket_30s >= NOW() - past_window
  GROUP BY 1, 2, 3
  ORDER BY 1 DESC, total_tokens DESC
);

-- Point-in-time Forgejo issues snapshot ("as of" any DATE)
-- Example:
--   SELECT * FROM forgejo_issues_as_of(DATE '2026-12-23');
CREATE OR REPLACE MACRO forgejo_issues_as_of(
  as_of_date,
  issues_glob := 's3://foundry-lake/forgejo/dt=*/issue.parquet'
) AS TABLE (
  WITH target AS (
    SELECT MAX(CAST(regexp_extract(file, 'dt=([0-9-]+)', 1) AS DATE)) AS snap_dt
    FROM glob(issues_glob)
    WHERE CAST(regexp_extract(file, 'dt=([0-9-]+)', 1) AS DATE) <= as_of_date
  )
  SELECT i.*
  FROM read_parquet(issues_glob, hive_partitioning = true) i
  JOIN target t ON i.dt = t.snap_dt
);
