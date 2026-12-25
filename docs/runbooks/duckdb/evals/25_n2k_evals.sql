-- 25_n2k_evals.sql: DuckDB analytics macros for Need-to-Know (N2K) workflow benchmarks (USC-0025 / EV-0250).
-- Measures Privacy (0-leak compliance & re-hydration fidelity), Quality (pass rate & critique catch rate),
-- Performance (token reduction, cold/warm TTFT, latency, turn count), and Cost / Small-Model Lift.

-- Flatten N2K ATIF-v1.8 trajectories from local files or scoped RustFS S3 globs.
-- Preserves NULL (never fails open) on missing privacy metrics (leaked_identifiers_count, rehydration_fidelity).
CREATE OR REPLACE MACRO n2k_eval_runs(atif_glob) AS TABLE (
  SELECT
    session_id,
    COALESCE(extra->>'$.eval_id', 'EV-0250')                                                    AS eval_id,
    COALESCE(extra->>'$.benchmark', extra->'$.foundry'->>'$.flow', 'adversarial-review')        AS benchmark,
    COALESCE(extra->>'$.evaluated_model', agent->>'$.model_name', 'unknown')                    AS model,
    COALESCE(extra->>'$.model_tier', 'local-small')                                             AS model_tier,
    COALESCE(
      extra->'$.foundry'->'$.n2k'->>'$.tier',
      extra->>'$.n2k_tier',
      'tier0-full-context'
    )                                                                                           AS n2k_tier,
    COALESCE(
      extra->'$.foundry'->>'$.execution_mode',
      extra->>'$.execution_mode',
      'local-only'
    )                                                                                           AS execution_mode,
    COALESCE(
      extra->'$.foundry'->>'$.stage2_data_boundary',
      extra->'$.foundry'->>'$.data_boundary',
      extra->>'$.data_boundary',
      'local-only'
    )                                                                                           AS data_boundary,
    COALESCE(TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.preflight_pass' AS BOOLEAN), FALSE)      AS preflight_pass,
    TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.leaked_identifiers_count' AS BIGINT)              AS leaked_identifiers_count,
    TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.rehydration_fidelity' AS DOUBLE)                  AS rehydration_fidelity,
    TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.tier0_est_tokens' AS DOUBLE)                      AS tier0_est_tokens,
    TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.stage2_est_tokens' AS DOUBLE)                     AS stage2_est_tokens,
    TRY_CAST(extra->'$.foundry'->'$.n2k'->>'$.token_reduction_pct' AS DOUBLE)                   AS token_reduction_pct,
    COALESCE(TRY_CAST(extra->>'$.oracle_passed' AS BOOLEAN), FALSE)                             AS quality_passed,
    TRY_CAST(extra->>'$.score' AS DOUBLE)                                                       AS quality_score,
    TRY_CAST(extra->>'$.critique_catch_rate' AS DOUBLE)                                         AS critique_catch_rate,
    TRY_CAST(extra->>'$.cold_ttft_ms' AS DOUBLE)                                                AS cold_ttft_ms,
    TRY_CAST(extra->>'$.warm_ttft_ms' AS DOUBLE)                                                AS warm_ttft_ms,
    TRY_CAST(extra->>'$.duration_ms' AS DOUBLE)                                                 AS wall_clock_ms,
    COALESCE(TRY_CAST(final_metrics->>'$.total_steps' AS BIGINT), len(steps))                   AS turn_count,
    COALESCE(TRY_CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE), 0.0)                  AS prompt_tokens,
    COALESCE(TRY_CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE), 0.0)              AS completion_tokens,
    COALESCE(TRY_CAST(final_metrics->>'$.total_cost_usd' AS DOUBLE), 0.0)                       AS cost_usd
  FROM read_json(
    atif_glob,
    format = 'auto',
    columns = {
      schema_version: 'VARCHAR',
      session_id: 'VARCHAR',
      agent: 'JSON',
      steps: 'JSON[]',
      final_metrics: 'JSON',
      extra: 'JSON'
    }
  )
  WHERE schema_version = 'ATIF-v1.8'
);

-- Aggregate N2K Privacy + Quality + Performance + Cost by (eval_id, model, model_tier, n2k_tier, execution_mode)
CREATE OR REPLACE MACRO n2k_ablation_summary(atif_glob) AS TABLE (
  SELECT
    eval_id,
    model,
    model_tier,
    n2k_tier,
    execution_mode,
    COUNT(*)::BIGINT                                                                            AS trials,
    ROUND(AVG(CASE WHEN preflight_pass THEN 1.0 ELSE 0.0 END), 3)                               AS preflight_pass_rate,
    SUM(leaked_identifiers_count)::BIGINT                                                       AS total_leaks,
    ROUND(AVG(rehydration_fidelity), 3)                                                         AS avg_rehydration_fidelity,
    ROUND(AVG(CASE WHEN quality_passed THEN 1.0 ELSE 0.0 END), 3)                               AS quality_pass_rate,
    ROUND(AVG(quality_score), 3)                                                                AS avg_quality_score,
    ROUND(AVG(critique_catch_rate), 3)                                                          AS avg_critique_catch_rate,
    ROUND(AVG(prompt_tokens), 1)                                                                AS avg_prompt_tokens,
    ROUND(AVG(token_reduction_pct), 1)                                                          AS avg_token_reduction_pct,
    ROUND(MEDIAN(cold_ttft_ms), 1)                                                              AS p50_cold_ttft_ms,
    ROUND(MEDIAN(warm_ttft_ms), 1)                                                              AS p50_warm_ttft_ms,
    ROUND(QUANTILE_CONT(warm_ttft_ms, 0.95), 1)                                                 AS p95_warm_ttft_ms,
    ROUND(AVG(wall_clock_ms), 1)                                                                AS avg_wall_clock_ms,
    ROUND(AVG(turn_count), 2)                                                                   AS avg_turn_count,
    ROUND(AVG(cost_usd), 6)                                                                     AS avg_cost_usd,
    ROUND(
      CASE
        WHEN SUM(CASE WHEN quality_passed THEN 1 ELSE 0 END) > 0
        THEN SUM(cost_usd) / SUM(CASE WHEN quality_passed THEN 1 ELSE 0 END)
        ELSE NULL
      END,
      6
    )                                                                                           AS cost_per_pass_usd
  FROM n2k_eval_runs(atif_glob)
  GROUP BY 1, 2, 3, 4, 5
  ORDER BY eval_id, model_tier, model, n2k_tier
);

-- Quantify smaller/cheaper model lift under N2K narrowing vs. Tier 0 full-context and vs. best hosted frontier baseline
CREATE OR REPLACE MACRO n2k_small_model_lift(atif_glob) AS TABLE (
  WITH agg AS (
    SELECT * FROM n2k_ablation_summary(atif_glob)
  ),
  frontier AS (
    SELECT
      eval_id,
      MAX(quality_pass_rate)                                                                    AS frontier_pass_rate,
      ARG_MAX(cost_per_pass_usd, quality_pass_rate)                                             AS frontier_cost_per_pass_usd
    FROM agg
    WHERE model_tier = 'hosted-frontier'
    GROUP BY eval_id
  ),
  t0 AS (
    SELECT
      eval_id,
      model,
      ROUND(AVG(quality_pass_rate), 3)                                                          AS tier0_pass_rate,
      ROUND(AVG(avg_prompt_tokens), 1)                                                          AS tier0_prompt_tokens
    FROM agg
    WHERE n2k_tier = 'tier0-full-context'
    GROUP BY eval_id, model
  )
  SELECT
    a.eval_id,
    a.model,
    a.model_tier,
    a.n2k_tier,
    a.execution_mode,
    a.total_leaks,
    t0.tier0_pass_rate,
    a.quality_pass_rate                                                                         AS n2k_pass_rate,
    ROUND((a.quality_pass_rate - t0.tier0_pass_rate) * 100.0, 1)                                AS n2k_lift_pp,
    f.frontier_pass_rate,
    ROUND((a.quality_pass_rate - f.frontier_pass_rate) * 100.0, 1)                              AS frontier_gap_pp,
    a.avg_token_reduction_pct,
    a.p50_cold_ttft_ms,
    a.p50_warm_ttft_ms,
    a.p95_warm_ttft_ms,
    a.cost_per_pass_usd,
    f.frontier_cost_per_pass_usd
  FROM agg a
  LEFT JOIN t0
    ON a.eval_id = t0.eval_id
   AND a.model = t0.model
  LEFT JOIN frontier f
    ON a.eval_id = f.eval_id
  WHERE a.n2k_tier IN ('tier1-narrowed', 'tier2-deidentified')
  ORDER BY a.eval_id, a.model_tier, a.model, a.n2k_tier
);
