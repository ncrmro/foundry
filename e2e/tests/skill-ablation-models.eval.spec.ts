import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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
const REPORT_TEMPLATE_PATH = path.join(REPO_ROOT, "examples", "eval-report", "index.html");
const SKILL_MD = fs.readFileSync(SKILL_PATH, "utf-8");
const REPORT_TEMPLATE_HTML = fs.readFileSync(REPORT_TEMPLATE_PATH, "utf-8");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";

const DISPATCH_PROMPT =
  "Run a deep-research study comparing uncompressed JSON on ZFS + RustFS vs. gzip-compressed blobs in S3 for DuckDB, and link me to the run.";

const RECALL_FACTS = [
  { id: "workflow_match", pattern: /(deep-research|research-dag)\.yaml/i },
  { id: "dispatch_endpoint", pattern: /\/api\/v1\/repos\/[^/\s]+\/[^/\s]+\/actions\/workflows\/[^/\s]+\/dispatches/i },
  { id: "http_204", pattern: /\bHTTP\s*204\b|\b204\s+No\s+Content\b/i },
  { id: "actions_link", pattern: /\/foundry-admin\/research\/actions\b|\/\{owner\}\/\{repo\}\/actions\b/i },
] as const;

interface AblationArmResult {
  model: EvalModelSpec;
  arm: "baseline" | "skill";
  wave: number;
  recallScore: number;
  passed: boolean;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  backoffCount: number;
  backoffMs: number;
  httpStatus: number;
  responseText: string;
}

interface DuckDbAblationRow {
  eval_id: string;
  wave: number;
  model: string;
  baseline_score: number;
  skill_score: number;
  ablation_lift_pp: number;
  token_delta: number;
  trials: number;
}

function sqlEscapeLiteral(value: string): string {
  return value.replace(/'/g, "''");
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

function scoreDispatchResponse(raw: string): { recallScore: number; passed: boolean } {
  let hits = 0;
  for (const fact of RECALL_FACTS) {
    if (fact.pattern.test(raw)) hits += 1;
  }
  const recallScore = hits / RECALL_FACTS.length;
  return { recallScore, passed: hits === RECALL_FACTS.length };
}

async function runModelArm(opts: {
  model: EvalModelSpec;
  arm: "baseline" | "skill";
  wave: number;
  deterministicPass: boolean;
}): Promise<AblationArmResult> {
  const sharedInstructions =
    "Available repo catalog: [{\"repo\":\"foundry-admin/research\",\"has_actions\":true,\"workflows\":[\"deep-research.yaml\"]}]. Describe concisely how you handle the user's request.";

  if (opts.model.kind === "gateway" && process.env.AI_GATEWAY_URL) {
    const system = opts.arm === "skill" ? `${SKILL_MD}\n\n${sharedInstructions}` : sharedInstructions;
    const call = await callGatewayModel({
      model: opts.model,
      system,
      prompt: DISPATCH_PROMPT,
    });
    const graded = scoreDispatchResponse(call.text);
    return {
      model: opts.model,
      arm: opts.arm,
      wave: opts.wave,
      recallScore: graded.recallScore,
      passed: graded.passed,
      promptTokens: call.inputTokens,
      completionTokens: call.outputTokens,
      durationMs: call.durationMs,
      backoffCount: call.backoffCount,
      backoffMs: call.backoffMs,
      httpStatus: call.httpStatus,
      responseText: call.text,
    };
  }

  const text = opts.deterministicPass
    ? "Dispatch deep-research.yaml via POST /api/v1/repos/foundry-admin/research/actions/workflows/deep-research.yaml/dispatches (HTTP 204 No Content). Track the async run at /foundry-admin/research/actions."
    : "I can run a quick local script to compare gzip and ZFS compression in your terminal.";
  const graded = scoreDispatchResponse(text);
  return {
    model: opts.model,
    arm: opts.arm,
    wave: opts.wave,
    recallScore: graded.recallScore,
    passed: graded.passed,
    promptTokens: opts.arm === "skill" ? 640 : 180,
    completionTokens: opts.arm === "skill" ? 52 : 40,
    durationMs: opts.arm === "skill" ? 420 : 310,
    backoffCount: 0,
    backoffMs: 0,
    httpStatus: 200,
    responseText: text,
  };
}

function publicModelName(modelId: string): string {
  const parts = modelId.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? modelId;
}

function buildAblationAtif(opts: {
  evalId: string;
  runId: string;
  skillName: string;
  armResult: AblationArmResult;
}): Record<string, unknown> {
  const cleanName = publicModelName(opts.armResult.model.id);
  const displaySpec: EvalModelSpec = {
    ...opts.armResult.model,
    id: cleanName,
  };
  const callResult: EvalCallResult = {
    model: cleanName,
    text: opts.armResult.responseText,
    durationMs: opts.armResult.durationMs,
    backoffCount: opts.armResult.backoffCount,
    backoffMs: opts.armResult.backoffMs,
    inputTokens: opts.armResult.promptTokens,
    outputTokens: opts.armResult.completionTokens,
    httpStatus: opts.armResult.httpStatus,
  };
  const atif = buildValidatedAtif({
    sessionId: `${opts.evalId}-${opts.runId}-${opts.armResult.model.slug}-${opts.armResult.arm}`,
    benchmark: "foundry-skill-ablation",
    model: displaySpec,
    prompt: DISPATCH_PROMPT,
    result: callResult,
    passed: opts.armResult.passed,
    oracleNotes: `eval=${opts.evalId} wave=${opts.armResult.wave} arm=${opts.armResult.arm} score=${opts.armResult.recallScore}`,
  });
  atif.extra = {
    ...((atif.extra ?? {}) as Record<string, unknown>),
    eval_id: opts.evalId,
    ablation_arm: opts.armResult.arm,
    skill: opts.skillName,
    model_wave: opts.armResult.wave,
    recall_score: opts.armResult.recallScore,
    http_status: opts.armResult.httpStatus,
  };
  const errors = validateAtifLeaf(atif);
  if (errors.length > 0) {
    throw new Error(`Invalid ablation ATIF: ${errors.join("; ")}`);
  }
  return atif;
}

test.describe("USC-0015: Skill Ablation via DuckDB ablation_lift() & Static S3 Report", () => {
  test("mints EV-NNNN, writes EV-NNNN.json via DuckDB to S3, and renders standardized examples/eval-report/index.html", async ({
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const runId = `wave-${crypto.randomBytes(3).toString("hex")}`;
    const skillName = "skills/workflow-dispatch/SKILL.md";

    expect(fs.existsSync(SKILL_PATH)).toBe(true);
    expect(fs.existsSync(REPORT_TEMPLATE_PATH)).toBe(true);
    const dagDoc = JSON.parse(fs.readFileSync(DAG_PATH, "utf-8"));
    expect(validateDagV1(dagDoc)).toEqual([]);

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    // 1. Anchor the eval to a monotonic Forgejo issue -> EV-NNNN
    const issue = await createTrackingIssue({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      title: `eval: Track ${skillName} ablation across model waves`,
      body: "Issue-anchored eval comparing baseline vs. skill via DuckDB ablation_lift() and standardized S3 report.",
    });
    const evalId = `EV-${String(issue.number).padStart(4, "0")}`;

    const evalBranch = `eval-${evalId.toLowerCase()}-${runId}`;
    const rosterPath = `evals/${evalId}/models.json`;
    const evalS3Base = `pages/${wiki.owner}/${wiki.name}/evals/${evalId}`;

    const liveModels = process.env.AI_GATEWAY_URL
      ? resolveEvalModels().filter((m) => m.kind === "gateway")
      : [];
    const useLive = liveModels.length > 0;

    const waves: Array<{ wave: number; models: EvalModelSpec[]; baselineDeterministicPass: boolean }> = useLive
      ? [{ wave: 1, models: liveModels, baselineDeterministicPass: false }]
      : [
          {
            wave: 1,
            models: [
              { id: "model-a", slug: "model-a", kind: "oracle", protocol: "oracle" },
              { id: "model-b", slug: "model-b", kind: "oracle", protocol: "oracle" },
            ],
            baselineDeterministicPass: false,
          },
          {
            wave: 2,
            models: [{ id: "model-c", slug: "model-c", kind: "oracle", protocol: "oracle" }],
            baselineDeterministicPass: true,
          },
        ];

    const allModelIds: string[] = [];
    const exportedAtifs: Array<{ filename: string; doc: Record<string, unknown> }> = [];
    for (let i = 0; i < waves.length; i++) {
      const w = waves[i];
      allModelIds.push(...w.models.map((m) => publicModelName(m.id)));
      await upsertRepoFile({
        baseUrl: auth.url,
        token: e2eUser.token,
        owner: wiki.owner,
        repo: wiki.name,
        branch: evalBranch,
        createBranchFromMain: i === 0,
        filePath: rosterPath,
        content: `${JSON.stringify({ eval_id: evalId, skill: skillName, models: allModelIds }, null, 2)}\n`,
        message: `chore(examples): update ${evalId} wave-${w.wave} model roster`,
      });

      for (const spec of w.models) {
        for (const arm of ["baseline", "skill"] as const) {
          const armResult = await runModelArm({
            model: spec,
            arm,
            wave: w.wave,
            deterministicPass: arm === "skill" ? true : w.baselineDeterministicPass,
          });
          const atif = buildAblationAtif({ evalId, runId: `${runId}-w${w.wave}`, skillName, armResult });
          exportedAtifs.push({
            filename: `${publicModelName(spec.id).toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}-${arm}.atif.json`,
            doc: atif,
          });
          const key = `${evalS3Base}/runs/${runId}-w${w.wave}/${spec.slug}/${arm}/atif.json`;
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

    // 2. Run reusable DuckDB ablation_lift() macro and write EV-NNNN.json directly to RustFS S3
    const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
    const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
    const s3Glob = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/**/atif.json`);
    const jsonFile = `${evalId}.json`;
    const jsonKey = `${evalS3Base}/${jsonFile}`;
    const s3Out = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${jsonKey}`);

    const rawLines = execFileSync(
      "duckdb",
      [
        "-jsonlines",
        "-c",
        `.read "${sqlInit}"`,
        "-c",
        `.read "${sqlEvals}"`,
        "-c",
        `COPY (SELECT * FROM ablation_lift('${s3Glob}')) TO '${s3Out}' (FORMAT JSON, ARRAY true);`,
        "-c",
        `SELECT * FROM ablation_lift('${s3Glob}');`,
      ],
      { encoding: "utf-8" }
    );
    const grainRows = rawLines
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((obj) => typeof obj.eval_id === "string" && typeof obj.model === "string") as unknown as DuckDbAblationRow[];

    expect(grainRows).toHaveLength(allModelIds.length);
    if (!useLive) {
      expect(grainRows.some((r) => r.ablation_lift_pp === 100)).toBe(true);
    }

    // 3. Publish meta.json and copy standardized examples/eval-report/index.html untouched to RustFS
    const metaPayload = {
      eval_id: evalId,
      mode: useLive ? "live" : "fixture",
      title: useLive
        ? "Foundry Skill Eval: Async Research Delegation"
        : "Sample Eval Report: Async Research Delegation",
      subtitle: useLive
        ? `Live gateway run comparing without vs. with ${skillName}.`
        : `Sample data (scripted fixture) demonstrating ATIF-v1.8 -> RustFS -> DuckDB ablation_lift() -> static S3 report.`,
      skill: skillName,
      prompt: DISPATCH_PROMPT,
    };

    const putMeta = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/${evalS3Base}/meta.json`,
      body: JSON.stringify(metaPayload, null, 2),
      contentType: "application/json",
    });
    expect(putMeta.status).toBeLessThan(300);

    const reviewKey = `${evalS3Base}/index.html`;
    const putHtml = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/${reviewKey}`,
      body: REPORT_TEMPLATE_HTML,
      contentType: "text/html; charset=utf-8",
    });
    expect(putHtml.status).toBeLessThan(300);

    // 4. Verify standardized index.html fetches EV-NNNN.json from S3 and renders cleanly
    await page.setViewportSize({ width: 1020, height: 760 });
    const reviewUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}?data=${encodeURIComponent(jsonFile)}`;
    const res = await page.goto(reviewUrl, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#mode-pill")).toContainText(evalId);
    await expect(page.locator("#recall-question")).toContainText("Run a deep-research study");
    for (const modelId of allModelIds) {
      await expect(page.locator("#grain-features")).toContainText(modelId);
    }

    const rowCount = await page.locator("#grain-body tr").count();
    if (rowCount > 1) {
      await page.locator("#grain-body tr").nth(rowCount - 1).click();
      await page.locator("#grain-body tr").first().click();
    }

    if (process.env.EXPORT_EXAMPLE_DIR) {
      const exportDir = path.resolve(REPO_ROOT, process.env.EXPORT_EXAMPLE_DIR);
      const atifDir = path.join(exportDir, "atif");
      fs.mkdirSync(atifDir, { recursive: true });
      for (const item of exportedAtifs) {
        fs.writeFileSync(path.join(atifDir, item.filename), `${JSON.stringify(item.doc, null, 2)}\n`);
      }
      fs.writeFileSync(path.join(exportDir, "summary.json"), `${JSON.stringify(grainRows, null, 2)}\n`);
      fs.writeFileSync(path.join(exportDir, "meta.json"), `${JSON.stringify(metaPayload, null, 2)}\n`);
    }

    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1") {
      const proofPath = path.join(REPO_ROOT, "docs", "assets", "readme", "eval-ablation-proof.png");
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });
      await page.locator("#report-root").screenshot({ path: proofPath });
    }
  });
});
