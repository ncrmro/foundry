import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  baseline_score: number;
  skill_score: number;
  ablation_lift_pp: number;
  token_delta: number;
  trials: number;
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

function readRunnerAttemptArtifacts(evalId: string): {
  attemptKey: string;
  conclusion: Record<string, unknown>;
  atifFiles: Array<{ filename: string; doc: Record<string, unknown> }>;
} | null {
  try {
    const out = execFileSync(
      "docker",
      [
        "exec",
        RUNNER_CONTAINER,
        "sh",
        "-c",
        `for m in /data/foundry-runs/map-reduce/*/manifest.json; do [ -f "$m" ] || continue; if grep -q '"eval_id":"${evalId}"' "$m"; then d="$(dirname "$m")"; if [ -f "$d/conclusion.json" ]; then echo "$d"; break; fi; fi; done`,
      ],
      { encoding: "utf-8" }
    ).trim();
    if (!out) return null;

    const attemptKey = path.basename(out);
    const conclusionRaw = execFileSync(
      "docker",
      ["exec", RUNNER_CONTAINER, "cat", `${out}/conclusion.json`],
      { encoding: "utf-8" }
    );
    const conclusion = JSON.parse(conclusionRaw) as Record<string, unknown>;

    const fileListRaw = execFileSync(
      "docker",
      ["exec", RUNNER_CONTAINER, "sh", "-c", `ls -1 "${out}/cells/"*.atif.json 2>/dev/null || true`],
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
  } catch {
    return null;
  }
}

test.describe("USC-0015 + USC-0017: UI-Orchestrated Map-Reduce Skill Ablation DAG", () => {
  test("dispatches map-reduce.yaml via Forgejo Actions UI, validates plan/map/reduce jobs, ingests Action ATIFs into DuckDB + S3", async ({
    fj: _fj,
    e2eUser,
    page,
  }) => {
    test.setTimeout(360_000);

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

    // 2. Configure AI Gateway secrets in Forgejo Actions when running live workstation/Spark models
    const liveModels =
      process.env.AI_GATEWAY_URL && process.env.AI_GATEWAY_TOKEN
        ? resolveEvalModels().filter((m) => m.kind === "gateway")
        : [];
    const useLive = liveModels.length > 0;

    await setRepoSecret({
      baseUrl: auth.url,
      token: auth.token,
      owner: wiki.owner,
      repo: wiki.name,
      name: "AI_GATEWAY_URL",
      value: useLive ? process.env.AI_GATEWAY_URL : undefined,
    });
    await setRepoSecret({
      baseUrl: auth.url,
      token: auth.token,
      owner: wiki.owner,
      repo: wiki.name,
      name: "AI_GATEWAY_TOKEN",
      value: useLive ? process.env.AI_GATEWAY_TOKEN : undefined,
    });

    const dispatchModelIds = useLive
      ? liveModels.map((m) => m.id)
      : ["model-a", "model-b"];
    const publicModelIds = dispatchModelIds.map(publicModelName);

    // 3. Anchor the eval to a monotonic Forgejo issue -> EV-NNNN
    const issue = await createTrackingIssue({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      title: `eval: Map-reduce ${skillName} ablation across ${publicModelIds.join(", ")}`,
      body: "Issue-anchored eval orchestrated via Forgejo Actions UI (map-reduce.yaml) -> ground-truth Action ATIF-v1.8 -> RustFS -> DuckDB ablation_lift().",
    });
    const evalId = `EV-${String(issue.number).padStart(4, "0")}`;

    // 4. Orchestrate map-reduce.yaml through the Forgejo Actions Web UI
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/${wiki.owner}/${wiki.name}/actions?workflow=map-reduce.yaml`, {
      waitUntil: "domcontentloaded",
    });

    // Snapshot existing run links so we detect the newly created run unambiguously
    const beforeHrefs = new Set(
      await page
        .locator('a[href*="/actions/runs/"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute("href") ?? ""))
    );

    const runWorkflowBtn = page.getByRole("button", { name: /Run workflow/i }).first();
    await expect(runWorkflowBtn).toBeVisible({ timeout: 15_000 });
    await runWorkflowBtn.click({ timeout: 10_000 });

    await page.getByRole("textbox", { name: /Optional same-repo issue number/i }).fill(String(issue.number), { timeout: 10_000 });
    await page.getByRole("textbox", { name: /JSON array of 1-8/i }).fill(JSON.stringify(dispatchModelIds), { timeout: 10_000 });
    await page.getByRole("textbox", { name: /Safe repo-scoped relative path/i }).fill(skillName, { timeout: 10_000 });

    // Forgejo 17 renders choice inputs as a Fomantic UI combobox dropdown
    const useCaseDropdown = page.getByRole("combobox").filter({ hasText: "persona-review" }).first();
    await expect(useCaseDropdown).toBeVisible({ timeout: 10_000 });
    await useCaseDropdown.click({ timeout: 10_000 });
    await page.locator('.menu .item, [role="option"]').filter({ hasText: "skill-ablation" }).first().click({ timeout: 10_000 });

    await page.getByRole("button", { name: "Run workflow", exact: true }).last().click({ timeout: 10_000 });

    // 5. Wait for the new workflow run link to appear in the Forgejo Actions UI and open it
    let runHref = "";
    await expect
      .poll(
        async () => {
          await page.goto(`/${wiki.owner}/${wiki.name}/actions?workflow=map-reduce.yaml`, {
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

    // 6. Validate in Forgejo Actions UI that plan, all Map (<model>) cells, and reduce jobs are created
    await expect(page.locator("body")).toContainText("Plan: Validate Schema & Freeze Expected Cells", {
      timeout: 30_000,
    });

    // Wait for the runner to finish all map + reduce jobs and write conclusion.json
    let runnerArtifacts: ReturnType<typeof readRunnerAttemptArtifacts> = null;
    await expect
      .poll(
        async () => {
          runnerArtifacts = readRunnerAttemptArtifacts(evalId);
          return runnerArtifacts !== null;
        },
        { timeout: 240_000, intervals: [2000, 3000, 5000] }
      )
      .toBe(true);

    // Reload the Forgejo Actions run page and verify every expected job is rendered in the UI
    await page.goto(runHref, { waitUntil: "domcontentloaded" });
    await expect(page.locator("body")).toContainText("Plan: Validate Schema & Freeze Expected Cells", {
      timeout: 15_000,
    });
    for (const modelId of dispatchModelIds) {
      await expect(page.locator("body")).toContainText(`Map (${modelId})`, { timeout: 15_000 });
    }
    await expect(page.locator("body")).toContainText("Reduce: Fail-Closed Conclusion", { timeout: 15_000 });

    if (process.env.CAPTURE_ACTIONS_SCREENSHOT === "1") {
      const actionsShot = path.join(REPO_ROOT, "docs", "assets", "readme", "forgejo-map-reduce-actions.png");
      fs.mkdirSync(path.dirname(actionsShot), { recursive: true });
      await page.screenshot({ path: actionsShot, fullPage: false });
    }

    // 7. Validate EVERY ground-truth ATIF-v1.8 emitted by the Action map jobs and upload to RustFS
    expect(runnerArtifacts).not.toBeNull();
    const { attemptKey, conclusion, atifFiles } = runnerArtifacts!;
    expect(conclusion.verdict).toBe("APPROVE");
    expect(conclusion.found).toBe(dispatchModelIds.length);
    expect(atifFiles).toHaveLength(dispatchModelIds.length * 2);

    const evalS3Base = `pages/${wiki.owner}/${wiki.name}/evals/${evalId}`;
    for (const item of atifFiles) {
      const errors = validateAtifLeaf(item.doc);
      expect(errors, `Action ATIF ${item.filename} failed validation: ${errors.join("; ")}`).toEqual([]);

      const extra = (item.doc.extra ?? {}) as Record<string, unknown>;
      const arm = String(extra.ablation_arm ?? "unknown");
      const agent = (item.doc.agent ?? {}) as Record<string, unknown>;
      const modelSlug = slugifyModel(String(agent.model_name ?? item.filename));
      const key = `${evalS3Base}/runs/${attemptKey}/${modelSlug}/${arm}/atif.json`;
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
    }

    // 8. Run reusable DuckDB ablation_lift() macro over Action-emitted S3 ATIFs -> EV-NNNN.json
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

    expect(grainRows).toHaveLength(publicModelIds.length);
    if (!useLive) {
      expect(grainRows.some((r) => r.ablation_lift_pp === 100)).toBe(true);
    }

    // 9. Publish meta.json and standardized examples/eval-report/index.html untouched to RustFS
    const metaPayload = {
      eval_id: evalId,
      mode: useLive ? "live" : "fixture",
      title: useLive
        ? "Foundry Skill Eval: Async Research Delegation"
        : "Sample Eval Report: Async Research Delegation",
      subtitle: useLive
        ? `Live Forgejo Actions map-reduce DAG (${attemptKey}) comparing without vs. with ${skillName}.`
        : `Offline Forgejo Actions map-reduce DAG (${attemptKey}) demonstrating ATIF-v1.8 -> RustFS -> DuckDB ablation_lift() -> static S3 report.`,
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

    // 10. Verify standardized index.html fetches EV-NNNN.json from S3 and renders cleanly
    await page.setViewportSize({ width: 1020, height: 760 });
    const reviewUrl = `${RUSTFS_ENDPOINT}/${RUSTFS_BUCKET}/${reviewKey}?data=${encodeURIComponent(jsonFile)}`;
    const res = await page.goto(reviewUrl, { waitUntil: "networkidle" });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#mode-pill")).toContainText(evalId);
    await expect(page.locator("#recall-question")).toContainText("Run a deep-research study");
    for (const modelId of publicModelIds) {
      await expect(page.locator("#grain-features")).toContainText(modelId);
    }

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
      // Clear stale ATIFs before writing fresh Action-emitted ones
      for (const old of fs.readdirSync(atifDir)) {
        if (old.endsWith(".atif.json")) fs.unlinkSync(path.join(atifDir, old));
      }
      for (const item of atifFiles) {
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
  });
});
