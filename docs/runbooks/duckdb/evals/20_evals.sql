-- 20_evals.sql: Temporal human-label deltas, LLM-judge calibration, and ATIF-v1.8 promotion queries.

-- Schema-resilient ATIF-v1.8 session summary over any S3 or local glob
CREATE OR REPLACE MACRO atif_sessions(glob_path) AS TABLE (
  SELECT
    session_id,
    CAST(steps[1]->>'$.timestamp' AS TIMESTAMPTZ)                                  AS started_at,
    COALESCE(agent->>'$.model_name', 'unknown')                                    AS model,
    COALESCE(extra->>'$.benchmark', 'unknown')                                     AS benchmark,
    COALESCE(extra->>'$.repo', 'local')                                            AS repo,
    COALESCE(extra->>'$.split', 'dev')                                             AS split,
    extra->>'$.verdict'                                                            AS verdict,
    CAST(extra->>'$.score' AS DOUBLE)                                              AS score,
    CAST(extra->>'$.oracle_passed' AS BOOLEAN)                                     AS oracle_passed,
    extra->'$.canonical_assets[0]'->>'$.sha256'                                    AS primary_asset_sha256,
    COALESCE(CAST(final_metrics->>'$.total_prompt_tokens'     AS BIGINT), 0)       AS prompt_tokens,
    COALESCE(CAST(final_metrics->>'$.total_cached_tokens'     AS BIGINT), 0)       AS cached_tokens,
    COALESCE(CAST(final_metrics->>'$.total_completion_tokens' AS BIGINT), 0)       AS completion_tokens,
    COALESCE(CAST(final_metrics->>'$.total_cost_usd'          AS DOUBLE), 0)       AS cost_usd,
    CAST(extra->>'$.duration_ms' AS DOUBLE)                                        AS duration_ms
  FROM read_json(
    glob_path,
    format = 'auto',
    columns = {session_id: 'VARCHAR', agent: 'JSON', steps: 'JSON[]', final_metrics: 'JSON', extra: 'JSON'}
  )
);

-- Temporal human score deltas across commits (LAG window over human_labels.jsonl)
CREATE OR REPLACE MACRO human_label_deltas(labels_glob) AS TABLE (
  WITH human AS (
    SELECT
      CAST(judged_at AS TIMESTAMPTZ) AS judged_at,
      judge_id,
      benchmark,
      subject_sha,
      asset_sha256,
      verdict                        AS human_verdict,
      CAST(score AS DOUBLE)          AS human_score
    FROM read_json_auto(labels_glob, union_by_name = true)
  )
  SELECT
    judged_at,
    judge_id,
    benchmark,
    subject_sha,
    human_score,
    ROUND(human_score - LAG(human_score) OVER (PARTITION BY benchmark, judge_id ORDER BY judged_at), 2) AS score_delta,
    human_verdict
  FROM human
  ORDER BY benchmark, judged_at DESC
);

-- Weekly LLM-judge vs. human calibration (catches judge drift)
CREATE OR REPLACE MACRO judge_vs_human_calibration(labels_glob, atif_glob) AS TABLE (
  WITH human AS (
    SELECT
      CAST(judged_at AS TIMESTAMPTZ) AS judged_at,
      benchmark,
      asset_sha256,
      verdict                        AS human_verdict,
      CAST(score AS DOUBLE)          AS human_score
    FROM read_json_auto(labels_glob, union_by_name = true)
  )
  SELECT
    time_bucket(INTERVAL '1 week', h.judged_at)                                                  AS week,
    a.model                                                                                      AS judge_model,
    COUNT(*)                                                                                     AS paired_judgments,
    ROUND(AVG(CASE WHEN a.verdict = h.human_verdict THEN 1.0 ELSE 0.0 END), 3)                   AS verdict_agree_rate,
    ROUND(AVG(a.score - h.human_score), 2)                                                       AS mean_score_bias
  FROM human h
  JOIN atif_sessions(atif_glob) a
    ON a.benchmark = h.benchmark
   AND a.primary_asset_sha256 = h.asset_sha256
  GROUP BY 1, 2
  ORDER BY 1 DESC, 2
);
