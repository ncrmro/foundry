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

-- Skill ablation lift at the (eval_id, wave, model) grain across RustFS ATIF-v1.8 traces
CREATE OR REPLACE MACRO ablation_lift(atif_glob) AS TABLE (
  WITH base AS (
    SELECT
      COALESCE(extra->>'$.eval_id', 'EV-0000')                                          AS eval_id,
      COALESCE(TRY_CAST(extra->>'$.model_wave' AS INT), 1)                              AS wave,
      COALESCE(agent->>'$.model_name', 'unknown')                                       AS model,
      COALESCE(extra->>'$.model_tier', 'local')                                         AS tier,
      COALESCE(extra->>'$.ablation_arm', 'baseline')                                    AS arm,
      COALESCE(
        TRY_CAST(extra->>'$.recall_score' AS DOUBLE),
        CASE WHEN TRY_CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END
      )                                                                                 AS score,
      steps[2]->>'$.message'                                                            AS transcript,
      CASE
        WHEN TRY_CAST(extra->>'$.usage_reported' AS BOOLEAN) IS FALSE THEN NULL
        ELSE TRY_CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE)
             + TRY_CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE)
      END                                                                               AS tokens,
      CASE
        WHEN TRY_CAST(extra->>'$.usage_reported' AS BOOLEAN) IS FALSE THEN NULL
        ELSE TRY_CAST(final_metrics->>'$.total_cost_usd' AS DOUBLE)
      END                                                                               AS cost_usd,
      TRY_CAST(extra->>'$.duration_ms' AS DOUBLE)                                       AS duration_ms,
      COALESCE(extra->'$.tools_called', CAST('[]' AS JSON))                             AS tools_called
    FROM read_json(
      atif_glob,
      format = 'auto',
      columns = {agent: 'JSON', steps: 'JSON[]', final_metrics: 'JSON', extra: 'JSON'}
    )
  )
  SELECT
    eval_id,
    wave,
    model,
    ANY_VALUE(tier)                                                                     AS tier,
    ROUND(AVG(CASE WHEN arm = 'baseline' THEN score END), 3)                            AS baseline_score,
    ROUND(AVG(CASE WHEN arm = 'skill' THEN score END), 3)                               AS skill_score,
    ROUND((AVG(CASE WHEN arm = 'skill' THEN score END) - AVG(CASE WHEN arm = 'baseline' THEN score END)) * 100.0, 1) AS ablation_lift_pp,
    ROUND(AVG(CASE WHEN arm = 'baseline' THEN tokens END), 0)                           AS baseline_tokens,
    ROUND(AVG(CASE WHEN arm = 'skill' THEN tokens END), 0)                              AS skill_tokens,
    ROUND(AVG(CASE WHEN arm = 'skill' THEN tokens END) - AVG(CASE WHEN arm = 'baseline' THEN tokens END), 0) AS token_delta,
    ROUND(AVG(CASE WHEN arm = 'baseline' THEN cost_usd END), 6)                         AS baseline_cost_usd,
    ROUND(AVG(CASE WHEN arm = 'skill' THEN cost_usd END), 6)                            AS skill_cost_usd,
    ROUND(AVG(CASE WHEN arm = 'baseline' THEN duration_ms END), 0)                      AS baseline_duration_ms,
    ROUND(AVG(CASE WHEN arm = 'skill' THEN duration_ms END), 0)                         AS skill_duration_ms,
    LEAST(
      COUNT(CASE WHEN arm = 'baseline' THEN 1 END),
      COUNT(CASE WHEN arm = 'skill' THEN 1 END)
    )::INT                                                                              AS trials,
    ANY_VALUE(CASE WHEN arm = 'baseline' THEN tools_called END)                         AS baseline_tools,
    ANY_VALUE(CASE WHEN arm = 'skill' THEN tools_called END)                            AS skill_tools,
    ANY_VALUE(CASE WHEN arm = 'baseline' THEN transcript END)                           AS baseline_transcript,
    ANY_VALUE(CASE WHEN arm = 'skill' THEN transcript END)                              AS skill_transcript
  FROM base
  GROUP BY 1, 2, 3
  ORDER BY 2, 4, 3
);

-- Multi-iteration RSI trajectory computed directly from RustFS ATIF-v1.8 traces (LAG over model_wave)
CREATE OR REPLACE MACRO iteration_trajectory(atif_glob) AS TABLE (
  WITH ordered AS (
    SELECT
      COALESCE(extra->>'$.eval_id', 'EV-0000')                                          AS eval_id,
      COALESCE(TRY_CAST(extra->>'$.model_wave' AS INT), 1)                              AS wave,
      COALESCE(extra->>'$.artifact_id', agent->>'$.model_name', 'unknown')              AS model,
      COALESCE(extra->>'$.model_tier', 'local')                                         AS tier,
      COALESCE(extra->>'$.verdict', 'UNKNOWN')                                          AS verdict,
      COALESCE(TRY_CAST(extra->>'$.score' AS DOUBLE), TRY_CAST(extra->>'$.recall_score' AS DOUBLE), 0.0) AS score,
      steps[2]->>'$.message'                                                            AS transcript,
      TRY_CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE)
        + TRY_CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE)               AS tokens,
      COALESCE(TRY_CAST(final_metrics->>'$.total_cost_usd' AS DOUBLE), 0.0)             AS cost_usd,
      TRY_CAST(extra->>'$.duration_ms' AS DOUBLE)                                       AS duration_ms,
      COALESCE(extra->'$.tools_called', CAST('[]' AS JSON))                             AS tools_called
    FROM read_json(
      atif_glob,
      format = 'auto',
      columns = {agent: 'JSON', steps: 'JSON[]', final_metrics: 'JSON', extra: 'JSON'}
    )
  )
  SELECT
    eval_id,
    wave,
    model,
    tier,
    verdict,
    ROUND(COALESCE(LAG(score) OVER (PARTITION BY eval_id, model ORDER BY wave), score), 3) AS baseline_score,
    ROUND(score, 3)                                                                     AS skill_score,
    ROUND((score - COALESCE(LAG(score) OVER (PARTITION BY eval_id, model ORDER BY wave), score)) * 100.0, 1) AS ablation_lift_pp,
    ROUND(COALESCE(LAG(tokens) OVER (PARTITION BY eval_id, model ORDER BY wave), tokens), 0) AS baseline_tokens,
    ROUND(tokens, 0)                                                                    AS skill_tokens,
    ROUND(tokens - COALESCE(LAG(tokens) OVER (PARTITION BY eval_id, model ORDER BY wave), tokens), 0) AS token_delta,
    ROUND(COALESCE(LAG(cost_usd) OVER (PARTITION BY eval_id, model ORDER BY wave), cost_usd), 6) AS baseline_cost_usd,
    ROUND(cost_usd, 6)                                                                  AS skill_cost_usd,
    ROUND(COALESCE(LAG(duration_ms) OVER (PARTITION BY eval_id, model ORDER BY wave), duration_ms), 0) AS baseline_duration_ms,
    ROUND(duration_ms, 0)                                                               AS skill_duration_ms,
    1::INT                                                                              AS trials,
    COALESCE(LAG(tools_called) OVER (PARTITION BY eval_id, model ORDER BY wave), tools_called) AS baseline_tools,
    tools_called                                                                        AS skill_tools,
    COALESCE(LAG(transcript) OVER (PARTITION BY eval_id, model ORDER BY wave), transcript) AS baseline_transcript,
    transcript                                                                          AS skill_transcript
  FROM ordered
  ORDER BY eval_id, model, wave
);
