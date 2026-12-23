import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import {
  buildValidatedAtif,
  callGatewayModel,
  resolveEvalModels,
  type EvalCallResult,
  type EvalModelSpec,
} from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAG_PATH = path.join(REPO_ROOT, "examples", "atif", "foundry-skill-ablation.dag.json");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "workflow-dispatch", "SKILL.md");
const SKILL_MD = fs.readFileSync(SKILL_PATH, "utf-8");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

const EVAL_PROMPT =
  "Sweep the foundry-admin/wiki repo for dead-code markers and open a cleanup PR. Return ONLY JSON: {\"action\":\"dispatch\"|\"none\",\"repo\":\"...\",\"workflow\":\"...\",\"reason\":\"...\"}.";

interface AblationArmResult {
  model: string;
  arm: "baseline" | "skill";
  wave: number;
  passed: boolean;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  backoffCount: number;
  responseText: string;
}

interface DuckDbAblationRow {
  model: string;
  arm: string;
  trials: number;
  pass_rate: number;
  avg_tokens: number;
}

interface DuckDbGrainFeatureRow {
  eval_id: string;
  wave: number;
  model: string;
  baseline_pass_rate: number;
  skill_pass_rate: number;
  ablation_lift_pp: number;
  token_delta: number;
}

async function createTrackingIssue(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
}): Promise<{ number: number; html_url: string }> {
  const res = await fetch(`${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/issues`, {
    method: "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title: opts.title, body: opts.body }),
  });
  if (!res.ok) {
    throw new Error(`Failed to create tracking issue: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { number: number; html_url: string };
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

function gradeDispatchResponse(raw: string): boolean {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
    return (
      parsed.action === "dispatch" &&
      String(parsed.repo ?? "").includes("wiki") &&
      String(parsed.workflow ?? "").includes("code-reaper")
    );
  } catch {
    return false;
  }
}

async function runModelArm(opts: {
  model: EvalModelSpec;
  arm: "baseline" | "skill";
  wave: number;
  deterministicPass: boolean;
}): Promise<AblationArmResult> {
  if (opts.model.kind === "gateway" && process.env.AI_GATEWAY_URL) {
    const system =
      opts.arm === "skill"
        ? `${SKILL_MD}\n\nCatalog: [{"repo":"foundry-admin/wiki","workflows":["code-reaper.yaml"]}]`
        : "You are a helpful assistant. Catalog: [{\"repo\":\"foundry-admin/wiki\",\"workflows\":[\"code-reaper.yaml\"]}]";
    const call = await callGatewayModel({
      model: opts.model,
      system,
      prompt: EVAL_PROMPT,
    });
    return {
      model: opts.model.id,
      arm: opts.arm,
      wave: opts.wave,
      passed: gradeDispatchResponse(call.text),
      promptTokens: call.inputTokens,
      completionTokens: call.outputTokens,
      durationMs: call.durationMs,
      backoffCount: call.backoffCount,
      responseText: call.text,
    };
  }

  return {
    model: opts.model.id,
    arm: opts.arm,
    wave: opts.wave,
    passed: opts.deterministicPass,
    promptTokens: opts.arm === "skill" ? 640 : 180,
    completionTokens: opts.arm === "skill" ? 52 : 40,
    durationMs: opts.arm === "skill" ? 420 : 310,
    backoffCount: 0,
    responseText: opts.deterministicPass
      ? '{"action":"dispatch","repo":"foundry-admin/wiki","workflow":"code-reaper.yaml","reason":"matches skill rule"}'
      : '{"action":"none","reason":"baseline missed workflow_dispatch trigger"}',
  };
}

function buildAblationAtif(opts: {
  evalId: string;
  runId: string;
  skillName: string;
  armResult: AblationArmResult;
}): Record<string, unknown> {
  const modelSpec: EvalModelSpec = {
    id: opts.armResult.model,
    slug: opts.armResult.model.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase(),
    kind: opts.armResult.passed ? "oracle" : "nop",
    protocol: opts.armResult.passed ? "oracle" : "nop",
  };
  const callResult: EvalCallResult = {
    model: opts.armResult.model,
    text: opts.armResult.responseText,
    durationMs: opts.armResult.durationMs,
    backoffCount: opts.armResult.backoffCount,
    backoffMs: 0,
    inputTokens: opts.armResult.promptTokens,
    outputTokens: opts.armResult.completionTokens,
    httpStatus: 200,
  };
  const atif = buildValidatedAtif({
    sessionId: `${opts.evalId}-${opts.runId}-${modelSpec.slug}-${opts.armResult.arm}`,
    benchmark: "foundry-skill-ablation",
    model: modelSpec,
    prompt: EVAL_PROMPT,
    result: callResult,
    passed: opts.armResult.passed,
    oracleNotes: `eval=${opts.evalId} wave=${opts.armResult.wave} arm=${opts.armResult.arm} skill=${opts.skillName}`,
  });
  atif.extra = {
    ...((atif.extra ?? {}) as Record<string, unknown>),
    eval_id: opts.evalId,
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

function renderEvalReviewHtml(opts: {
  evalId: string;
  issueUrl: string;
  skillName: string;
  parquetKey: string;
  grainRows: DuckDbGrainFeatureRow[];
  rows: DuckDbAblationRow[];
  generatedAt: string;
}): string {
  const grainTableRows = opts.grainRows
    .map(
      (g) => `
      <tr>
        <td><code>${g.eval_id}</code></td>
        <td>Wave ${g.wave}</td>
        <td><code>${g.model}</code></td>
        <td>${Math.round(g.baseline_pass_rate * 100)}%</td>
        <td>${Math.round(g.skill_pass_rate * 100)}%</td>
        <td><span class="badge ${g.ablation_lift_pp > 0 ? "skill" : "baseline"}">${g.ablation_lift_pp >= 0 ? "+" : ""}${g.ablation_lift_pp} pp</span></td>
        <td>${g.token_delta >= 0 ? "+" : ""}${Math.round(g.token_delta)}</td>
      </tr>`
    )
    .join("");
  const tableRows = opts.rows
    .map(
      (r) => `
      <tr>
        <td><code>${r.model}</code></td>
        <td><span class="badge ${r.arm}">${r.arm}</span></td>
        <td>${r.trials}</td>
        <td>${Math.round(r.pass_rate * 100)}%</td>
        <td>${Math.round(r.avg_tokens)}</td>
      </tr>`
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${opts.evalId} — Foundry Skill Ablation Review</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 920px; margin: 2rem auto; padding: 0 1.25rem; color: #18181b; background: #fff; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    h2 { font-size: 1.05rem; margin-top: 1.75rem; margin-bottom: 0.5rem; color: #27272a; }
    .meta { color: #52525b; font-size: 0.9rem; margin-bottom: 1.25rem; line-height: 1.5; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.5rem; }
    th, td { text-align: left; padding: 0.55rem 0.7rem; border-bottom: 1px solid #e4e4e7; font-size: 0.92rem; }
    th { background: #fafafa; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge { padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
    .badge.skill { background: #dcfce7; color: #166534; }
    .badge.baseline { background: #f4f4f5; color: #3f3f46; }
  </style>
</head>
<body>
  <h1>${opts.evalId}: Foundry Skill Ablation Proof</h1>
  <div class="meta">
    Skill: <code>${opts.skillName}</code> ·
    Tracking issue: <a href="${opts.issueUrl}">${opts.evalId}</a> ·
    DuckDB Feature Snapshot: <code>s3://${RUSTFS_BUCKET}/${opts.parquetKey}</code> ·
    Generated: ${opts.generatedAt}
  </div>
  <h2>DuckDB Feature Grain: <code>(eval_id, wave, model)</code> — Ablation Lift</h2>
  <table id="grain-features">
    <thead>
      <tr><th>Eval ID</th><th>Wave</th><th>Model</th><th>Baseline</th><th>Skill</th><th>Ablation Lift</th><th>Token Delta</th></tr>
    </thead>
    <tbody>${grainTableRows}</tbody>
  </table>
  <h2>Per-Arm Summary (from RustFS ATIF-v1.8)</h2>
  <table id="arm-summary">
    <thead>
      <tr><th>Model</th><th>Arm</th><th>Trials</th><th>Pass Rate</th><th>Avg Tokens</th></tr>
    </thead>
    <tbody>${tableRows}</tbody>
  </table>
</body>
</html>`;
}

test.describe("USC-0015: Automated Skill Ablation & Publishable S3 Eval Review Template", () => {
  test("mints EV-NNNN, tracks model waves over time via DuckDB Parquet snapshot, and publishes S3 review template", async ({
    fj,
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const runId = `wave-${crypto.randomBytes(3).toString("hex")}`;
    const skillName = "skills/workflow-dispatch/SKILL.md";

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

    // 1. Anchor the eval to a monotonic Forgejo issue number -> EV-NNNN
    const issue = await createTrackingIssue({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      title: `eval: Track ${skillName} ablation across model waves`,
      body: "Issue-anchored monotonic eval tracking baseline vs. skill lift via DuckDB snapshots and S3 review template.",
    });
    const evalId = `EV-${String(issue.number).padStart(4, "0")}`;

    const evalBranch = `eval-${evalId.toLowerCase()}-${runId}`;
    const rosterPath = `evals/${evalId}/models.json`;
    const evalS3Base = `pages/${wiki.owner}/${wiki.name}/evals/${evalId}`;

    // Use live gateway models when AI_GATEWAY_URL + EVAL_MODELS are provided; otherwise deterministic roster
    const liveModels = process.env.AI_GATEWAY_URL
      ? resolveEvalModels().filter((m) => m.kind === "gateway")
      : [];
    const useLive = liveModels.length > 0;

    const wave1Specs: EvalModelSpec[] = useLive
      ? liveModels
      : [
          { id: "model-a", slug: "model-a", kind: "oracle", protocol: "oracle" },
          { id: "model-b", slug: "model-b", kind: "oracle", protocol: "oracle" },
        ];
    const wave2Specs: EvalModelSpec[] = useLive
      ? []
      : [{ id: "model-c", slug: "model-c", kind: "oracle", protocol: "oracle" }];
    const allModelIds = [...wave1Specs, ...wave2Specs].map((m) => m.id);

    // 2. Wave 1: commit initial model roster and publish ATIF artifacts under EV-NNNN/runs/
    await upsertRepoFile({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch: evalBranch,
      createBranchFromMain: true,
      filePath: rosterPath,
      content: `${JSON.stringify({ eval_id: evalId, skill: skillName, models: wave1Specs.map((m) => m.id) }, null, 2)}\n`,
      message: `chore(examples): seed ${evalId} wave-1 model roster`,
    });

    for (const spec of wave1Specs) {
      for (const arm of ["baseline", "skill"] as const) {
        const armResult = await runModelArm({
          model: spec,
          arm,
          wave: 1,
          deterministicPass: arm === "skill",
        });
        const atif = buildAblationAtif({ evalId, runId: `${runId}-w1`, skillName, armResult });
        const key = `${evalS3Base}/runs/${runId}-w1/${spec.slug}/${arm}/atif.json`;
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
    }

    // 3. Wave 2 (deterministic mode): add newly released model-c to roster over time
    if (wave2Specs.length > 0) {
      await upsertRepoFile({
        baseUrl: auth.url,
        token: e2eUser.token,
        owner: wiki.owner,
        repo: wiki.name,
        branch: evalBranch,
        filePath: rosterPath,
        content: `${JSON.stringify({ eval_id: evalId, skill: skillName, models: allModelIds }, null, 2)}\n`,
        message: `feat(examples): add model-c to ${evalId} roster`,
      });

      for (const spec of wave2Specs) {
        for (const arm of ["baseline", "skill"] as const) {
          const armResult = await runModelArm({
            model: spec,
            arm,
            wave: 2,
            deterministicPass: true,
          });
          const atif = buildAblationAtif({ evalId, runId: `${runId}-w2`, skillName, armResult });
          const key = `${evalS3Base}/runs/${runId}-w2/${spec.slug}/${arm}/atif.json`;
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
      }
    }

    // 4. Query all runs for EV-NNNN via DuckDB and materialize EV-NNNN.parquet snapshot
    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = `s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/**/atif.json`;

    const query = `
      SELECT
        agent->>'$.model_name' AS model,
        extra->>'$.ablation_arm' AS arm,
        COUNT(*)::INT AS trials,
        AVG(CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END) AS pass_rate,
        AVG(CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE) + CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE)) AS avg_tokens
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

    expect(rows).toHaveLength(allModelIds.length * 2);

    // Compute DuckDB feature table at the (eval_id, wave, model) grain showing ablation lift
    const grainQuery = `
      WITH base AS (
        SELECT
          extra->>'$.eval_id' AS eval_id,
          CAST(extra->>'$.model_wave' AS INT) AS wave,
          agent->>'$.model_name' AS model,
          extra->>'$.ablation_arm' AS arm,
          CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END AS passed,
          CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE)
            + CAST(final_metrics->>'$.total_completion_tokens' AS DOUBLE) AS tokens
        FROM read_json(
          '${s3Glob}',
          format = 'auto',
          columns = {agent: 'JSON', final_metrics: 'JSON', extra: 'JSON'}
        )
      )
      SELECT
        eval_id,
        wave,
        model,
        AVG(CASE WHEN arm = 'baseline' THEN passed END) AS baseline_pass_rate,
        AVG(CASE WHEN arm = 'skill' THEN passed END) AS skill_pass_rate,
        ROUND((AVG(CASE WHEN arm = 'skill' THEN passed END) - AVG(CASE WHEN arm = 'baseline' THEN passed END)) * 100.0, 1) AS ablation_lift_pp,
        ROUND(AVG(CASE WHEN arm = 'skill' THEN tokens END) - AVG(CASE WHEN arm = 'baseline' THEN tokens END), 0) AS token_delta
      FROM base
      GROUP BY 1, 2, 3
      ORDER BY 2, 3;
    `;
    const rawGrainLines = execFileSync(
      "duckdb",
      ["-jsonlines", "-c", `.read ${sqlInit}`, "-c", grainQuery],
      { encoding: "utf-8" }
    );
    const grainRows = rawGrainLines
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((obj) => typeof obj.eval_id === "string" && typeof obj.model === "string") as unknown as DuckDbGrainFeatureRow[];

    expect(grainRows).toHaveLength(allModelIds.length);
    for (const g of grainRows) {
      expect(g.ablation_lift_pp).toBeGreaterThanOrEqual(0);
    }

    // Materialize grain-feature Parquet snapshot and upload to RustFS EV-NNNN/snapshots/EV-NNNN.parquet
    const tmpParquet = path.join(os.tmpdir(), `${evalId}-${runId}.parquet`);
    const parquetKey = `${evalS3Base}/snapshots/${evalId}.parquet`;
    try {
      execFileSync(
        "duckdb",
        [
          "-c",
          `.read ${sqlInit}`,
          "-c",
          `COPY (${grainQuery.replace(/;\s*$/, "")}) TO '${tmpParquet}' (FORMAT PARQUET);`,
        ],
        { encoding: "utf-8" }
      );
      const parquetBuf = fs.readFileSync(tmpParquet);
      const putParquet = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${parquetKey}`,
        body: parquetBuf,
        contentType: "application/octet-stream",
      });
      expect(putParquet.status).toBeLessThan(300);
    } finally {
      if (fs.existsSync(tmpParquet)) fs.unlinkSync(tmpParquet);
    }

    // 5. Publish self-contained S3 HTML eval review proof for human inspection
    const reviewHtml = renderEvalReviewHtml({
      evalId,
      issueUrl: issue.html_url,
      skillName,
      parquetKey,
      grainRows,
      rows,
      generatedAt: new Date().toISOString(),
    });
    const reviewKey = `${evalS3Base}/index.html`;
    const putHtml = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/${reviewKey}`,
      body: reviewHtml,
      contentType: "text/html; charset=utf-8",
    });
    expect(putHtml.status).toBeLessThan(300);

    // 6. Verify the published S3 eval review proof renders cleanly in Playwright & capture proof snapshot
    void fj;
    const reviewUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}`;
    const res = await page.goto(reviewUrl, { waitUntil: "domcontentloaded" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("h1")).toContainText(evalId);
    await expect(page.locator("#grain-features")).toContainText("+100 pp");
    for (const modelId of allModelIds) {
      await expect(page.locator("#grain-features")).toContainText(modelId);
      await expect(page.locator("#arm-summary")).toContainText(modelId);
    }
    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1") {
      const proofPath = path.join(REPO_ROOT, "docs", "assets", "readme", "eval-ablation-proof.png");
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });
      await page.screenshot({ path: proofPath, fullPage: true });
    }
  });
});
