#!/usr/bin/env node
/**
 * Smoke-tests Foundry's 4-file `docs/runbooks/duckdb/evals/*.sql` DuckDB query
 * library against example ATIF-v1.8 files and (when reachable) local RustFS.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SQL_DIR = "docs/runbooks/duckdb/evals";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-sql-check-"));
const sampleLabels = path.join(tmp, "human_labels.jsonl");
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

const sql = `
.read ${SQL_DIR}/00_init.sql
.read ${SQL_DIR}/10_macros.sql
.read ${SQL_DIR}/20_evals.sql
.read ${SQL_DIR}/30_ops.sql

SELECT 'atif_sessions' AS check_name, COUNT(*) AS rows
FROM atif_sessions('examples/atif/*.atif.json');

SELECT 'human_label_deltas' AS check_name, COUNT(*) AS rows, MAX(score_delta) AS max_delta
FROM human_label_deltas('${sampleLabels}');

SELECT 'judge_vs_human_calibration' AS check_name, COUNT(*) AS rows
FROM judge_vs_human_calibration('${sampleLabels}', 'examples/atif/*.atif.json');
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
  console.log(JSON.stringify({ status: "ok", sqlDir: SQL_DIR, checks: rows }, null, 2));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
