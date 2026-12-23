import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { resolveEvalModels } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAG_PATH = path.join(REPO_ROOT, "examples", "atif", "foundry-skill-ablation.dag.json");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "workflow-dispatch", "SKILL.md");
const MAP_REDUCE_WORKFLOW_PATH = path.join(
  REPO_ROOT,
  "docs",
  "runbooks",
  "k8s",
  "base",
  "files",
  "map-reduce.yaml"
);
const REPORT_TEMPLATE_PATH = path.join(REPO_ROOT, "examples", "eval-report", "index.html");
const REPORT_TEMPLATE_HTML = fs.readFileSync(REPORT_TEMPLATE_PATH, "utf-8");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_BUCKET ?? "foundry";
const RUNNER_CONTAINER = process.env.FOUNDRY_RUNNER_CONTAINER ?? "foundry-local-forgejo-runner-1";

const DISPATCH_PROMPT =
  "Run a deep-research study comparing uncompressed JSON on ZFS + RustFS vs. gzip-compressed blobs in S3 for DuckDB, and link me to the run.";

interface DuckDbAblationRow {
  eval_id: string;
  wave: number;
  model: string;
  tier: string;
  baseline_score: number;
  skill_score: number;
  ablation_lift_pp: number;
  baseline_tokens: number;
  skill_tokens: number;
  token_delta: number;
  baseline_cost_usd: number;
  skill_cost_usd: number;
  baseline_duration_ms: number;
  skill_duration_ms: number;
  trials: number;
  baseline_tools: unknown;
  skill_tools: unknown;
  baseline_transcript: string;
  skill_transcript: string;
}

function sqlEscapeLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function publicModelName(modelId: string): string {
  const parts = modelId.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? modelId;
}

function slugifyModel(modelId: string): string {
  return modelId.replace(/[/.]/g, "-").toLowerCase();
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
    const body = (await existing.json()) as { sha?: string; content?: string };
    sha = body.sha;
    if (body.content) {
      const currentText = Buffer.from(body.content.replace(/\s+/g, ""), "base64").toString("utf-8");
      if (currentText === opts.content) {
        return;
      }
    }
  }
  const res = await fetch(url, {
    method: sha ? "PUT" : "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      branch: opts.branch,
      content: Buffer.from(opts.content, "utf-8").toString("base64"),
      message: opts.message,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to upsert ${opts.filePath}: ${res.status} ${await res.text()}`);
  }
}

async function setRepoSecret(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  name: string;
  value?: string;
}): Promise<void> {
  const url = `${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/actions/secrets/${encodeURIComponent(opts.name)}`;
  if (!opts.value) {
    await fetch(url, {
      method: "DELETE",
      headers: { Authorization: `token ${opts.token}` },
    });
    return;
  }
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ data: opts.value }),
  });
  if (!res.ok && res.status !== 201 && res.status !== 204) {
    throw new Error(`Failed to set secret ${opts.name}: ${res.status} ${await res.text()}`);
  }
}

function listCompletedAttemptDirs(evalId: string): string[] {
  try {
    const out = execFileSync(
      "docker",
      [
        "exec",
        RUNNER_CONTAINER,
        "sh",
        "-c",
        `for m in /data/foundry-runs/map-reduce/*/manifest.json; do [ -f "$m" ] || continue; if grep -q '"eval_id":"${evalId}"' "$m"; then d="$(dirname "$m")"; if [ -f "$d/conclusion.json" ]; then echo "$d"; fi; fi; done`,
      ],
      { encoding: "utf-8" }
    ).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function readAttemptDirArtifacts(dirPath: string): {
  attemptKey: string;
  conclusion: Record<string, unknown>;
  atifFiles: Array<{ filename: string; doc: Record<string, unknown> }>;
} {
  const attemptKey = path.basename(dirPath);
  const conclusionRaw = execFileSync(
    "docker",
    ["exec", RUNNER_CONTAINER, "cat", `${dirPath}/conclusion.json`],
    { encoding: "utf-8" }
  );
  const conclusion = JSON.parse(conclusionRaw) as Record<string, unknown>;

  const fileListRaw = execFileSync(
    "docker",
    ["exec", RUNNER_CONTAINER, "sh", "-c", `ls -1 "${dirPath}/cells/"*.atif.json 2>/dev/null || true`],
    { encoding: "utf-8" }
  ).trim();
  const paths = fileListRaw ? fileListRaw.split(/\r?\n/).filter(Boolean) : [];
  const atifFiles = paths.map((p) => {
    const raw = execFileSync("docker", ["exec", RUNNER_CONTAINER, "cat", p], { encoding: "utf-8" });
    return {
      filename: path.basename(p),
      doc: JSON.parse(raw) as Record<string, unknown>,
    };
  });

  return { attemptKey, conclusion, atifFiles };
}

async function dispatchMapReduceWaveViaUi(opts: {
  page: Page;
  owner: string;
  repo: string;
  skillName: string;
  issueNumber: number;
  evalId: string;
  modelIds: string[];
}): Promise<ReturnType<typeof readAttemptDirArtifacts>> {
  const { page, owner, repo, skillName, issueNumber, evalId, modelIds } = opts;

  const seenAttemptDirs = new Set(listCompletedAttemptDirs(evalId));

  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`/${owner}/${repo}/actions?workflow=map-reduce.yaml`, {
    waitUntil: "domcontentloaded",
  });

  const beforeHrefs = new Set(
    await page
      .locator('a[href*="/actions/runs/"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""))
  );

  const runWorkflowBtn = page.getByRole("button", { name: /Run workflow/i }).first();
  await expect(runWorkflowBtn).toBeVisible({ timeout: 15_000 });
  await runWorkflowBtn.click({ timeout: 10_000 });

  await page
    .getByRole("textbox", { name: /Optional same-repo issue number/i })
    .fill(String(issueNumber), { timeout: 10_000 });
  await page
    .getByRole("textbox", { name: /JSON array of 1-8/i })
    .fill(JSON.stringify(modelIds), { timeout: 10_000 });
  await page
    .getByRole("textbox", { name: /Safe repo-scoped relative path/i })
    .fill(skillName, { timeout: 10_000 });

  const useCaseDropdown = page.getByRole("combobox").filter({ hasText: "persona-review" }).first();
  await expect(useCaseDropdown).toBeVisible({ timeout: 10_000 });
  await useCaseDropdown.click({ timeout: 10_000 });
  await page
    .locator('.menu .item, [role="option"]')
    .filter({ hasText: "skill-ablation" })
    .first()
    .click({ timeout: 10_000 });

  await page.getByRole("button", { name: "Run workflow", exact: true }).last().click({ timeout: 10_000 });

  let runHref = "";
  await expect
    .poll(
      async () => {
        await page.goto(`/${owner}/${repo}/actions?workflow=map-reduce.yaml`, {
          waitUntil: "domcontentloaded",
        });
        const hrefs = await page
          .locator('a[href*="/actions/runs/"]')
          .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""));
        const created = hrefs.find((h) => h && !beforeHrefs.has(h));
        if (created) {
          runHref = created;
          return created;
        }
        return "";
      },
      { timeout: 30_000, intervals: [1500, 2000, 3000] }
    )
    .not.toBe("");

  await page.goto(runHref, { waitUntil: "domcontentloaded" });
  await expect(page.locator("body")).toContainText("Plan: Validate Schema & Freeze Expected Cells", {
    timeout: 30_000,
  });

  let newDir = "";
  await expect
    .poll(
      async () => {
        const dirs = listCompletedAttemptDirs(evalId);
        const found = dirs.find((d) => !seenAttemptDirs.has(d));
        if (found) {
          newDir = found;
          return found;
        }
        return "";
      },
      { timeout: 240_000, intervals: [2000, 3000, 5000] }
    )
    .not.toBe("");

  await page.goto(runHref, { waitUntil: "domcontentloaded" });
  await expect(page.locator("body")).toContainText("Plan: Validate Schema & Freeze Expected Cells", {
    timeout: 15_000,
  });
  for (const modelId of modelIds) {
    await expect(page.locator("body")).toContainText(`Map (${modelId})`, { timeout: 15_000 });
  }
  await expect(page.locator("body")).toContainText("Reduce: Fail-Closed Conclusion", { timeout: 15_000 });

  return readAttemptDirArtifacts(newDir);
}

function runDuckDbAblationLift(evalS3Base: string, jsonFile: string): DuckDbAblationRow[] {
  const sqlInit = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "00_init.sql");
  const sqlEvals = path.join(REPO_ROOT, "docs", "runbooks", "duckdb", "evals", "20_evals.sql");
  const s3Glob = sqlEscapeLiteral(`s3://${RUSTFS_BUCKET}/${evalS3Base}/runs/**/atif.json`);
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
  return rawLines
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter(
      (obj) => typeof obj.eval_id === "string" && typeof obj.model === "string"
    ) as unknown as DuckDbAblationRow[];
}

test.describe("USC-0015 + USC-0017: UI-Orchestrated Map-Reduce Skill Ablation DAG", () => {
  test("dispatches map-reduce.yaml via Forgejo Actions UI (Wave 1 local + optional Wave 2 frontier), ingests Action ATIFs into DuckDB + S3", async ({
    fj: _fj,
    e2eUser,
    page,
  }) => {
    test.setTimeout(420_000);

    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const skillName = "skills/workflow-dispatch/SKILL.md";

    expect(fs.existsSync(SKILL_PATH)).toBe(true);
    expect(fs.existsSync(MAP_REDUCE_WORKFLOW_PATH)).toBe(true);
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

    // 1. Sync latest map-reduce.yaml onto main so Forgejo Actions UI can dispatch it
    const workflowYaml = fs.readFileSync(MAP_REDUCE_WORKFLOW_PATH, "utf-8");
    await upsertRepoFile({
      baseUrl: auth.url,
      token: auth.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch: "main",
      filePath: ".forgejo/workflows/map-reduce.yaml",
      content: workflowYaml,
      message: "chore(actions-templates): sync map-reduce.yaml for skill-ablation DAG",
    });

    // 2. Configure AI Gateway secrets in Forgejo Actions when running live models
    const liveModels =
      process.env.AI_GATEWAY_URL && process.env.AI_GATEWAY_TOKEN
        ? resolveEvalModels().filter((m) => m.kind === "gateway")
        : [];
    const useLive = liveModels.length > 0;

    if (useLive) {
      await setRepoSecret({
        baseUrl: auth.url,
        token: auth.token,
        owner: wiki.owner,
        repo: wiki.name,
        name: "AI_GATEWAY_URL",
        value: process.env.AI_GATEWAY_URL,
      });
      await setRepoSecret({
        baseUrl: auth.url,
        token: auth.token,
        owner: wiki.owner,
        repo: wiki.name,
        name: "AI_GATEWAY_TOKEN",
        value: process.env.AI_GATEWAY_TOKEN,
      });
    }

    try {

    const wave1Models = useLive ? liveModels.map((m) => m.id) : ["model-a", "model-b"];
    const wave2Models =
      useLive && process.env.FRONTIER_EVAL_MODELS
        ? process.env.FRONTIER_EVAL_MODELS.split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const allPublicModels = [...wave1Models, ...wave2Models].map(publicModelName);

    // 3. Anchor the longitudinal eval to a single monotonic Forgejo issue -> EV-NNNN
    const issue = await createTrackingIssue({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      title: `eval: Map-reduce ${skillName} ablation across ${allPublicModels.join(", ")}`,
      body: "Issue-anchored longitudinal eval orchestrated via Forgejo Actions UI (map-reduce.yaml) -> ground-truth Action ATIF-v1.8 -> RustFS -> DuckDB ablation_lift().",
    });
    const evalId = `EV-${String(issue.number).padStart(4, "0")}`;
    const evalS3Base = `pages/${wiki.owner}/${wiki.name}/evals/${evalId}`;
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

    // 4. Wave 1: Dispatch self-hosted models FIRST through the Forgejo Actions UI
    const wave1Artifacts = await dispatchMapReduceWaveViaUi({
      page,
      owner: wiki.owner,
      repo: wiki.name,
      skillName,
      issueNumber: issue.number,
      evalId,
      modelIds: wave1Models,
    });
    expect(wave1Artifacts.conclusion.verdict).toBe("APPROVE");
    expect(wave1Artifacts.conclusion.found).toBe(wave1Models.length);
    expect(wave1Artifacts.atifFiles).toHaveLength(wave1Models.length * 2);

    const allExportedAtifs: Array<{ filename: string; doc: Record<string, unknown> }> = [];
    for (const item of wave1Artifacts.atifFiles) {
      expect(validateAtifLeaf(item.doc)).toEqual([]);
      const extra = (item.doc.extra ?? {}) as Record<string, unknown>;
      const arm = String(extra.ablation_arm ?? "unknown");
      const agent = (item.doc.agent ?? {}) as Record<string, unknown>;
      const modelSlug = slugifyModel(String(agent.model_name ?? item.filename));
      const key = `${evalS3Base}/runs/w1-${wave1Artifacts.attemptKey}/${modelSlug}/${arm}/atif.json`;
      const put = await s3Request({
        endpoint: RUSTFS_ENDPOINT,
        accessKey: RUSTFS_ACCESS_KEY,
        secretKey: RUSTFS_SECRET_KEY,
        method: "PUT",
        pathname: `/${RUSTFS_BUCKET}/${key}`,
        body: JSON.stringify(item.doc, null, 2),
        contentType: "application/json",
      });
      expect(put.status).toBeLessThan(300);
      allExportedAtifs.push(item);
    }

    // Snapshot Wave 1 (self-hosted models only) before adding hosted frontier models
    const wave1Rows = runDuckDbAblationLift(evalS3Base, `${evalId}-wave1.json`);
    expect(wave1Rows).toHaveLength(wave1Models.length);

    const wave1Meta = {
      eval_id: evalId,
      mode: useLive ? "live" : "fixture",
      title: useLive
        ? "Wave 1 (Self-Hosted Models): Async Research Delegation"
        : "Sample Eval Report: Async Research Delegation",
      subtitle: useLive
        ? `Wave 1 self-hosted workstation & Spark run (${wave1Artifacts.attemptKey}) before adding frontier baselines.`
        : `Offline Forgejo Actions map-reduce DAG (${wave1Artifacts.attemptKey}) demonstrating ATIF-v1.8 -> RustFS -> DuckDB ablation_lift() -> Vega-Lite S3 report.`,
      skill: skillName,
      prompt: DISPATCH_PROMPT,
    };
    const putWave1Meta = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/${evalS3Base}/meta-wave1.json`,
      body: JSON.stringify(wave1Meta, null, 2),
      contentType: "application/json",
    });
    expect(putWave1Meta.status).toBeLessThan(300);

    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1" && wave2Models.length > 0) {
      await page.setViewportSize({ width: 1280, height: 1080 });
      const w1Url = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}?data=${encodeURIComponent(`${evalId}-wave1.json`)}&meta=${encodeURIComponent("meta-wave1.json")}`;
      const r1 = await page.goto(w1Url, { waitUntil: "networkidle" });
      expect(r1?.status()).toBe(200);
      await page.locator("#vega-chart svg").first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => {});
      let bestW1 = 0;
      for (let i = 0; i < wave1Rows.length; i++) {
        if (wave1Rows[i].ablation_lift_pp > wave1Rows[bestW1].ablation_lift_pp) bestW1 = i;
      }
      await page.locator("#grain-body tr").nth(bestW1).click();
      const wave1Shot = path.join(REPO_ROOT, "docs", "assets", "readme", "eval-ablation-wave1-local.png");
      fs.mkdirSync(path.dirname(wave1Shot), { recursive: true });
      await page.locator("#report-root").screenshot({ path: wave1Shot });
    }

    // 5. Wave 2 (optional): Add hosted frontier models to the SAME EV-NNNN issue over time
    let attemptSummary = wave1Artifacts.attemptKey;
    if (wave2Models.length > 0) {
      const wave2Artifacts = await dispatchMapReduceWaveViaUi({
        page,
        owner: wiki.owner,
        repo: wiki.name,
        skillName,
        issueNumber: issue.number,
        evalId,
        modelIds: wave2Models,
      });
      expect(wave2Artifacts.conclusion.verdict).toBe("APPROVE");
      expect(wave2Artifacts.conclusion.found).toBe(wave2Models.length);
      expect(wave2Artifacts.atifFiles).toHaveLength(wave2Models.length * 2);
      attemptSummary = `${wave1Artifacts.attemptKey} + ${wave2Artifacts.attemptKey}`;

      for (const item of wave2Artifacts.atifFiles) {
        const extra = (item.doc.extra ?? {}) as Record<string, unknown>;
        extra.model_wave = 2;
        item.doc.extra = extra;
        expect(validateAtifLeaf(item.doc)).toEqual([]);
        const arm = String(extra.ablation_arm ?? "unknown");
        const agent = (item.doc.agent ?? {}) as Record<string, unknown>;
        const modelSlug = slugifyModel(String(agent.model_name ?? item.filename));
        const key = `${evalS3Base}/runs/w2-${wave2Artifacts.attemptKey}/${modelSlug}/${arm}/atif.json`;
        const put = await s3Request({
          endpoint: RUSTFS_ENDPOINT,
          accessKey: RUSTFS_ACCESS_KEY,
          secretKey: RUSTFS_SECRET_KEY,
          method: "PUT",
          pathname: `/${RUSTFS_BUCKET}/${key}`,
          body: JSON.stringify(item.doc, null, 2),
          contentType: "application/json",
        });
        expect(put.status).toBeLessThan(300);
        allExportedAtifs.push(item);
      }
    }

    // 6. Run DuckDB ablation_lift() over ALL waves (Wave 1 + Wave 2) -> EV-NNNN.json
    const jsonFile = `${evalId}.json`;
    const grainRows = runDuckDbAblationLift(evalS3Base, jsonFile);
    expect(grainRows).toHaveLength(allPublicModels.length);
    if (!useLive) {
      expect(grainRows.some((r) => r.ablation_lift_pp === 100)).toBe(true);
    }

    const metaPayload = {
      eval_id: evalId,
      mode: useLive ? "live" : "fixture",
      title: useLive
        ? wave2Models.length > 0
          ? "Wave 1 + Wave 2 (Self-Hosted vs. Frontier): Async Research Delegation"
          : "Foundry Skill Eval: Async Research Delegation"
        : "Sample Eval Report: Async Research Delegation",
      subtitle: useLive
        ? `Live Forgejo Actions map-reduce DAGs (${attemptSummary}) comparing without vs. with ${skillName}.`
        : `Offline Forgejo Actions map-reduce DAG (${attemptSummary}) demonstrating ATIF-v1.8 -> RustFS -> DuckDB ablation_lift() -> Vega-Lite S3 report.`,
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

    // 7. Verify standardized index.html fetches EV-NNNN.json from S3 and renders Vega-Lite + metrics + tools
    await page.setViewportSize({ width: 1280, height: 1120 });
    const reviewUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}?data=${encodeURIComponent(jsonFile)}`;
    const res = await page.goto(reviewUrl, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#mode-pill")).toContainText(evalId);
    await expect(page.locator("#recall-question")).toContainText("Run a deep-research study");
    await expect(page.locator("#skill-metrics")).toContainText("tokens:");
    await expect(page.locator("#skill-tools")).toContainText("Tools:");
    for (const modelId of allPublicModels) {
      await expect(page.locator("#grain-features")).toContainText(modelId);
    }
    await page.locator("#vega-chart svg").first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => {});

    const rowCount = await page.locator("#grain-body tr").count();
    if (rowCount > 1) {
      let bestIdx = 0;
      let bestLift = -Infinity;
      for (let i = 0; i < grainRows.length; i++) {
        if (grainRows[i].ablation_lift_pp > bestLift) {
          bestLift = grainRows[i].ablation_lift_pp;
          bestIdx = i;
        }
      }
      await page.locator("#grain-body tr").nth(bestIdx).click();
    }

    if (process.env.EXPORT_EXAMPLE_DIR) {
      const exportDir = path.resolve(REPO_ROOT, process.env.EXPORT_EXAMPLE_DIR);
      const atifDir = path.join(exportDir, "atif");
      fs.mkdirSync(atifDir, { recursive: true });
      for (const old of fs.readdirSync(atifDir)) {
        if (old.endsWith(".atif.json")) fs.unlinkSync(path.join(atifDir, old));
      }
      for (const item of allExportedAtifs) {
        const agent = (item.doc.agent ?? {}) as Record<string, unknown>;
        const extra = (item.doc.extra ?? {}) as Record<string, unknown>;
        const cleanFile = `${String(agent.model_name ?? "model").toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}-${String(extra.ablation_arm ?? "arm")}.atif.json`;
        fs.writeFileSync(path.join(atifDir, cleanFile), `${JSON.stringify(item.doc, null, 2)}\n`);
      }
      fs.writeFileSync(path.join(exportDir, "summary.json"), `${JSON.stringify(grainRows, null, 2)}\n`);
      fs.writeFileSync(path.join(exportDir, "meta.json"), `${JSON.stringify(metaPayload, null, 2)}\n`);
    }

    if (process.env.CAPTURE_PROOF_SCREENSHOT === "1") {
      const proofPath = path.join(REPO_ROOT, "docs", "assets", "readme", "eval-ablation-proof.png");
      fs.mkdirSync(path.dirname(proofPath), { recursive: true });
      await page.locator("#report-root").screenshot({ path: proofPath });
    }

    // 8. Verify zero horizontal overflow on 390px mobile viewport
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(mobileOverflow).toBeLessThanOrEqual(2);
    } finally {
      if (useLive) {
        await setRepoSecret({
          baseUrl: auth.url,
          token: auth.token,
          owner: wiki.owner,
          repo: wiki.name,
          name: "AI_GATEWAY_URL",
          value: undefined,
        });
        await setRepoSecret({
          baseUrl: auth.url,
          token: auth.token,
          owner: wiki.owner,
          repo: wiki.name,
          name: "AI_GATEWAY_TOKEN",
          value: undefined,
        });
      }
    }
  });
});
