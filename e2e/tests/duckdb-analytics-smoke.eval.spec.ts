import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { buildValidatedAtif, type EvalCallResult, type EvalModelSpec } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

interface SeedTrace {
  repo: string;
  benchmark: string;
  model: string;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "INCOMPLETE";
  passed: boolean;
  promptTokens: number;
  completionTokens: number;
}

function runDuckDbJsonLines(sqlInit: string, sqlEvals: string, query: string): Array<Record<string, unknown>> {
  const raw = execFileSync(
    "duckdb",
    ["-jsonlines", "-c", `.read ${sqlInit}`, "-c", `.read ${sqlEvals}`, "-c", query],
    { encoding: "utf-8" }
  );
  return raw
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((obj) => !("Success" in obj));
}

test.describe("Out-of-Band DuckDB Analytics Smoke Test (RustFS ATIF + Feature Snapshot)", () => {
  test("queries tokens used, jobs ran, jobs by repo, and materializes a Parquet feature snapshot", async () => {
    // 1. Validate the new use-case DAG manifests
    for (const rel of [
      "examples/usecases/datalake-sqlite-snapshot-etl/dag.json",
      "examples/usecases/duckdb-eval-analytics/dag.json",
    ]) {
      const dag = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8"));
      expect(validateDagV1(dag), rel).toEqual([]);
    }

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    const runId = `duckdb-smoke-${crypto.randomBytes(3).toString("hex")}`;
    const s3Prefix = `pages/analytics-smoke/${runId}`;

    // 2. Publish multi-repo ATIF-v1.8 + panel-reduce judge traces to RustFS
    const traces: SeedTrace[] = [
      {
        repo: "foundry-admin/wiki",
        benchmark: "panel-map-reduce",
        model: "model-a",
        verdict: "APPROVE",
        passed: true,
        promptTokens: 500,
        completionTokens: 120,
      },
      {
        repo: "foundry-admin/wiki",
        benchmark: "panel-map-reduce",
        model: "model-b",
        verdict: "REQUEST_CHANGES",
        passed: false,
        promptTokens: 600,
        completionTokens: 180,
      },
      {
        repo: "foundry-admin/research",
        benchmark: "deep-research",
        model: "model-a",
        verdict: "APPROVE",
        passed: true,
        promptTokens: 900,
        completionTokens: 300,
      },
      {
        repo: "foundry-admin/workshop",
        benchmark: "cots-eval-to-panel-gate",
        model: "model-c",
        verdict: "APPROVE",
        passed: true,
        promptTokens: 750,
        completionTokens: 250,
      },
    ];

    for (let i = 0; i < traces.length; i++) {
      const t = traces[i];
      const modelSpec: EvalModelSpec = { id: t.model, slug: t.model, kind: "oracle", protocol: "oracle" };
      const callResult: EvalCallResult = {
        model: t.model,
        text: `verdict=${t.verdict}`,
        durationMs: 250,
        backoffCount: 0,
        backoffMs: 0,
        inputTokens: t.promptTokens,
        outputTokens: t.completionTokens,
        httpStatus: 200,
      };
      const atif = buildValidatedAtif({
        sessionId: `${runId}-${i}`,
        benchmark: t.benchmark,
        model: modelSpec,
        prompt: `Evaluate ${t.repo} (${t.benchmark})`,
        result: callResult,
        passed: t.passed,
        oracleNotes: `verdict=${t.verdict}`,
      });
      atif.extra = {
        ...((atif.extra ?? {}) as Record<string, unknown>),
        repo: t.repo,
        verdict: t.verdict,
      };
      expect(validateAtifLeaf(atif)).toEqual([]);

      const key = `${s3Prefix}/${t.repo}/run-${i}/atif.json`;
      const put = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${key}`,
        body: JSON.stringify(atif, null, 2),
        contentType: "application/json",
      });
      expect(put.status).toBeLessThan(300);
    }

    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = `s3://${RUSTFS_BUCKET}/${s3Prefix}/**/atif.json`;

    // 3. Query tokens used & total jobs ran
    const summaryRows = runDuckDbJsonLines(
      sqlInit,
      sqlEvals,
      `
      SELECT
        COUNT(*)::INT AS jobs_ran,
        SUM(prompt_tokens)::INT AS total_prompt_tokens,
        SUM(completion_tokens)::INT AS total_completion_tokens,
        SUM(prompt_tokens + completion_tokens)::INT AS total_tokens
      FROM atif_sessions('${s3Glob}');
      `
    );
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0].jobs_ran).toBe(4);
    expect(summaryRows[0].total_prompt_tokens).toBe(2750);
    expect(summaryRows[0].total_completion_tokens).toBe(850);
    expect(summaryRows[0].total_tokens).toBe(3600);

    // 4. Query jobs ran by repo
    const byRepoRows = runDuckDbJsonLines(
      sqlInit,
      sqlEvals,
      `
      SELECT repo, COUNT(*)::INT AS jobs_ran
      FROM atif_sessions('${s3Glob}')
      GROUP BY 1
      ORDER BY 1;
      `
    );
    expect(byRepoRows).toEqual([
      { repo: "foundry-admin/research", jobs_ran: 1 },
      { repo: "foundry-admin/wiki", jobs_ran: 2 },
      { repo: "foundry-admin/workshop", jobs_ran: 1 },
    ]);

    // 5. Materialize a Parquet feature snapshot and read it back via DuckDB
    const snapPath = path.join(os.tmpdir(), `${runId}-feature-snapshot.parquet`);
    try {
      execFileSync(
        "duckdb",
        [
          "-c",
          `.read ${sqlInit}`,
          "-c",
          `.read ${sqlEvals}`,
          "-c",
          `COPY (
            SELECT
              repo,
              benchmark,
              model,
              verdict,
              (prompt_tokens + completion_tokens)::INT AS total_tokens
            FROM atif_sessions('${s3Glob}')
          ) TO '${snapPath}' (FORMAT PARQUET);`,
        ],
        { encoding: "utf-8" }
      );
      expect(fs.existsSync(snapPath)).toBe(true);
      expect(fs.statSync(snapPath).size).toBeGreaterThan(0);

      const snapCount = runDuckDbJsonLines(
        sqlInit,
        sqlEvals,
        `SELECT COUNT(*)::INT AS rows, SUM(total_tokens)::INT AS total_tokens FROM read_parquet('${snapPath}');`
      );
      expect(snapCount).toEqual([{ rows: 4, total_tokens: 3600 }]);
    } finally {
      if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
    }
  });
});
