#!/usr/bin/env node
/**
 * Smoke-tests Foundry's `docs/runbooks/duckdb/evals/*.sql` DuckDB query
 * library against example ATIF-v1.8 / eval-dag-v1 files and synthetic
 * multi-repo USC-0023 lineage fixtures (projected -> active -> historic).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SQL_DIR = "docs/runbooks/duckdb/evals";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-sql-check-"));
const sampleLabels = path.join(tmp, "human_labels.jsonl");
const sampleSquashPolicy = path.join(tmp, "squash_policy.jsonl");
const sampleCommitHistory = path.join(tmp, "commit_history.jsonl");
fs.writeFileSync(
  sampleSquashPolicy,
  [
    // Older drifted capture that must be superseded by later capture on same UTC day
    JSON.stringify({
      org: "org",
      repo: "org/app",
      enrolled: true,
      profile: "auto-merge",
      default_merge_style: "merge",
      allow_squash_merge: true,
      allow_merge_commits: true,
      allow_fast_forward_only_merge: false,
      default_delete_branch_after_merge: false,
      captured: "2026-12-29T20:00:00Z",
    }),
    JSON.stringify({
      org: "org",
      repo: "org/app",
      enrolled: true,
      profile: "auto-merge",
      default_merge_style: "squash",
      allow_squash_merge: true,
      allow_merge_commits: false,
      allow_fast_forward_only_merge: true,
      default_delete_branch_after_merge: true,
      captured: "2026-12-29T22:28:57Z",
    }),
    JSON.stringify({
      org: "org",
      repo: "org/lib",
      enrolled: true,
      profile: "strict",
      default_merge_style: "squash",
      allow_squash_merge: true,
      allow_merge_commits: false,
      allow_fast_forward_only_merge: false,
      default_delete_branch_after_merge: true,
      captured: "2026-12-29T22:28:57Z",
    }),
  ].join("\n") + "\n"
);
fs.writeFileSync(
  sampleCommitHistory,
  [
    JSON.stringify({ org: "org", repo: "org/app", sha: "aaa1111", parent_count: 1, committed_at: "2026-12-29T21:00:00Z", captured: "2026-12-29T22:28:57Z" }),
    JSON.stringify({ org: "org", repo: "org/app", sha: "bbb2222", parent_count: 2, committed_at: "2026-12-29T21:30:00Z", captured: "2026-12-29T22:28:57Z" }),
    JSON.stringify({ org: "org", repo: "org/lib", sha: "ccc3333", parent_count: 1, committed_at: "2026-12-29T21:45:00Z", captured: "2026-12-29T22:28:57Z" }),
    JSON.stringify({ org: "org", repo: "org/lib", sha: "ddd4444", parent_count: 1, committed_at: "2026-12-29T22:00:00Z", captured: "2026-12-29T22:28:57Z" }),
  ].join("\n") + "\n"
);
fs.writeFileSync(
  sampleLabels,
  [
    JSON.stringify({
      judged_at: "2026-12-22T00:00:00Z",
      judge_id: "author",
      benchmark: "B4-website-adversarial-review",
      subject_sha: "aaa1111",
      asset_sha256: "0000000000000000000000000000000000000000000000000000000000000000",
      verdict: "REVISE",
      score: 6.0,
    }),
    JSON.stringify({
      judged_at: "2026-12-23T00:00:00Z",
      judge_id: "author",
      benchmark: "B4-website-adversarial-review",
      subject_sha: "bbb2222",
      asset_sha256: "0000000000000000000000000000000000000000000000000000000000000000",
      verdict: "APPROVE",
      score: 8.5,
    }),
  ].join("\n") + "\n"
);

// Synthetic multi-repo USC-0023 lineage chain:
//   PRD-0027 (historic) --[parent_session + sha256]--> WSA-0043 (active) --[sha256]--> MKT-0031 (projected)
const lineageDir = path.join(tmp, "lineage");
const prdDir = path.join(lineageDir, "pages", "org", "product", "PRD-0027");
const wsaDir = path.join(lineageDir, "pages", "org", "workshop", "WSA-0043");
const mktDir = path.join(lineageDir, "studio", "plans", "org", "marketing", "MKT-0031");
fs.mkdirSync(prdDir, { recursive: true });
fs.mkdirSync(wsaDir, { recursive: true });
fs.mkdirSync(mktDir, { recursive: true });

const PRD_SHA = "1".repeat(64);
const WSA_SHA = "2".repeat(64);

fs.writeFileSync(
  path.join(prdDir, "session-prd-0027.atif.json"),
  JSON.stringify({
    schema_version: "ATIF-v1.8",
    session_id: "sess-prd-0027",
    agent: { name: "product-planner", version: "1.0.0", model_name: "model-a" },
    steps: [
      {
        step_id: 1,
        timestamp: "2026-12-23T10:00:00Z",
        source: "user",
        message: "Author PRD-0027 specification.",
      },
    ],
    final_metrics: { total_steps: 1, total_cost_usd: 0.01 },
    extra: {
      foundry: {
        issue_ref: "org/product#27",
        repo: "org/product",
        issue_number: 27,
        node_id: "PRD-0027",
        join_confidence: "observed",
        status: "historic",
        pr_number: 28,
        branch: "main",
        commit_sha: "aaa1111",
        release_tag: "PRD-0027-v1.0.0",
        produced_artifacts: [
          {
            sha256: PRD_SHA,
            release_tag: "PRD-0027-v1.0.0",
            uri: "s3://foundry/pages/org/product/PRD-0027/spec.json",
          },
        ],
      },
    },
  })
);

fs.writeFileSync(
  path.join(wsaDir, "session-wsa-0043.atif.json"),
  JSON.stringify({
    schema_version: "ATIF-v1.8",
    session_id: "sess-wsa-0043",
    agent: { name: "workshop-cad", version: "1.0.0", model_name: "model-a" },
    steps: [
      {
        step_id: 1,
        timestamp: "2026-12-23T11:00:00Z",
        source: "agent",
        message: "Build WSA-0043 CAD assembly.",
      },
    ],
    final_metrics: { total_steps: 1, total_cost_usd: 0.02 },
    extra: {
      foundry: {
        issue_ref: "org/workshop#43",
        repo: "org/workshop",
        issue_number: 43,
        node_id: "WSA-0043",
        parent_session_id: "sess-prd-0027",
        join_confidence: "observed",
        status: "active",
        pr_number: 44,
        branch: "feat/WSA-0043-enclosure",
        commit_sha: "bbb2222",
        release_tag: "WSA-0043-v1.0.0",
        consumed_artifacts: [{ sha256: PRD_SHA }],
        produced_artifacts: [
          {
            sha256: WSA_SHA,
            release_tag: "WSA-0043-v1.0.0",
            uri: "s3://foundry/pages/org/workshop/WSA-0043/manifest.json",
          },
        ],
      },
    },
  })
);

fs.writeFileSync(
  path.join(mktDir, "session-mkt-0031.atif.json"),
  JSON.stringify({
    schema_version: "ATIF-v1.8",
    session_id: "sess-mkt-0031",
    agent: { name: "marketing-planner", version: "1.0.0", model_name: "model-a" },
    steps: [],
    final_metrics: { total_steps: 0, total_cost_usd: 0.0 },
    extra: {
      foundry: {
        issue_ref: "org/marketing#31",
        repo: "org/marketing",
        issue_number: 31,
        node_id: "MKT-0031",
        join_confidence: "inferred",
        status: "projected",
        branch: "feat/MKT-0031-launch",
        consumed_artifacts: [{ sha256: WSA_SHA }],
      },
    },
  })
);

const lineageGlob = path.join(lineageDir, "**", "*.atif.json").replaceAll("\\", "/");

const factory = path.join(tmp, "factory.jsonl");
fs.writeFileSync(factory, [
  {kind:"pr", id:"1", number:1, actor:"builder-a", at:"2026-01-01T00:00:00Z"},
  {kind:"review", id:"2", number:1, actor:"judge-b", at:"2026-01-01T00:01:00Z"},
  {kind:"review", id:"2", number:1, actor:"judge-b", at:"2026-01-01T00:01:00Z"},
  {kind:"recovery", id:"3", state:"recovered", at:"2026-01-01T00:02:00Z"},
  {kind:"recovery", id:"4", state:"exhausted", at:"2026-01-01T00:03:00Z"},
].map(row => JSON.stringify({repo:"org/app", ...row})).join("\n"));
const receipt = path.join(tmp, "receipt.json");
fs.writeFileSync(receipt, JSON.stringify({issue:1,branch:"fix/issue-1-test",base:"a".repeat(40),type:"fix"}));
const cache = path.join(tmp, "cache.jsonl");
fs.writeFileSync(cache, [20, 80].map(n => JSON.stringify({schema_version:"ai-gateway-recorder-summary-v1",
  mode:"fixture",total_prompt_tokens:100,total_cached_tokens:n})).join("\n"));
const sql = `
.read ${SQL_DIR}/00_init.sql
.read ${SQL_DIR}/10_macros.sql
.read ${SQL_DIR}/20_evals.sql
.read ${SQL_DIR}/25_n2k_evals.sql
.read ${SQL_DIR}/30_ops.sql
.read ${SQL_DIR}/35_factory.sql
SELECT 'factory' AS check_name, * FROM factory_cutover('${factory}', TIMESTAMPTZ '2026-01-01 00:00:00+00',
  TIMESTAMPTZ '2026-01-01 00:01:00+00', TIMESTAMPTZ '2026-01-02 00:00:00+00', 'builder-a', 'judge-b') WHERE period='after';
SELECT 'factory_author' AS check_name, factory_author_share FROM factory_cutover('${factory}',
  TIMESTAMPTZ '2026-01-01 00:00:00+00', TIMESTAMPTZ '2026-01-01 00:01:00+00',
  TIMESTAMPTZ '2026-01-02 00:00:00+00', 'builder-a', 'judge-b') WHERE period='before';
SELECT 'factory_reviewer' AS check_name, * FROM factory_reviewers('${factory}',
  TIMESTAMPTZ '2026-01-01 00:00:00+00', TIMESTAMPTZ '2026-01-02 00:00:00+00');
SELECT 'factory_preflight' AS check_name, issue FROM factory_preflight('${receipt}','org/app');
SELECT 'factory_cache' AS check_name, * FROM factory_cache('${cache}');
.read ${SQL_DIR}/40_workflows.sql
.read ${SQL_DIR}/45_atif_lineage.sql
.read ${SQL_DIR}/50_website_audit.sql

SELECT 'atif_sessions' AS check_name, COUNT(*) AS rows
FROM atif_sessions('examples/atif/*.atif.json');

SELECT 'human_label_deltas' AS check_name, COUNT(*) AS rows, MAX(score_delta) AS max_delta
FROM human_label_deltas('${sampleLabels}');

SELECT 'judge_vs_human_calibration' AS check_name, COUNT(*) AS rows
FROM judge_vs_human_calibration('${sampleLabels}', 'examples/atif/*.atif.json');

SELECT 'workflow_dags' AS check_name, COUNT(*) AS rows
FROM workflow_dags('examples/atif/*.dag.json');

SELECT 'workflow_ledger' AS check_name, COUNT(*) AS rows
FROM workflow_ledger('examples/atif/*.atif.json');

SELECT 'atif_lineage_runs_examples' AS check_name, COUNT(*) AS rows
FROM atif_lineage_runs('examples/atif/*.atif.json');

SELECT
  'scoped_globs' AS check_name,
  atif_repo_glob('org', 'workshop') AS repo_glob,
  atif_artifact_glob('org', 'workshop', 'WSA-0043') AS artifact_glob,
  atif_runs_glob('org', 'workshop', 'run-99') AS runs_glob,
  atif_plan_glob('org', 'marketing', 'MKT-0031') AS plan_glob,
  atif_catalog_path('org', 'workshop') AS catalog_path;

SELECT
  'atif_lineage_runs_scoped' AS check_name,
  COUNT(*) AS rows,
  COUNT(*) FILTER (WHERE status = 'historic') AS historic,
  COUNT(*) FILTER (WHERE status = 'active') AS active,
  COUNT(*) FILTER (WHERE status = 'projected') AS projected,
  COUNT(*) FILTER (WHERE pr_number IS NOT NULL) AS with_pr,
  COUNT(*) FILTER (WHERE branch IS NOT NULL) AS with_branch,
  COUNT(*) FILTER (WHERE release_tag IS NOT NULL) AS with_release_tag
FROM atif_lineage_runs('${lineageGlob}');

SELECT 'atif_artifact_edges' AS check_name, COUNT(*) AS rows
FROM atif_artifact_edges('${lineageGlob}');

SELECT
  'atif_lineage_edges' AS check_name,
  COUNT(*) AS rows,
  COUNT(*) FILTER (WHERE edge_type = 'parent_session') AS parent_edges,
  COUNT(*) FILTER (WHERE edge_type = 'artifact_sha256') AS sha_edges
FROM atif_lineage_edges('${lineageGlob}');

SELECT
  'atif_lineage_ancestors' AS check_name,
  COUNT(*) AS rows,
  MAX(depth) AS max_depth
FROM atif_lineage_ancestors('${lineageGlob}', 'sess-mkt-0031');

SELECT
  'atif_lineage_descendants' AS check_name,
  COUNT(*) AS rows,
  MAX(depth) AS max_depth
FROM atif_lineage_descendants('${lineageGlob}', 'sess-prd-0027');

SELECT
  'atif_lineage_graph' AS check_name,
  COUNT(*) AS rows,
  COUNT(*) FILTER (WHERE direction = 'ancestor') AS ancestors,
  COUNT(*) FILTER (WHERE direction = 'self') AS self_rows,
  COUNT(*) FILTER (WHERE direction = 'descendant') AS descendants
FROM atif_lineage_graph('${lineageGlob}', 'sess-wsa-0043');

SELECT 'atif_compare_by_issue' AS check_name, COUNT(*) AS rows
FROM atif_compare_by_issue('${lineageGlob}', '%');

SELECT 'n2k_ablation_summary' AS check_name, COUNT(*) AS rows
FROM n2k_ablation_summary('examples/atif/*.atif.json');

SELECT
  'website_audit_runs' AS check_name,
  COUNT(*) AS rows,
  MAX(sitemap_urls) AS sitemap_urls,
  MAX(lh_seo) AS max_lh_seo
FROM website_audit_runs('examples/atif/*.atif.json');

SELECT
  'website_audit_pages' AS check_name,
  COUNT(*) AS rows,
  COUNT(*) FILTER (WHERE canonical_matches_self) AS canonical_ok
FROM website_audit_pages('examples/atif/*.atif.json');

SELECT
  'factory_squash_summary' AS check_name,
  repos_total,
  repos_squash_compliant,
  squash_policy_compliance_rate,
  repos_milestone_ff_ready,
  sampled_commits,
  merge_commits,
  linear_history_rate
FROM factory_squash_summary(
  '${sampleSquashPolicy}',
  '${sampleCommitHistory}',
  TIMESTAMPTZ '2026-12-29 00:00:00+00',
  TIMESTAMPTZ '2026-12-30 00:00:00+00'
);
`;

try {
  const out = execFileSync("duckdb", ["-jsonlines", ":memory:"], {
    input: sql,
    encoding: "utf-8",
  }).trim();
  const rows = out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => "check_name" in r);

  const byName = Object.fromEntries(rows.map((r) => [r.check_name, r]));
  assert.equal(byName.factory_author.factory_author_share, 1);
  assert.equal(byName.factory_reviewer.reviewer, "judge-b");
  assert.equal(byName.factory_reviewer.verdicts, 1);
  assert.equal(byName.factory.verdicts, 1);
  assert.equal(byName.factory.factory_review_share, 1);
  assert.equal(byName.factory.first_verdict_s, 60);
  assert.equal(byName.factory.recovery_rate, 0.5);
  assert.equal(byName.factory_preflight.issue, 1);
  assert.equal(byName.factory_cache.cache_ratio, 0.5);

  assert.equal(
    byName.scoped_globs.repo_glob,
    "s3://foundry/pages/org/workshop/**/*.atif.json"
  );
  assert.equal(
    byName.scoped_globs.artifact_glob,
    "s3://foundry/pages/org/workshop/WSA-0043/*.atif.json"
  );
  assert.equal(
    byName.scoped_globs.runs_glob,
    "s3://foundry/pages/org/workshop/runs/run-99/*.atif.json"
  );
  assert.equal(
    byName.scoped_globs.plan_glob,
    "s3://foundry/studio/plans/org/marketing/MKT-0031/*.atif.json"
  );
  assert.equal(
    byName.scoped_globs.catalog_path,
    "s3://foundry/studio/catalog/org/workshop/index.parquet"
  );

  assert.equal(byName.atif_lineage_runs_scoped.rows, 3);
  assert.equal(byName.atif_lineage_runs_scoped.historic, 1);
  assert.equal(byName.atif_lineage_runs_scoped.active, 1);
  assert.equal(byName.atif_lineage_runs_scoped.projected, 1);
  assert.equal(byName.atif_lineage_runs_scoped.with_pr, 2);
  assert.equal(byName.atif_lineage_runs_scoped.with_branch, 3);
  assert.equal(byName.atif_lineage_runs_scoped.with_release_tag, 2);

  assert.equal(byName.atif_artifact_edges.rows, 2);
  assert.equal(byName.atif_lineage_edges.rows, 3);
  assert.equal(byName.atif_lineage_edges.parent_edges, 1);
  assert.equal(byName.atif_lineage_edges.sha_edges, 2);

  assert.equal(byName.atif_lineage_ancestors.rows, 2);
  assert.equal(byName.atif_lineage_ancestors.max_depth, 2);

  assert.equal(byName.atif_lineage_descendants.rows, 2);
  assert.equal(byName.atif_lineage_descendants.max_depth, 2);

  assert.equal(byName.atif_lineage_graph.rows, 3);
  assert.equal(byName.atif_lineage_graph.ancestors, 1);
  assert.equal(byName.atif_lineage_graph.self_rows, 1);
  assert.equal(byName.atif_lineage_graph.descendants, 1);

  assert.equal(byName.atif_compare_by_issue.rows, 3);
  assert.equal(byName.website_audit_runs.rows, 1);
  assert.equal(byName.website_audit_runs.sitemap_urls, 2);
  assert.equal(byName.website_audit_runs.max_lh_seo, 100);
  assert.equal(byName.website_audit_pages.rows, 2);
  assert.equal(byName.website_audit_pages.canonical_ok, 2);

  assert.equal(byName.factory_squash_summary.repos_total, 2);
  assert.equal(byName.factory_squash_summary.repos_squash_compliant, 2);
  assert.equal(byName.factory_squash_summary.squash_policy_compliance_rate, 1);
  assert.equal(byName.factory_squash_summary.repos_milestone_ff_ready, 1);
  assert.equal(byName.factory_squash_summary.sampled_commits, 4);
  assert.equal(byName.factory_squash_summary.merge_commits, 1);
  assert.equal(byName.factory_squash_summary.linear_history_rate, 0.75);

  console.log(JSON.stringify({ status: "ok", sqlDir: SQL_DIR, checks: rows }, null, 2));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
