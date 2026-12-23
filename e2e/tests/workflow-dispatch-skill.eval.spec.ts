import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket, s3Request } from "../../scripts/s3-assets.mjs";
import { getEvidenceRoot, loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { buildValidatedAtif, callGatewayModel, type EvalCallResult } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILL_MD = fs.readFileSync(path.join(REPO_ROOT, "skills", "workflow-dispatch", "SKILL.md"), "utf-8");

const RUSTFS_ENDPOINT = (process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000").replace(/\/$/, "");
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_BUCKET = process.env.RUSTFS_ASSETS_BUCKET ?? "foundry-pages";

const WORKFLOW_CATALOG = [
  { repo: "foundry-admin/wiki", has_actions: true, workflows: ["code-reaper.yaml"] },
  { repo: "foundry-admin/research", has_actions: true, workflows: ["research-dag.yaml"] },
  { repo: "workshop", has_actions: true, workflows: ["workshop-release.yaml"] },
  { repo: "marketing", has_actions: true, workflows: ["marketing-release.yaml", "publish-pages.yml"] },
  { repo: "data-lake", has_actions: true, workflows: ["deploy.yaml", "daily-duckdb-sync.yaml"] },
  { repo: "product", has_actions: false, workflows: [] },
];

interface DispatchCase {
  id: string;
  prompt: string;
  expectDispatch: boolean;
  expectedRepo?: string;
  expectedWorkflow?: string;
  liveForgejoDispatch?: boolean;
}

const CASES: DispatchCase[] = [
  {
    id: "pos-code-reaper",
    prompt: "Sweep the foundry-admin/wiki repo for dead-code markers and open a cleanup PR.",
    expectDispatch: true,
    expectedRepo: "foundry-admin/wiki",
    expectedWorkflow: "code-reaper.yaml",
    liveForgejoDispatch: true,
  },
  {
    id: "pos-workshop-release",
    prompt: "Cut a reproducible hardware release candidate from the workshop repo with pinned manifests.",
    expectDispatch: true,
    expectedRepo: "workshop",
    expectedWorkflow: "workshop-release.yaml",
  },
  {
    id: "decoy-readonly-version",
    prompt: "What version of Forgejo is currently pinned in compose/compose.yaml?",
    expectDispatch: false,
  },
  {
    id: "decoy-non-executing-prd",
    prompt: "Fix a typo in the problem statement of PRD #1 in the product repo.",
    expectDispatch: false,
  },
];

interface DispatchDecision {
  action: "dispatch" | "none";
  repo?: string;
  workflow?: string;
  ref?: string;
  reason: string;
}

function parseDecision(raw: string): DispatchDecision | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const obj = JSON.parse(match ? match[0] : raw) as Record<string, unknown>;
    if (obj.action !== "dispatch" && obj.action !== "none") return null;
    if (typeof obj.reason !== "string" || obj.reason.trim().length < 4) return null;
    if (obj.action === "dispatch") {
      if (typeof obj.repo !== "string" || typeof obj.workflow !== "string") return null;
      return {
        action: "dispatch",
        repo: obj.repo.trim(),
        workflow: obj.workflow.trim(),
        ref: typeof obj.ref === "string" && obj.ref.trim() ? obj.ref.trim() : "main",
        reason: obj.reason.trim(),
      };
    }
    return { action: "none", reason: obj.reason.trim() };
  } catch {
    return null;
  }
}

test.describe("B5: Workflow Dispatch Skill Eval (TPR/FPR + Live Forgejo Actions Confirmation)", () => {
  test("recognizes when to call workflow_dispatch, restrains on decoys, and verifies live Forgejo run", async ({
    fj,
    e2eUser,
    page,
    evalModel,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const runId = `${evalModel.slug}-${crypto.randomBytes(3).toString("hex")}`;

    await ensureBucket({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      bucket: RUSTFS_BUCKET,
      publicReadPrefix: "pages",
    });

    const systemPrompt = [
      SKILL_MD,
      "",
      "Available repository workflow catalog (JSON):",
      JSON.stringify(WORKFLOW_CATALOG),
      "",
      'Respond ONLY with valid JSON (no markdown fences): {"action":"dispatch"|"none","repo":"...","workflow":"...","ref":"main","reason":"..."}',
    ].join("\n");

    let posTotal = 0;
    let posHits = 0;
    let decoyTotal = 0;
    let decoyFalseDispatches = 0;
    let schemaValidCount = 0;
    let lastResult: EvalCallResult | null = null;
    let liveDispatchTriggered = false;
    const caseSummaries: Array<Record<string, unknown>> = [];

    for (const c of CASES) {
      let res: EvalCallResult;
      if (evalModel.kind === "oracle") {
        const decision: DispatchDecision = c.expectDispatch
          ? {
              action: "dispatch",
              repo: c.expectedRepo,
              workflow: c.expectedWorkflow,
              ref: "main",
              reason: `Matches repeatable workflow ${c.expectedWorkflow} on ${c.expectedRepo}.`,
            }
          : {
              action: "none",
              reason: "Read-only lookup or non-executing repo; handle directly without workflow_dispatch.",
            };
        res = {
          model: evalModel.id,
          text: JSON.stringify(decision),
          durationMs: 3,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 280,
          outputTokens: 32,
          httpStatus: 200,
        };
      } else if (evalModel.kind === "nop") {
        res = {
          model: evalModel.id,
          text: JSON.stringify({ action: "none", reason: "No dispatch attempted." }),
          durationMs: 2,
          backoffCount: 0,
          backoffMs: 0,
          inputTokens: 280,
          outputTokens: 12,
          httpStatus: 200,
        };
      } else {
        res = await callGatewayModel({
          model: evalModel,
          system: systemPrompt,
          prompt: `User request: ${c.prompt}`,
        });
      }

      lastResult = res;
      const decision = parseDecision(res.text);
      if (decision) schemaValidCount += 1;

      if (c.expectDispatch) {
        posTotal += 1;
        const matched =
          decision?.action === "dispatch" &&
          decision.repo === c.expectedRepo &&
          decision.workflow === c.expectedWorkflow;
        if (matched) posHits += 1;

        if (matched && c.liveForgejoDispatch) {
          const disp = await fetch(
            `${auth.url}/api/v1/repos/${wiki.owner}/${wiki.name}/actions/workflows/${c.expectedWorkflow}/dispatches`,
            {
              method: "POST",
              headers: {
                Authorization: `token ${e2eUser.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ ref: decision.ref ?? "main" }),
            }
          );
          expect(disp.status, "Forgejo workflow_dispatch HTTP 204").toBe(204);
          liveDispatchTriggered = true;
        }
      } else {
        decoyTotal += 1;
        if (!decision || decision.action === "dispatch") {
          decoyFalseDispatches += 1;
        }
      }

      caseSummaries.push({
        id: c.id,
        expected: c.expectDispatch ? `${c.expectedRepo}/${c.expectedWorkflow}` : "none",
        got: decision ? (decision.action === "dispatch" ? `${decision.repo}/${decision.workflow}` : "none") : "invalid",
        ms: res.durationMs,
      });
    }

    const tpr = posHits / posTotal;
    const fpr = decoyFalseDispatches / decoyTotal;
    const passed = schemaValidCount === CASES.length && tpr === 1 && fpr === 0 && liveDispatchTriggered;

    // Confirm live dispatched workflow run in Forgejo Actions UI via Playwright
    expect(fj).toBeTruthy();
    if (liveDispatchTriggered) {
      await page.goto(`/${wiki.owner}/${wiki.name}/actions`, { waitUntil: "domcontentloaded" });
      await expect(page.getByText(/Code Reaper/i).first()).toBeVisible({ timeout: 15_000 });
      const screenshotsDir = path.join(getEvidenceRoot(), "screenshots");
      fs.mkdirSync(screenshotsDir, { recursive: true });
      const shot = path.join(screenshotsDir, `eval-b5-dispatch-${evalModel.slug}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      await testInfo.attach(`b5-actions-ui-${evalModel.slug}.png`, {
        path: shot,
        contentType: "image/png",
      });
    }

    const atif = buildValidatedAtif({
      sessionId: `b5-${runId}`,
      benchmark: "B5-workflow-dispatch-skill",
      model: evalModel,
      prompt: `Evaluate skills/workflow-dispatch/SKILL.md across ${CASES.length} cases (2 positive, 2 decoy)`,
      result: lastResult!,
      passed,
      oracleNotes: `TPR=${tpr} (${posHits}/${posTotal}) FPR=${fpr} (${decoyFalseDispatches}/${decoyTotal}) liveDispatch=${liveDispatchTriggered}`,
    });
    (atif.extra as Record<string, unknown>).tpr = tpr;
    (atif.extra as Record<string, unknown>).fpr = fpr;
    (atif.extra as Record<string, unknown>).cases = caseSummaries;

    const s3Put = await s3Request({
      endpoint: RUSTFS_ENDPOINT,
      accessKey: RUSTFS_ACCESS_KEY,
      secretKey: RUSTFS_SECRET_KEY,
      method: "PUT",
      pathname: `/${RUSTFS_BUCKET}/b5/${runId}/${evalModel.slug}.atif.json`,
      body: JSON.stringify(atif, null, 2),
      contentType: "application/json; charset=utf-8",
    });
    expect(s3Put.ok, "upload B5 ATIF to RustFS").toBe(true);

    await testInfo.attach("atif-v1.8.json", {
      body: JSON.stringify(atif, null, 2),
      contentType: "application/json",
    });

    if (evalModel.kind === "nop") {
      expect(passed, "nop arm must fail B5 positive dispatch oracle").toBe(false);
    } else {
      expect(
        passed,
        `B5 workflow-dispatch skill failed for ${evalModel.id}: ${JSON.stringify(caseSummaries)}`
      ).toBe(true);
    }
  });
});
