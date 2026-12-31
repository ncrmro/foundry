import crypto from "node:crypto";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const spec = loadRepoSpec("research");

const DEFAULT_PROMPT =
  "Should we adopt DuckDB httpfs over RustFS for CI telemetry instead of running a separate time-series database?";

interface AdversarialResponse {
  schema_version: string;
  run_id: string;
  prompt: string;
  verdict: string;
  risk_count: number;
  models: {
    proposer: string;
    critic: string;
    judge: string;
  };
  draft_response: string;
  critique_response: string;
  final_response: string;
  started_at: string;
  completed_at: string;
  driver: string;
}

test.describe(`${spec.owner}/${spec.name} adversarial prompt workflow_dispatch`, () => {
  test.use({ e2eRepos: ["research"] });

  test("dispatches arbitrary prompt via workflow_dispatch and reads adversarial response in Playwright", async ({
    fj,
    e2eUser,
    page,
  }, testInfo) => {
    test.setTimeout(180_000);

    const auth = loadAuthEnv();
    const prompt = (process.env.ADVERSARIAL_PROMPT ?? DEFAULT_PROMPT).trim();
    const proposerModel = process.env.PROPOSER_MODEL ?? "deterministic-proposer";
    const criticModel = process.env.CRITIC_MODEL ?? "deterministic-critic";
    const judgeModel = process.env.JUDGE_MODEL ?? "deterministic-judge";
    const runId =
      process.env.ADVERSARIAL_RUN_ID?.trim() ||
      `adv-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    const repoApi = `${auth.url}/api/v1/repos/${spec.owner}/${spec.name}`;
    const apiHeaders = {
      Accept: "application/json",
      Authorization: `token ${e2eUser.token}`,
      "Content-Type": "application/json",
    };

    // 1. Trigger workflow_dispatch with the arbitrary prompt
    await test.step("dispatch.workflow", async () => {
      const resp = await fetch(
        `${repoApi}/actions/workflows/adversarial-prompt-review.yaml/dispatches`,
        {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({
            ref: spec.default_branch,
            inputs: {
              prompt,
              run_id: runId,
              proposer_model: proposerModel,
              critic_model: criticModel,
              judge_model: judgeModel,
            },
          }),
        }
      );
      expect(resp.status, `workflow_dispatch failed: ${await resp.text()}`).toBe(204);
    });

    // 2. Poll Forgejo for the bot-opened PR matching `[Adversarial] <runId>`
    let prNumber = 0;
    let prHeadBranch = "";
    await test.step("wait.adversarial-pr", async () => {
      await expect
        .poll(
          async () => {
            const r = await fetch(`${repoApi}/pulls?state=open&limit=50`, { headers: apiHeaders });
            if (!r.ok) return null;
            const pulls = (await r.json()) as Array<{
              number: number;
              title: string;
              head?: { ref?: string };
            }>;
            const found = pulls.find((p) => p.title.includes(runId));
            if (found) {
              prNumber = found.number;
              prHeadBranch = found.head?.ref ?? `adversarial/${runId}`;
              return found.number;
            }
            return null;
          },
          { timeout: 120_000, intervals: [2_000, 3_000, 5_000] }
        )
        .not.toBeNull();
    });

    // 3. Open the PR in Playwright and read the rendered adversarial response from the DOM
    let domResponseText = "";
    await test.step("playwright.read-pr-response", async () => {
      await page.goto(`/${spec.owner}/${spec.name}/pulls/${prNumber}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page.getByRole("heading", { name: new RegExp(runId) }).first()).toBeVisible({
        timeout: 15_000,
      });

      const prBody = page.locator(".comment-body .render-content").first();
      await expect(prBody).toBeVisible();
      await expect(prBody).toContainText("Stage 1: Proposer Draft");
      await expect(prBody).toContainText("Stage 2: Adversarial Critique");
      await expect(prBody).toContainText("Stage 3: Adjudicated Response");
      domResponseText = (await prBody.innerText()).trim();

      const shotPath = testInfo.outputPath(`adversarial-pr-${prNumber}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await testInfo.attach("adversarial-pr-screenshot", {
        path: shotPath,
        contentType: "image/png",
      });
    });

    // 4. Fetch & validate structured response.json, ATIF-v1.8, and eval-dag-v1 from the PR branch
    let parsedResponse!: AdversarialResponse;
    await test.step("verify.artifacts-and-response", async () => {
      const branchPath = prHeadBranch.split("/").map(encodeURIComponent).join("/");
      const rawBase = `${auth.url}/${spec.owner}/${spec.name}/raw/branch/${branchPath}/reviews/${encodeURIComponent(runId)}`;

      const [respRes, atifRes, dagRes] = await Promise.all([
        fetch(`${rawBase}/response.json`, { headers: apiHeaders }),
        fetch(`${rawBase}/atif.json`, { headers: apiHeaders }),
        fetch(`${rawBase}/dag.json`, { headers: apiHeaders }),
      ]);
      expect(respRes.status).toBe(200);
      expect(atifRes.status).toBe(200);
      expect(dagRes.status).toBe(200);

      parsedResponse = (await respRes.json()) as AdversarialResponse;
      const atifDoc = (await atifRes.json()) as Record<string, unknown>;
      const dagDoc = (await dagRes.json()) as Record<string, unknown>;

      expect(parsedResponse.schema_version).toBe("adversarial-response-v1");
      expect(parsedResponse.run_id).toBe(runId);
      expect(parsedResponse.draft_response.length).toBeGreaterThan(20);
      expect(parsedResponse.critique_response.length).toBeGreaterThan(20);
      expect(parsedResponse.final_response.length).toBeGreaterThan(20);
      expect(domResponseText).toContain(parsedResponse.final_response);

      expect(validateAtifLeaf(atifDoc)).toEqual([]);
      expect(validateDagV1(dagDoc)).toEqual([]);

      await testInfo.attach("adversarial-response.json", {
        body: JSON.stringify(
          { pr_number: prNumber, pr_url: `${auth.url}/${spec.owner}/${spec.name}/pulls/${prNumber}`, ...parsedResponse },
          null,
          2
        ),
        contentType: "application/json",
      });

      console.log(
        JSON.stringify(
          {
            run_id: parsedResponse.run_id,
            pr_url: `${auth.url}/${spec.owner}/${spec.name}/pulls/${prNumber}`,
            verdict: parsedResponse.verdict,
            models: parsedResponse.models,
            prompt: parsedResponse.prompt,
            draft_response: parsedResponse.draft_response,
            critique_response: parsedResponse.critique_response,
            final_response: parsedResponse.final_response,
          },
          null,
          2
        )
      );
    });

    // 5. Confirm Actions tab records the workflow run
    await fj.verifyActions(spec);
  });
});
