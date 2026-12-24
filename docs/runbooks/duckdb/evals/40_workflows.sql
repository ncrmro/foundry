-- 40_workflows.sql: Schema-resilient DuckDB / DuckLake / DuckDB-WASM macros for
-- querying Foundry eval-dag-v1 (*.dag.json) and ATIF-v1.8 (*.atif.json) workflows
-- from local examples, Playwright e2e/evidence/, or repo-scoped RustFS S3 globs
-- (see atif_repo_glob / atif_artifact_glob / atif_runs_glob in 45_atif_lineage.sql).

-- Unnest eval-dag-v1 (*.dag.json) into stage-grain rows
CREATE OR REPLACE MACRO workflow_dags(dag_glob) AS TABLE (
  WITH raw AS (
    SELECT
      eval_id,
      issue,
      data_boundary,
      UNNEST(stages) AS st
    FROM read_json(
      dag_glob,
      format = 'auto',
      columns = {
        schema: 'VARCHAR',
        v: 'BIGINT',
        eval_id: 'VARCHAR',
        issue: 'VARCHAR',
        data_boundary: 'VARCHAR',
        stages: 'JSON[]'
      }
    )
  )
  SELECT
    eval_id,
    issue,
    data_boundary,
    st->>'$.id'          AS stage_id,
    st->>'$.run'         AS run_ref,
    st->>'$.artifact'    AS artifact,
    st->>'$.emits'       AS emits,
    st->'$.depends_on'   AS depends_on_json
  FROM raw
);

-- Unnest ATIF-v1.8 (*.atif.json) into step-grain rows with Foundry metadata
CREATE OR REPLACE MACRO workflow_steps(atif_glob) AS TABLE (
  WITH raw AS (
    SELECT
      session_id,
      agent->>'$.name'                                     AS agent_name,
      COALESCE(agent->>'$.model_name', 'deterministic')    AS model_name,
      extra->'$.foundry'->>'$.flow'                        AS flow,
      extra->'$.foundry'->>'$.actor'                       AS actor,
      extra->'$.foundry'->>'$.reviewer'                    AS reviewer,
      extra->'$.foundry'->>'$.repo'                        AS repo,
      TRY_CAST(extra->'$.foundry'->>'$.issue_number' AS BIGINT) AS issue_number,
      extra->'$.foundry'->>'$.driver'                      AS driver,
      UNNEST(steps)                                        AS step
    FROM read_json(
      atif_glob,
      format = 'auto',
      columns = {
        session_id: 'VARCHAR',
        agent: 'JSON',
        steps: 'JSON[]',
        final_metrics: 'JSON',
        extra: 'JSON'
      }
    )
  )
  SELECT
    session_id,
    agent_name,
    model_name,
    flow,
    actor,
    reviewer,
    repo,
    issue_number,
    driver,
    TRY_CAST(step->>'$.step_id' AS BIGINT)       AS step_id,
    TRY_CAST(step->>'$.timestamp' AS TIMESTAMPTZ) AS step_ts,
    step->>'$.source'                            AS source,
    step->>'$.message'                           AS message
  FROM raw
);

-- Unified workflow run ledger (1 row per ATIF session)
CREATE OR REPLACE MACRO workflow_ledger(atif_glob) AS TABLE (
  SELECT
    session_id,
    COALESCE(extra->'$.foundry'->>'$.flow', extra->>'$.benchmark', 'unknown') AS flow,
    COALESCE(extra->'$.foundry'->>'$.repo', extra->>'$.repo', 'local')        AS repo,
    COALESCE(extra->'$.foundry'->>'$.driver', 'unknown')                      AS driver,
    COALESCE(extra->'$.foundry'->>'$.actor', 'unknown')                       AS actor,
    COALESCE(agent->>'$.model_name', 'deterministic')                         AS model_name,
    TRY_CAST(steps[1]->>'$.timestamp' AS TIMESTAMPTZ)                         AS started_at,
    TRY_CAST(final_metrics->>'$.total_steps' AS BIGINT)                       AS total_steps,
    COALESCE(TRY_CAST(final_metrics->>'$.total_prompt_tokens' AS BIGINT), 0)  AS prompt_tokens,
    COALESCE(TRY_CAST(final_metrics->>'$.total_completion_tokens' AS BIGINT), 0) AS completion_tokens,
    COALESCE(TRY_CAST(final_metrics->>'$.total_cost_usd' AS DOUBLE), 0.0)     AS cost_usd
  FROM read_json(
    atif_glob,
    format = 'auto',
    columns = {
      session_id: 'VARCHAR',
      agent: 'JSON',
      steps: 'JSON[]',
      final_metrics: 'JSON',
      extra: 'JSON'
    }
  )
  ORDER BY started_at DESC NULLS LAST, session_id
);
