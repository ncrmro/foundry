-- 45_atif_lineage.sql: Repo- and artifact-scoped RustFS S3 helpers, schema-resilient
-- ATIF-v1.8 lineage extraction, and WITH RECURSIVE ancestor/descendant traversal
-- (USC-0023 Phase 1).
--
-- Scope all RustFS reads to `<owner>/<repo>` prefixes inside the single `foundry`
-- bucket instead of scanning bucket-wide `s3://foundry/atif/**/*.atif.json`:
--   - Public previews & traces:  pages/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json
--   - Ephemeral run evidence:    pages/<owner>/<repo>/runs/<run_id>/*.atif.json
--   - Private projected plans:   studio/plans/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json
--   - Private Parquet catalogs:  studio/catalog/<owner>/<repo>/index.parquet

-- ---------------------------------------------------------------------------
-- 1. Scoped RustFS path & glob helpers (never scan bucket-wide globs)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE MACRO atif_repo_glob(owner, repo, bucket := 'foundry') AS
  's3://' || trim(bucket, '/') || '/pages/' || trim(owner, '/') || '/' || trim(repo, '/') || '/**/*.atif.json';

CREATE OR REPLACE MACRO atif_artifact_glob(owner, repo, artifact_id, bucket := 'foundry') AS
  's3://' || trim(bucket, '/') || '/pages/' || trim(owner, '/') || '/' || trim(repo, '/') || '/' || trim(artifact_id, '/') || '/*.atif.json';

CREATE OR REPLACE MACRO atif_runs_glob(owner, repo, run_id := '*', bucket := 'foundry') AS
  's3://' || trim(bucket, '/') || '/pages/' || trim(owner, '/') || '/' || trim(repo, '/') || '/runs/' || trim(run_id, '/') || '/*.atif.json';

CREATE OR REPLACE MACRO atif_plan_glob(owner, repo, artifact_id := '*', bucket := 'foundry') AS
  's3://' || trim(bucket, '/') || '/studio/plans/' || trim(owner, '/') || '/' || trim(repo, '/') || '/' || trim(artifact_id, '/') || '/*.atif.json';

CREATE OR REPLACE MACRO atif_catalog_path(owner, repo, bucket := 'foundry') AS
  's3://' || trim(bucket, '/') || '/studio/catalog/' || trim(owner, '/') || '/' || trim(repo, '/') || '/index.parquet';

-- ---------------------------------------------------------------------------
-- 2. Schema-resilient ATIF-v1.8 lineage runs (projected | active | historic)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE MACRO atif_lineage_runs(atif_glob) AS TABLE (
  SELECT
    session_id,
    agent->>'$.name'                                                          AS agent_name,
    agent->>'$.model_name'                                                    AS model_name,
    extra->'$.foundry'->>'$.issue_ref'                                        AS issue_ref,
    COALESCE(
      extra->'$.foundry'->>'$.repo',
      extra->>'$.repo',
      NULLIF(regexp_extract(filename, '(?:pages|studio/plans)/([^/]+/[^/]+)/', 1), '')
    )                                                                         AS repo,
    TRY_CAST(extra->'$.foundry'->>'$.issue_number' AS BIGINT)                 AS issue_number,
    extra->'$.foundry'->>'$.node_id'                                          AS node_id,
    extra->'$.foundry'->>'$.parent_session_id'                                AS parent_session_id,
    extra->'$.foundry'->>'$.join_confidence'                                  AS join_confidence,
    COALESCE(
      extra->'$.foundry'->>'$.status',
      CASE WHEN len(COALESCE(steps, CAST([] AS JSON[]))) = 0 THEN 'projected' ELSE 'historic' END
    )                                                                         AS status,
    TRY_CAST(extra->'$.foundry'->>'$.pr_number' AS BIGINT)                    AS pr_number,
    extra->'$.foundry'->>'$.branch'                                           AS branch,
    extra->'$.foundry'->>'$.commit_sha'                                       AS commit_sha,
    extra->'$.foundry'->>'$.release_tag'                                      AS release_tag,
    COALESCE(
      extra->'$.foundry'->>'$.artifact_id',
      extra->>'$.artifact_id',
      NULLIF(regexp_extract(filename, '/([A-Z]+-[0-9]{4,})/', 1), '')
    )                                                                         AS artifact_id,
    extra->'$.governance_policy'->>'$.policy_id'                              AS policy_id,
    extra->'$.governance_policy'->>'$.policy_commit_sha'                      AS policy_commit_sha,
    TRY_CAST(final_metrics->>'$.total_steps' AS BIGINT)                       AS total_steps,
    TRY_CAST(final_metrics->>'$.total_cost_usd' AS DOUBLE)                    AS total_cost_usd,
    COALESCE(
      CAST(extra->'$.foundry'->'$.produced_artifacts' AS JSON[]),
      CAST([] AS JSON[])
    )                                                                         AS produced_artifacts,
    COALESCE(
      CAST(extra->'$.foundry'->'$.consumed_artifacts' AS JSON[]),
      CAST([] AS JSON[])
    )                                                                         AS consumed_artifacts,
    filename                                                                  AS source_file
  FROM read_json(
    atif_glob,
    format = 'auto',
    filename = true,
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

-- Repo- and artifact-scoped convenience wrappers over atif_lineage_runs
CREATE OR REPLACE MACRO atif_lineage_by_repo(owner, repo, bucket := 'foundry') AS TABLE (
  SELECT * FROM atif_lineage_runs(atif_repo_glob(owner, repo, bucket := bucket))
);

CREATE OR REPLACE MACRO atif_lineage_by_artifact(owner, repo, artifact_id, bucket := 'foundry') AS TABLE (
  SELECT * FROM atif_lineage_runs(atif_artifact_glob(owner, repo, artifact_id, bucket := bucket))
);

CREATE OR REPLACE MACRO atif_plans_by_repo(owner, repo, artifact_id := '*', bucket := 'foundry') AS TABLE (
  SELECT * FROM atif_lineage_runs(atif_plan_glob(owner, repo, artifact_id := artifact_id, bucket := bucket))
);

-- ---------------------------------------------------------------------------
-- 3. Causal edges (SHA-256 artifact pins + parent_session_id links)
-- ---------------------------------------------------------------------------

-- Derive cross-repo causal lineage edges directly from content-addressed SHA-256 artifact pins.
CREATE OR REPLACE MACRO atif_artifact_edges(atif_glob) AS TABLE (
  WITH runs AS (
    SELECT * FROM atif_lineage_runs(atif_glob)
  ),
  produced AS (
    SELECT
      r.session_id               AS from_session_id,
      r.issue_ref                AS from_issue_ref,
      r.node_id                  AS from_node_id,
      p.art->>'$.sha256'         AS artifact_sha256,
      p.art->>'$.release_tag'    AS release_tag,
      p.art->>'$.uri'            AS artifact_uri
    FROM runs r, UNNEST(r.produced_artifacts) AS p(art)
    WHERE p.art->>'$.sha256' IS NOT NULL
  ),
  consumed AS (
    SELECT
      r.session_id               AS to_session_id,
      r.issue_ref                AS to_issue_ref,
      r.node_id                  AS to_node_id,
      c.art->>'$.sha256'         AS artifact_sha256
    FROM runs r, UNNEST(r.consumed_artifacts) AS c(art)
    WHERE c.art->>'$.sha256' IS NOT NULL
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
  WHERE p.from_session_id <> c.to_session_id
    AND COALESCE(p.from_node_id, p.from_session_id) <> COALESCE(c.to_node_id, c.to_session_id)
  ORDER BY p.from_issue_ref, p.from_node_id, c.to_node_id
);

-- Unified directed lineage edge table combining parent_session_id and SHA-256 artifact edges.
CREATE OR REPLACE MACRO atif_lineage_edges(atif_glob) AS TABLE (
  WITH runs AS (
    SELECT * FROM atif_lineage_runs(atif_glob)
  ),
  parent_edges AS (
    SELECT
      parent.session_id          AS from_session_id,
      child.session_id           AS to_session_id,
      parent.issue_ref           AS from_issue_ref,
      child.issue_ref            AS to_issue_ref,
      parent.node_id             AS from_node_id,
      child.node_id              AS to_node_id,
      'parent_session'           AS edge_type,
      CAST(NULL AS VARCHAR)      AS artifact_sha256,
      parent.release_tag         AS release_tag,
      CAST(NULL AS VARCHAR)      AS artifact_uri
    FROM runs child
    JOIN runs parent
      ON child.parent_session_id = parent.session_id
    WHERE parent.session_id <> child.session_id
  ),
  produced AS (
    SELECT
      r.session_id               AS from_session_id,
      r.issue_ref                AS from_issue_ref,
      r.node_id                  AS from_node_id,
      p.art->>'$.sha256'         AS artifact_sha256,
      COALESCE(p.art->>'$.release_tag', r.release_tag) AS release_tag,
      p.art->>'$.uri'            AS artifact_uri
    FROM runs r, UNNEST(r.produced_artifacts) AS p(art)
    WHERE p.art->>'$.sha256' IS NOT NULL
  ),
  consumed AS (
    SELECT
      r.session_id               AS to_session_id,
      r.issue_ref                AS to_issue_ref,
      r.node_id                  AS to_node_id,
      c.art->>'$.sha256'         AS artifact_sha256
    FROM runs r, UNNEST(r.consumed_artifacts) AS c(art)
    WHERE c.art->>'$.sha256' IS NOT NULL
  ),
  artifact_edges AS (
    SELECT
      p.from_session_id,
      c.to_session_id,
      p.from_issue_ref,
      c.to_issue_ref,
      p.from_node_id,
      c.to_node_id,
      'artifact_sha256'          AS edge_type,
      p.artifact_sha256,
      p.release_tag,
      p.artifact_uri
    FROM produced p
    JOIN consumed c USING (artifact_sha256)
    WHERE p.from_session_id <> c.to_session_id
  )
  SELECT DISTINCT *
  FROM (
    SELECT * FROM parent_edges
    UNION ALL
    SELECT * FROM artifact_edges
  )
  ORDER BY from_session_id, to_session_id, edge_type
);

-- ---------------------------------------------------------------------------
-- 4. WITH RECURSIVE lineage traversal (ancestors, descendants, full cone)
-- ---------------------------------------------------------------------------

-- Walk upstream ancestors of target_session_id across parent_session_id and SHA-256 edges.
CREATE OR REPLACE MACRO atif_lineage_ancestors(atif_glob, target_session_id) AS TABLE (
  WITH RECURSIVE
  runs AS (
    SELECT * FROM atif_lineage_runs(atif_glob)
  ),
  edges AS (
    SELECT * FROM atif_lineage_edges(atif_glob)
  ),
  walk AS (
    SELECT
      1                                                 AS depth,
      e.from_session_id                                 AS session_id,
      e.edge_type,
      e.artifact_sha256,
      e.to_session_id                                   AS via_session_id,
      [target_session_id, e.from_session_id]            AS visited
    FROM edges e
    WHERE e.to_session_id = target_session_id

    UNION ALL

    SELECT
      w.depth + 1                                       AS depth,
      e.from_session_id                                 AS session_id,
      e.edge_type,
      e.artifact_sha256,
      e.to_session_id                                   AS via_session_id,
      list_append(w.visited, e.from_session_id)         AS visited
    FROM walk w
    JOIN edges e
      ON e.to_session_id = w.session_id
    WHERE NOT list_contains(w.visited, e.from_session_id)
      AND w.depth < 32
  ),
  dedup AS (
    SELECT
      session_id,
      MIN(depth)                                        AS depth,
      ARG_MIN(edge_type, depth)                         AS edge_type,
      ARG_MIN(artifact_sha256, depth)                   AS artifact_sha256,
      ARG_MIN(via_session_id, depth)                    AS via_session_id
    FROM walk
    GROUP BY session_id
  )
  SELECT
    d.depth,
    r.session_id,
    r.issue_ref,
    r.repo,
    r.artifact_id,
    r.node_id,
    r.status,
    r.pr_number,
    r.branch,
    r.commit_sha,
    r.release_tag,
    d.edge_type,
    d.artifact_sha256,
    d.via_session_id
  FROM dedup d
  JOIN runs r USING (session_id)
  ORDER BY d.depth, r.session_id
);

-- Walk downstream descendants of root_session_id across parent_session_id and SHA-256 edges.
CREATE OR REPLACE MACRO atif_lineage_descendants(atif_glob, root_session_id) AS TABLE (
  WITH RECURSIVE
  runs AS (
    SELECT * FROM atif_lineage_runs(atif_glob)
  ),
  edges AS (
    SELECT * FROM atif_lineage_edges(atif_glob)
  ),
  walk AS (
    SELECT
      1                                                 AS depth,
      e.to_session_id                                   AS session_id,
      e.edge_type,
      e.artifact_sha256,
      e.from_session_id                                 AS via_session_id,
      [root_session_id, e.to_session_id]                AS visited
    FROM edges e
    WHERE e.from_session_id = root_session_id

    UNION ALL

    SELECT
      w.depth + 1                                       AS depth,
      e.to_session_id                                   AS session_id,
      e.edge_type,
      e.artifact_sha256,
      e.from_session_id                                 AS via_session_id,
      list_append(w.visited, e.to_session_id)           AS visited
    FROM walk w
    JOIN edges e
      ON e.from_session_id = w.session_id
    WHERE NOT list_contains(w.visited, e.to_session_id)
      AND w.depth < 32
  ),
  dedup AS (
    SELECT
      session_id,
      MIN(depth)                                        AS depth,
      ARG_MIN(edge_type, depth)                         AS edge_type,
      ARG_MIN(artifact_sha256, depth)                   AS artifact_sha256,
      ARG_MIN(via_session_id, depth)                    AS via_session_id
    FROM walk
    GROUP BY session_id
  )
  SELECT
    d.depth,
    r.session_id,
    r.issue_ref,
    r.repo,
    r.artifact_id,
    r.node_id,
    r.status,
    r.pr_number,
    r.branch,
    r.commit_sha,
    r.release_tag,
    d.edge_type,
    d.artifact_sha256,
    d.via_session_id
  FROM dedup d
  JOIN runs r USING (session_id)
  ORDER BY d.depth, r.session_id
);

-- Full causal cone (ancestors + self + descendants) around anchor_session_id.
CREATE OR REPLACE MACRO atif_lineage_graph(atif_glob, anchor_session_id) AS TABLE (
  WITH combined AS (
    SELECT
      'ancestor'        AS direction,
      depth,
      session_id,
      issue_ref,
      repo,
      artifact_id,
      node_id,
      status,
      pr_number,
      branch,
      commit_sha,
      release_tag,
      edge_type,
      artifact_sha256,
      via_session_id
    FROM atif_lineage_ancestors(atif_glob, anchor_session_id)

    UNION ALL

    SELECT
      'self'                  AS direction,
      0                       AS depth,
      session_id,
      issue_ref,
      repo,
      artifact_id,
      node_id,
      status,
      pr_number,
      branch,
      commit_sha,
      release_tag,
      CAST(NULL AS VARCHAR)   AS edge_type,
      CAST(NULL AS VARCHAR)   AS artifact_sha256,
      CAST(NULL AS VARCHAR)   AS via_session_id
    FROM atif_lineage_runs(atif_glob)
    WHERE session_id = anchor_session_id

    UNION ALL

    SELECT
      'descendant'      AS direction,
      depth,
      session_id,
      issue_ref,
      repo,
      artifact_id,
      node_id,
      status,
      pr_number,
      branch,
      commit_sha,
      release_tag,
      edge_type,
      artifact_sha256,
      via_session_id
    FROM atif_lineage_descendants(atif_glob, anchor_session_id)
  )
  SELECT *
  FROM combined
  ORDER BY
    CASE direction WHEN 'ancestor' THEN -depth WHEN 'self' THEN 0 ELSE depth END,
    session_id
);

-- ---------------------------------------------------------------------------
-- 5. Cross-issue comparison (backwards-compatible with USC-0019)
-- ---------------------------------------------------------------------------

-- Filter and compare ATIF runs across one or all issue IDs (pass '%' for all issues).
CREATE OR REPLACE MACRO atif_compare_by_issue(atif_glob, issue_pattern) AS TABLE (
  SELECT
    issue_ref,
    node_id,
    COUNT(*)                                                                AS session_count,
    COUNT(DISTINCT model_name)                                              AS model_count,
    SUM(COALESCE(total_steps, 0))                                           AS total_steps,
    ROUND(SUM(COALESCE(total_cost_usd, 0.0)), 4)                            AS total_cost_usd,
    COUNT(*) FILTER (WHERE join_confidence = 'observed')                    AS observed_sessions,
    COUNT(*) FILTER (WHERE join_confidence = 'inferred')                    AS inferred_sessions,
    COUNT(*) FILTER (WHERE status = 'projected')                            AS projected_sessions,
    COUNT(*) FILTER (WHERE status = 'active')                               AS active_sessions,
    COUNT(*) FILTER (WHERE status = 'historic')                             AS historic_sessions
  FROM atif_lineage_runs(atif_glob)
  WHERE issue_ref LIKE issue_pattern
  GROUP BY issue_ref, node_id
  ORDER BY issue_ref, node_id
);
