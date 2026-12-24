-- Reusable DuckDB / DuckLake macros for cross-repo ATIF-v1.8 lineage & issue-ID comparison.
-- Works on local globs (`evals/atif-backfill/**/*.atif.json`) or uncompressed RustFS S3
-- (`s3://foundry/atif/**/*.atif.json`) via DuckDB httpfs.

CREATE OR REPLACE MACRO atif_lineage_runs(atif_glob) AS TABLE
SELECT
  session_id,
  agent.name AS agent_name,
  agent.model_name AS model_name,
  extra.foundry.issue_ref AS issue_ref,
  extra.foundry.repo AS repo,
  extra.foundry.issue_number AS issue_number,
  extra.foundry.node_id AS node_id,
  extra.foundry.parent_session_id AS parent_session_id,
  extra.foundry.join_confidence AS join_confidence,
  extra.governance_policy.policy_id AS policy_id,
  extra.governance_policy.policy_commit_sha AS policy_commit_sha,
  final_metrics.total_steps AS total_steps,
  final_metrics.total_cost_usd AS total_cost_usd,
  extra.foundry.produced_artifacts AS produced_artifacts,
  extra.foundry.consumed_artifacts AS consumed_artifacts
FROM read_json_auto(atif_glob, union_by_name = true)
WHERE schema_version = 'ATIF-v1.8';

-- Derive cross-repo causal lineage edges directly from content-addressed SHA-256 artifact pins.
CREATE OR REPLACE MACRO atif_artifact_edges(atif_glob) AS TABLE
WITH runs AS (
  SELECT * FROM atif_lineage_runs(atif_glob)
),
produced AS (
  SELECT
    r.session_id AS from_session_id,
    r.issue_ref AS from_issue_ref,
    r.node_id AS from_node_id,
    p.art.sha256 AS artifact_sha256,
    p.art.release_tag AS release_tag,
    p.art.uri AS artifact_uri
  FROM runs r, UNNEST(r.produced_artifacts) AS p(art)
),
consumed AS (
  SELECT
    r.session_id AS to_session_id,
    r.issue_ref AS to_issue_ref,
    r.node_id AS to_node_id,
    c.art.sha256 AS artifact_sha256
  FROM runs r, UNNEST(r.consumed_artifacts) AS c(art)
)
SELECT DISTINCT
  p.from_issue_ref,
  p.from_node_id,
  c.to_issue_ref,
  c.to_node_id,
  p.release_tag,
  p.artifact_sha256,
  p.artifact_uri
FROM produced p
JOIN consumed c USING (artifact_sha256)
WHERE p.from_node_id <> c.to_node_id
ORDER BY p.from_issue_ref, p.from_node_id, c.to_node_id;

-- Filter and compare ATIF runs across one or all issue IDs (pass '%' for all issues).
CREATE OR REPLACE MACRO atif_compare_by_issue(atif_glob, issue_pattern) AS TABLE
SELECT
  issue_ref,
  node_id,
  COUNT(*) AS session_count,
  COUNT(DISTINCT model_name) AS model_count,
  SUM(COALESCE(total_steps, 0)) AS total_steps,
  ROUND(SUM(COALESCE(total_cost_usd, 0.0)), 4) AS total_cost_usd,
  COUNT(*) FILTER (WHERE join_confidence = 'observed') AS observed_sessions,
  COUNT(*) FILTER (WHERE join_confidence = 'inferred') AS inferred_sessions
FROM atif_lineage_runs(atif_glob)
WHERE issue_ref LIKE issue_pattern
GROUP BY issue_ref, node_id
ORDER BY issue_ref, node_id;
