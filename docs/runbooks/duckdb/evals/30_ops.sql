-- 30_ops.sql: Per-org & per-repo Forgejo Actions success/wait/cancel metrics.

-- Forgejo Actions job reliability, wait time & run time per Org for a snapshot date (YYYY-MM-DD)
CREATE OR REPLACE MACRO org_action_runs(
  snap_dt_str,
  lake_prefix := 's3://foundry-lake/forgejo'
) AS TABLE (
  WITH runs AS (
    SELECT
      r.owner_name AS org,
      a.status,
      CASE WHEN a.started > a.created THEN a.started - a.created ELSE 0 END AS wait_s,
      CASE WHEN a.stopped > a.started AND a.started > 0 THEN a.stopped - a.started END AS run_s
    FROM read_parquet(lake_prefix || '/dt=' || snap_dt_str || '/action_run.parquet') a
    JOIN read_parquet(lake_prefix || '/dt=' || snap_dt_str || '/repository.parquet') r
      ON r.id = a.repo_id
  )
  SELECT
    org,
    COUNT(*)                                                                                                   AS total_runs,
    ROUND(100.0 * COUNT(*) FILTER (WHERE status = 1) / NULLIF(COUNT(*) FILTER (WHERE status IN (1,2,3)), 0), 1) AS success_pct,
    COUNT(*) FILTER (WHERE status = 1)                                                                         AS succeeded,
    COUNT(*) FILTER (WHERE status = 2)                                                                         AS failed,
    COUNT(*) FILTER (WHERE status = 3)                                                                         AS cancelled,
    COUNT(*) FILTER (WHERE status IN (5,7))                                                                    AS waiting_or_blocked,
    ROUND(AVG(wait_s), 1)                                                                                      AS avg_wait_s,
    ROUND(QUANTILE_CONT(wait_s, 0.95), 1)                                                                      AS p95_wait_s,
    ROUND(AVG(run_s), 1)                                                                                       AS avg_run_s,
    ROUND(QUANTILE_CONT(run_s, 0.95), 1)                                                                       AS p95_run_s
  FROM runs
  GROUP BY org
  ORDER BY total_runs DESC
);

-- Forgejo Actions job reliability, wait time & run time per Org/Repo for a snapshot date (YYYY-MM-DD)
CREATE OR REPLACE MACRO repo_action_runs(
  snap_dt_str,
  lake_prefix := 's3://foundry-lake/forgejo'
) AS TABLE (
  WITH runs AS (
    SELECT
      r.owner_name                                                     AS org,
      r.owner_name || '/' || r.name                                    AS repo,
      a.status,
      CASE WHEN a.started > a.created THEN a.started - a.created ELSE 0 END AS wait_s,
      CASE WHEN a.stopped > a.started AND a.started > 0 THEN a.stopped - a.started END AS run_s
    FROM read_parquet(lake_prefix || '/dt=' || snap_dt_str || '/action_run.parquet') a
    JOIN read_parquet(lake_prefix || '/dt=' || snap_dt_str || '/repository.parquet') r
      ON r.id = a.repo_id
  )
  SELECT
    org,
    repo,
    COUNT(*)                                                                                                   AS total_runs,
    ROUND(100.0 * COUNT(*) FILTER (WHERE status = 1) / NULLIF(COUNT(*) FILTER (WHERE status IN (1,2,3)), 0), 1) AS success_pct,
    COUNT(*) FILTER (WHERE status = 1)                                                                         AS succeeded,
    COUNT(*) FILTER (WHERE status = 2)                                                                         AS failed,
    COUNT(*) FILTER (WHERE status = 3)                                                                         AS cancelled,
    COUNT(*) FILTER (WHERE status IN (5,7))                                                                    AS waiting_or_blocked,
    ROUND(AVG(wait_s), 1)                                                                                      AS avg_wait_s,
    ROUND(QUANTILE_CONT(wait_s, 0.95), 1)                                                                      AS p95_wait_s,
    ROUND(AVG(run_s), 1)                                                                                       AS avg_run_s,
    ROUND(QUANTILE_CONT(run_s, 0.95), 1)                                                                       AS p95_run_s
  FROM runs
  GROUP BY org, repo
  ORDER BY total_runs DESC, repo
);
