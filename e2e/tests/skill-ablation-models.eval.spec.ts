import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { buildValidatedAtif, type EvalCallResult, type EvalModelSpec } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAG_PATH = path.join(REPO_ROOT, "examples", "atif", "foundry-skill-ablation.dag.json");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "workflow-dispatch", "SKILL.md");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

interface AblationArmResult {
  model: string;
  arm: "baseline" | "skill";
  wave: number;
  passed: boolean;
  promptTokens: number;
  completionTokens: number;
}

interface DuckDbAblationRow {
  model: string;
  arm: string;
  trials: number;
  pass_rate: number;
}

async function upsertRepoFile(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;
  createBranchFromMain?: boolean;
  filePath: string;
  content: string;
  message: string;
}): Promise<void> {
  const url = `${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/contents/${opts.filePath}`;
  const existing = await fetch(`${url}?ref=${encodeURIComponent(opts.branch)}`, {
    headers: { Authorization: `token ${opts.token}` },
  });
  let sha: string | undefined;
  if (existing.ok) {
    const body = (await existing.json()) as { sha?: string };
    sha = body.sha;
  }
  const res = await fetch(url, {
    method: sha ? "PUT" : "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...(opts.createBranchFromMain
        ? { branch: "main", new_branch: opts.branch }
        : { branch: opts.branch }),
      content: Buffer.from(opts.content, "utf-8").toString("base64"),
      message: opts.message,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to upsert ${opts.filePath}: ${res.status} ${await res.text()}`);
  }
}

function buildAblationAtif(opts: {
  runId: string;
  skillName: string;
  armResult: AblationArmResult;
}): Record<string, unknown> {
  const modelSpec: EvalModelSpec = {
    id: opts.armResult.model,
    slug: opts.armResult.model,
    kind: opts.armResult.passed ? "oracle" : "nop",
    protocol: opts.armResult.passed ? "oracle" : "nop",
  };
  const callResult: EvalCallResult = {
    model: opts.armResult.model,
    text: opts.armResult.passed
      ? '{"action":"dispatch","repo":"foundry-admin/wiki","workflow":"code-reaper.yaml","reason":"matches skill rule"}'
      : '{"action":"none","reason":"baseline missed workflow_dispatch trigger"}',
    durationMs: opts.armResult.arm === "skill" ? 420 : 310,
    backoffCount: 0,
    backoffMs: 0,
    inputTokens: opts.armResult.promptTokens,
    outputTokens: opts.armResult.completionTokens,
    httpStatus: 200,
  };
  const atif = buildValidatedAtif({
    sessionId: `${opts.runId}-${opts.armResult.model}-${opts.armResult.arm}`,
    benchmark: "foundry-skill-ablation",
    model: modelSpec,
    prompt: "Sweep the foundry-admin/wiki repo for dead-code markers and open a cleanup PR.",
    result: callResult,
    passed: opts.armResult.passed,
    oracleNotes: `wave=${opts.armResult.wave} arm=${opts.armResult.arm} skill=${opts.skillName}`,
  });
  const extra = (atif.extra ?? {}) as Record<string, unknown>;
  atif.extra = {
    ...extra,
    ablation_arm: opts.armResult.arm,
    skill: opts.skillName,
    model_wave: opts.armResult.wave,
  };
  const errors = validateAtifLeaf(atif);
  if (errors.length > 0) {
    throw new Error(`Invalid ablation ATIF: ${errors.join("; ")}`);
  }
  return atif;
}

test.describe("USC-0015: Automated Skill Ablation & New-Model Regression Evals", () => {
  test("adds new models over time in Forgejo, publishes ATIF artifacts to RustFS, and verifies via DuckDB", async ({
    fj,
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const runId = `ablation-${crypto.randomBytes(3).toString("hex")}`;
    const skillName = "skills/workflow-dispatch/SKILL.md";

    // 1. Validate the canonical Foundry skill ablation DAG and skill file exist
    expect(fs.existsSync(SKILL_PATH)).toBe(true);
    const dagDoc = JSON.parse(fs.readFileSync(DAG_PATH, "utf-8"));
    expect(validateDagV1(dagDoc)).toEqual([]);

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicRead: true,
    });

    const evalBranch = `eval-${runId}`;
    const rosterPath = `evals/${runId}/models.json`;
    const s3Prefix = `pages/${wiki.owner}/${wiki.name}/skill-ablation/${runId}`;

    // 2. Wave 1: commit initial model roster (model-a, model-b) on a new branch in Forgejo
    const wave1Models = ["model-a", "model-b"];
    await upsertRepoFile({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch: evalBranch,
      createBranchFromMain: true,
      filePath: rosterPath,
      content: `${JSON.stringify({ skill: skillName, models: wave1Models }, null, 2)}\n`,
      message: `chore(examples): seed wave-1 eval model roster (${runId})`,
    });

    // Publish Wave 1 baseline + skill ATIF artifacts to RustFS
    const wave1Runs: AblationArmResult[] = [
      { model: "model-a", arm: "baseline", wave: 1, passed: false, promptTokens: 180, completionTokens: 40 },
      { model: "model-a", arm: "skill", wave: 1, passed: true, promptTokens: 640, completionTokens: 55 },
      { model: "model-b", arm: "baseline", wave: 1, passed: false, promptTokens: 180, completionTokens: 42 },
      { model: "model-b", arm: "skill", wave: 1, passed: true, promptTokens: 640, completionTokens: 52 },
    ];
    for (const run of wave1Runs) {
      const atif = buildAblationAtif({ runId, skillName, armResult: run });
      const key = `${s3Prefix}/${run.model}/${run.arm}/atif.json`;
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

    // 3. Wave 2: add newly released model-c to the Forgejo roster over time
    const wave2Models = [...wave1Models, "model-c"];
    await upsertRepoFile({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch: evalBranch,
      filePath: rosterPath,
      content: `${JSON.stringify({ skill: skillName, models: wave2Models }, null, 2)}\n`,
      message: `feat(examples): add model-c to skill ablation roster (${runId})`,
    });

    // Confirm the updated model roster renders in Forgejo UI
    void fj;
    await page.goto(`${auth.url}/${wiki.owner}/${wiki.name}/src/branch/${evalBranch}/${rosterPath}`);
    await expect(page.locator("body")).toContainText("model-a");
    await expect(page.locator("body")).toContainText("model-b");
    await expect(page.locator("body")).toContainText("model-c");

    // Publish Wave 2 ATIF artifacts for newly added model-c
    const wave2Runs: AblationArmResult[] = [
      { model: "model-c", arm: "baseline", wave: 2, passed: true, promptTokens: 180, completionTokens: 38 },
      { model: "model-c", arm: "skill", wave: 2, passed: true, promptTokens: 640, completionTokens: 48 },
    ];
    for (const run of wave2Runs) {
      const atif = buildAblationAtif({ runId, skillName, armResult: run });
      const key = `${s3Prefix}/${run.model}/${run.arm}/atif.json`;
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

    // 4. Verify all ATIF artifacts across Wave 1 + Wave 2 directly in RustFS via DuckDB
    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = `s3://${RUSTFS_BUCKET}/${s3Prefix}/**/atif.json`;

    const query = `
      SELECT
        agent->>'$.model_name' AS model,
        extra->>'$.ablation_arm' AS arm,
        COUNT(*)::INT AS trials,
        AVG(CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END) AS pass_rate
      FROM read_json(
        '${s3Glob}',
        format = 'auto',
        columns = {agent: 'JSON', final_metrics: 'JSON', extra: 'JSON'}
      )
      GROUP BY 1, 2
      ORDER BY 1, 2;
    `;

    const rawJsonLines = execFileSync(
      "duckdb",
      ["-jsonlines", "-c", `.read ${sqlInit}`, "-c", `.read ${sqlEvals}`, "-c", query],
      { encoding: "utf-8" }
    );
    const rows = rawJsonLines
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((obj) => typeof obj.model === "string" && typeof obj.arm === "string") as unknown as DuckDbAblationRow[];

    // Assert every model (model-a, model-b, model-c) has both baseline & skill arms
    expect(rows).toHaveLength(6);
    const byKey = new Map(rows.map((r) => [`${r.model}:${r.arm}`, r]));
    for (const model of wave2Models) {
      const baseline = byKey.get(`${model}:baseline`);
      const skill = byKey.get(`${model}:skill`);
      expect(baseline, `${model} baseline row`).toBeDefined();
      expect(skill, `${model} skill row`).toBeDefined();
      expect(skill!.pass_rate).toBe(1);
      expect(skill!.pass_rate).toBeGreaterThanOrEqual(baseline!.pass_rate);
    }
  });
});
