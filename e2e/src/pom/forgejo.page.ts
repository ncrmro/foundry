import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { validateAtifLeaf, validateDagV1 } from "../../../scripts/validate-atif.mjs";
import { evidenceEnabled, getEvidenceRoot, type RepoSpec } from "../env.js";

export interface IssueSubmission {
  templateName: string;
  templateFile?: string;
  title: string;
  fields: Record<string, string>;
  dropdowns?: Record<string, string>;
  expectedBodySnippets: string[];
}

export interface CreatedIssue {
  url: string;
  number: number;
}

export interface BotPullRequest {
  number: number;
  branch: string;
  url: string;
}

/**
 * Page Object Model for Forgejo (`fj`).
 * Every shared workflow is wrapped in a boxed `test.step("<domain.key>", ..., { box: true })`
 * and attaches milestone screenshots & ATIF/DAG artifacts natively via `testInfo.attach()`.
 */
export class ForgejoPage {
  constructor(
    readonly page: Page,
    readonly testInfo: TestInfo,
    readonly loggedInUser: string
  ) {}

  private async attachStepScreenshot(name: string): Promise<void> {
    if (!evidenceEnabled) return;
    const dir = path.join(getEvidenceRoot(), "screenshots");
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    await this.page.screenshot({ path: filePath, fullPage: true });
    await this.testInfo.attach(name, {
      path: filePath,
      contentType: "image/png",
    });
  }

  async login(username: string, password: string, storageStatePath?: string): Promise<void> {
    await test.step(
      "auth.login",
      async () => {
        const res = await this.page.goto("/user/login", { waitUntil: "domcontentloaded" });
        expect(res?.status()).toBe(200);
        await this.page.locator('input[name="user_name"]').fill(username);
        await this.page.locator('input[name="password"]').fill(password);
        await Promise.all([
          this.page.waitForURL((u) => !u.pathname.startsWith("/user/login")),
          this.page.getByRole("button", { name: /sign in/i }).click(),
        ]);
        await expect(
          this.page
            .getByRole("navigation", { name: "Navigation bar" })
            .getByRole("img", { name: username })
        ).toBeVisible();
        if (storageStatePath) {
          await this.page.context().storageState({ path: storageStatePath });
        }
      },
      { box: true }
    );
  }

  async verifyRunnerOnline(runnerName: string): Promise<void> {
    await test.step(
      "stack.runner-online",
      async () => {
        const res = await this.page.goto("/admin/actions/runners", {
          waitUntil: "domcontentloaded",
        });
        expect(res?.status()).toBe(200);
        const row = this.page.locator("tr").filter({ hasText: runnerName }).first();
        await expect(row).toBeVisible();
        await expect(row).toContainText(/Idle|Active/i);
      },
      { box: true }
    );
  }

  async verifyRepo(spec: RepoSpec): Promise<void> {
    await test.step(
      "repo.verify",
      async () => {
        const res = await this.page.goto(`/${spec.owner}/${spec.name}`, {
          waitUntil: "domcontentloaded",
        });
        expect(res?.status()).toBe(200);
        expect(this.page.url()).not.toContain("/user/login");

        await expect(
          this.page
            .getByRole("navigation", { name: "Navigation bar" })
            .getByRole("img", { name: this.loggedInUser })
        ).toBeVisible();
        await expect(this.page).toHaveTitle(new RegExp(`${spec.owner}/${spec.name}`, "i"));
        await expect(this.page.locator("body")).toContainText(spec.description);
        await expect(
          this.page.locator(".branch-dropdown-button, .repo-button-row").first()
        ).toContainText(spec.default_branch);
        await expect(
          this.page.locator(`a[href="/${spec.owner}/${spec.name}/actions"]`).first()
        ).toBeVisible();

        await this.attachStepScreenshot("01-repo-overview.png");
      },
      { box: true }
    );
  }

  async verifyCodeowners(spec: RepoSpec): Promise<void> {
    await test.step(
      "codeowners.verify",
      async () => {
        const res = await this.page.goto(
          `/${spec.owner}/${spec.name}/src/branch/${spec.default_branch}/CODEOWNERS`,
          { waitUntil: "domcontentloaded" }
        );
        expect(res?.status()).toBe(200);
        const fileView = this.page.locator(".file-view, .code-view, body").first();
        for (const line of spec.files["CODEOWNERS"].trim().split("\n")) {
          await expect(fileView).toContainText(line);
        }
        await this.attachStepScreenshot("02-codeowners.png");
      },
      { box: true }
    );
  }

  async verifyBranchProtection(spec: RepoSpec): Promise<void> {
    await test.step(
      "branch-protection.verify",
      async () => {
        const branch = spec.branch_protection.branch_name;
        const res = await this.page.goto(
          `/${spec.owner}/${spec.name}/settings/branches/edit?rule_name=${encodeURIComponent(branch)}`,
          { waitUntil: "domcontentloaded" }
        );
        expect(res?.status()).toBe(200);
        await expect(this.page.locator('input[name="required_approvals"]')).toHaveValue(
          String(spec.branch_protection.required_approvals)
        );
        await expect(this.page.locator('input[name="dismiss_stale_approvals"]')).toBeChecked();
        await expect(this.page.locator('input[name="block_on_rejected_reviews"]')).toBeChecked();
        await expect(this.page.locator('input[name="block_on_outdated_branch"]')).toBeChecked();
        await this.attachStepScreenshot("03-branch-protection.png");
      },
      { box: true }
    );
  }

  async completeIssueFromTemplate(
    spec: RepoSpec,
    submission: IssueSubmission
  ): Promise<CreatedIssue> {
    await test.step(
      "issue.open-template",
      async () => {
        const res = await this.page.goto(`/${spec.owner}/${spec.name}/issues/new/choose`, {
          waitUntil: "domcontentloaded",
        });
        expect(res?.status()).toBe(200);
        await this.attachStepScreenshot("04-issue-template-chooser.png");

        await expect(this.page.locator("body")).toContainText(submission.templateName);
        const selector = submission.templateFile
          ? `a[href*="template="][href*="${submission.templateFile}"]`
          : 'a[href*="template="]';
        await this.page.locator(selector).first().click();
        await this.page.waitForLoadState("domcontentloaded");
        await expect(this.page.locator('input[name="title"]')).toBeVisible();
      },
      { box: true }
    );

    return test.step(
      "issue.fill-and-submit",
      async () => {
        await this.page.locator('input[name="title"]').fill(submission.title);

        for (const [fieldId, value] of Object.entries(submission.fields)) {
          await this.page
            .locator(`input[name="form-field-${fieldId}"], textarea[name="form-field-${fieldId}"]`)
            .fill(value);
        }

        for (const [fieldId, optionText] of Object.entries(submission.dropdowns ?? {})) {
          const dropdown = this.page
            .locator(`.ui.dropdown:has([name="form-field-${fieldId}"])`)
            .first();
          await dropdown.click();
          await dropdown.locator(".menu .item", { hasText: optionText }).first().click();
        }

        await this.attachStepScreenshot("05-issue-template-filled.png");

        await Promise.all([
          this.page.waitForURL(/\/issues\/\d+/),
          this.page.getByRole("button", { name: /^create issue$/i }).click(),
        ]);
        await this.page.waitForLoadState("domcontentloaded");

        await expect(this.page.locator("body")).toContainText(submission.title);
        for (const snippet of submission.expectedBodySnippets) {
          await expect(this.page.locator("body")).toContainText(snippet);
        }

        await this.attachStepScreenshot("06-issue-created.png");
        const url = this.page.url();
        const match = url.match(/\/issues\/(\d+)/);
        if (!match) throw new Error(`Unable to parse issue number from ${url}`);
        return { url, number: Number(match[1]) };
      },
      { box: true }
    );
  }

  async verifyActions(spec: RepoSpec): Promise<void> {
    await test.step(
      "actions.verify",
      async () => {
        const res = await this.page.goto(`/${spec.owner}/${spec.name}/actions`, {
          waitUntil: "domcontentloaded",
        });
        expect(res?.status()).toBe(200);
        await expect(this.page).toHaveURL(new RegExp(`/${spec.owner}/${spec.name}/actions`));
        await this.attachStepScreenshot("07-actions.png");
      },
      { box: true }
    );
  }

  /**
   * Waits for the Forgejo Actions DAG triggered by `issueNumber` to:
   *   1. Open a Draft PR (`WIP:`) as `foundry-bot` and link it on the source Issue
   *   2. Push final evidence + ATIF-v1.8, undraft the PR, and post `foundry-bot`'s Audit Summary
   *   3. Receive an independent `APPROVED` PR review from `foundry-reviewer`
   * Then verifies both the Issue timeline and the PR timeline in the Forgejo UI.
   */
  async waitForBotPullRequest(
    spec: RepoSpec,
    issueNumber: number,
    flow: "deep-research" | "contemporary-research"
  ): Promise<BotPullRequest> {
    return test.step(
      "foundry.wait-bot-pr",
      async () => {
        const expectedBranch = `research/rq-${issueNumber}-${flow}`;
        let prNumber = 0;

        await expect
          .poll(
            async () => {
              const resp = await this.page.request.get(
                `/api/v1/repos/${spec.owner}/${spec.name}/pulls?state=open`
              );
              if (!resp.ok()) return 0;
              const pulls = (await resp.json()) as Array<{
                number: number;
                title?: string;
                head?: { ref?: string };
                user?: { login?: string };
              }>;
              const match = pulls.find(
                (p) =>
                  p.head?.ref === expectedBranch &&
                  p.user?.login === "foundry-bot" &&
                  !p.title?.startsWith("WIP:")
              );
              if (!match) return 0;

              const [commentsResp, reviewsResp] = await Promise.all([
                this.page.request.get(
                  `/api/v1/repos/${spec.owner}/${spec.name}/issues/${match.number}/comments`
                ),
                this.page.request.get(
                  `/api/v1/repos/${spec.owner}/${spec.name}/pulls/${match.number}/reviews`
                ),
              ]);
              if (!commentsResp.ok() || !reviewsResp.ok()) return 0;

              const comments = (await commentsResp.json()) as Array<{
                user?: { login?: string };
                body?: string;
              }>;
              const reviews = (await reviewsResp.json()) as Array<{
                user?: { login?: string };
                state?: string;
                body?: string;
              }>;

              const hasBotSummary = comments.some(
                (c) =>
                  c.user?.login === "foundry-bot" &&
                  c.body?.includes("Foundry Audit Summary") &&
                  c.body?.includes(flow)
              );
              const hasReviewerApproval = reviews.some(
                (r) =>
                  r.user?.login === "foundry-reviewer" &&
                  r.state === "APPROVED" &&
                  r.body?.includes("Foundry Automated Review")
              );

              if (hasBotSummary && hasReviewerApproval) {
                prNumber = match.number;
                return prNumber;
              }
              return 0;
            },
            {
              message: `Waiting for undrafted foundry-bot PR + foundry-reviewer APPROVED review on ${expectedBranch}`,
              timeout: 60_000,
              intervals: [1000, 1500, 2000],
            }
          )
          .toBeGreaterThan(0);

        // 1. Verify the Issue page shows foundry-bot's Draft PR link comment
        const issueRes = await this.page.goto(
          `/${spec.owner}/${spec.name}/issues/${issueNumber}`,
          { waitUntil: "domcontentloaded" }
        );
        expect(issueRes?.status()).toBe(200);
        const issueBody = this.page.locator("body");
        await expect(issueBody).toContainText("foundry-bot");
        await expect(issueBody).toContainText(`Opened Draft PR #${prNumber}`);
        await this.attachStepScreenshot(`08-issue-bot-link-${flow}.png`);

        // 2. Verify the undrafted PR shows foundry-bot summary + foundry-reviewer APPROVED review
        const url = `/${spec.owner}/${spec.name}/pulls/${prNumber}`;
        const res = await this.page.goto(url, { waitUntil: "domcontentloaded" });
        expect(res?.status()).toBe(200);

        const body = this.page.locator("body");
        await expect(body).toContainText("foundry-bot");
        await expect(body).toContainText("Foundry Audit Summary");
        await expect(body).toContainText("foundry-reviewer");
        await expect(body).toContainText("Foundry Automated Review");
        await expect(body).toContainText(/approved these changes/i);
        await expect(body).toContainText(flow);
        await expect(body).toContainText("ATIF-v1.8");
        await expect(body).toContainText("eval-dag-v1");
        await expect(body).toContainText(`Closes #${issueNumber}`);
        await expect(this.page.locator("h1")).not.toContainText("WIP:");
        await this.attachStepScreenshot(`09-pr-reviewed-${flow}.png`);

        return { number: prNumber, branch: expectedBranch, url: this.page.url() };
      },
      { box: true }
    );
  }

  /**
   * Fetches `dag.json` and `evidence/atif.json` from the PR branch, validates both against
   * the strict `eval-dag-v1` and `ATIF-v1.8` contracts, and attaches them to the evidence bundle.
   */
  async verifyAtifAndDagArtifacts(
    spec: RepoSpec,
    pr: BotPullRequest,
    issueNumber: number,
    flow: "deep-research" | "contemporary-research",
    expected: { stages: number; steps: number }
  ): Promise<void> {
    await test.step(
      "foundry.verify-atif",
      async () => {
        const rqPad = String(issueNumber).padStart(4, "0");
        const evalId = `RQ-${rqPad}-${flow}`;
        const base = `/${spec.owner}/${spec.name}/raw/branch/${pr.branch}/questions/${evalId}`;

        const [dagResp, atifResp] = await Promise.all([
          this.page.request.get(`${base}/dag.json`),
          this.page.request.get(`${base}/evidence/atif.json`),
        ]);
        expect(dagResp.status()).toBe(200);
        expect(atifResp.status()).toBe(200);

        const dagRaw = await dagResp.text();
        const atifRaw = await atifResp.text();
        const dag = JSON.parse(dagRaw) as { stages: unknown[]; eval_id: string };
        const atif = JSON.parse(atifRaw) as {
          steps: unknown[];
          extra?: { foundry?: { actor?: string; reviewer?: string; flow?: string } };
        };

        expect(validateDagV1(dag)).toEqual([]);
        expect(validateAtifLeaf(atif)).toEqual([]);
        expect(dag.eval_id).toBe(evalId);
        expect(dag.stages).toHaveLength(expected.stages);
        expect(atif.steps).toHaveLength(expected.steps);
        expect(atif.extra?.foundry?.actor).toBe("foundry-bot");
        expect(atif.extra?.foundry?.reviewer).toBe("foundry-reviewer");
        expect(atif.extra?.foundry?.flow).toBe(flow);

        await this.testInfo.attach(`dag-${evalId}.json`, {
          body: dagRaw,
          contentType: "application/json",
        });
        await this.testInfo.attach(`atif-${evalId}.json`, {
          body: atifRaw,
          contentType: "application/json",
        });
      },
      { box: true }
    );
  }

  /**
   * Pure human audit & merge step: after `foundry-reviewer` has approved the PR,
   * `foundry-admin` merges the PR into `main` and verifies the linked Issue auto-closes.
   */
  async mergePullRequestAsHuman(
    spec: RepoSpec,
    pr: BotPullRequest,
    issueNumber: number,
    flow: "deep-research" | "contemporary-research"
  ): Promise<void> {
    await test.step(
      "foundry.human-merge",
      async () => {
        const res = await this.page.goto(`/${spec.owner}/${spec.name}/pulls/${pr.number}`, {
          waitUntil: "domcontentloaded",
        });
        expect(res?.status()).toBe(200);

        const mergeBtn = this.page
          .locator("button.merge-button, button:has-text('Create merge commit')")
          .first();
        await expect(mergeBtn).toBeEnabled({ timeout: 15_000 });
        await mergeBtn.click();

        const confirmBtn = this.page
          .locator("form button[type='submit']:has-text('Create merge commit')")
          .first();
        await expect(confirmBtn).toBeVisible({ timeout: 5_000 });
        await confirmBtn.click();

        // Poll Forgejo API until PR is merged and linked Issue is auto-closed via `Closes #N`
        await expect
          .poll(
            async () => {
              const [prRes, issRes] = await Promise.all([
                this.page.request.get(`/api/v1/repos/${spec.owner}/${spec.name}/pulls/${pr.number}`),
                this.page.request.get(
                  `/api/v1/repos/${spec.owner}/${spec.name}/issues/${issueNumber}`
                ),
              ]);
              if (!prRes.ok() || !issRes.ok()) return false;
              const prData = (await prRes.json()) as { merged?: boolean };
              const issData = (await issRes.json()) as { state?: string };
              return prData.merged === true && issData.state === "closed";
            },
            { timeout: 15_000, intervals: [300, 500, 1000] }
          )
          .toBe(true);

        // Reload PR page to verify Merged badge in UI
        const mergedRes = await this.page.goto(`/${spec.owner}/${spec.name}/pulls/${pr.number}`, {
          waitUntil: "domcontentloaded",
        });
        expect(mergedRes?.status()).toBe(200);
        await expect(this.page.locator("body")).toContainText(/Merged/i);
        await this.attachStepScreenshot(`10-pr-merged-${flow}.png`);

        // Navigate to source Issue to verify Closed badge in UI
        const issueRes = await this.page.goto(
          `/${spec.owner}/${spec.name}/issues/${issueNumber}`,
          { waitUntil: "domcontentloaded" }
        );
        expect(issueRes?.status()).toBe(200);
        await expect(this.page.locator("body")).toContainText(/Closed/i);
        await this.attachStepScreenshot(`11-issue-closed-${flow}.png`);
      },
      { box: true }
    );
  }

  /**
   * Kicks off the scheduled `code-reaper.yaml` cronjob manually via Forgejo's browser
   * "Run workflow" dispatch UI, waits for `foundry-bot` PR + `foundry-reviewer` APPROVE,
   * validates the emitted ATIF-v1.8 report, merges as human, and verifies dead code is gone.
   */
  async dispatchCodeReaperInBrowser(
    spec: RepoSpec,
    opts: { targetDir: string; reason: string; expectedRemovedFile: string }
  ): Promise<void> {
    await test.step(
      "foundry.dispatch-reaper",
      async () => {
        const res = await this.page.goto(
          `/${spec.owner}/${spec.name}/actions?workflow=code-reaper.yaml`,
          { waitUntil: "domcontentloaded" }
        );
        expect(res?.status()).toBe(200);

        // Open Forgejo's "Run workflow" dropdown, fill dispatch inputs, and submit
        await this.page.getByRole("button", { name: /run workflow/i }).first().click();
        const targetInput = this.page.locator('input[name="inputs[target_dir]"]');
        if (await targetInput.isVisible()) {
          await targetInput.fill(opts.targetDir);
        }
        const reasonInput = this.page.locator('input[name="inputs[reason]"]');
        if (await reasonInput.isVisible()) {
          await reasonInput.fill(opts.reason);
        }
        await this.attachStepScreenshot("08-reaper-dispatch-form.png");

        await this.page
          .locator('form[action*="dispatch"] button[type="submit"], button[type="submit"]:has-text("Run workflow")')
          .first()
          .click();
        await this.page.waitForLoadState("domcontentloaded");

        // Poll for foundry-bot reaper PR + foundry-reviewer APPROVED review
        let prNumber = 0;
        let prBranch = "";
        await expect
          .poll(
            async () => {
              const prRes = await this.page.request.get(
                `/api/v1/repos/${spec.owner}/${spec.name}/pulls?state=open`
              );
              if (!prRes.ok()) return 0;
              const pulls = (await prRes.json()) as Array<{
                number: number;
                head?: { ref?: string };
                user?: { login?: string };
                body?: string;
              }>;
              const match = pulls.find(
                (p) =>
                  p.head?.ref?.startsWith("reaper/cleanup-") &&
                  p.user?.login === "foundry-bot" &&
                  p.body?.includes(opts.reason)
              );
              if (!match) return 0;

              const revRes = await this.page.request.get(
                `/api/v1/repos/${spec.owner}/${spec.name}/pulls/${match.number}/reviews`
              );
              if (!revRes.ok()) return 0;
              const reviews = (await revRes.json()) as Array<{
                user?: { login?: string };
                state?: string;
              }>;
              if (reviews.some((r) => r.user?.login === "foundry-reviewer" && r.state === "APPROVED")) {
                prNumber = match.number;
                prBranch = match.head?.ref ?? "";
                return prNumber;
              }
              return 0;
            },
            {
              message: "Waiting for Code Reaper PR by foundry-bot + APPROVED review by foundry-reviewer",
              timeout: 60_000,
              intervals: [1000, 1500, 2000],
            }
          )
          .toBeGreaterThan(0);

        const prRes = await this.page.goto(`/${spec.owner}/${spec.name}/pulls/${prNumber}`, {
          waitUntil: "domcontentloaded",
        });
        expect(prRes?.status()).toBe(200);
        const body = this.page.locator("body");
        await expect(body).toContainText("Code Reaper Cleanup");
        await expect(body).toContainText(opts.expectedRemovedFile);
        await expect(body).toContainText("foundry-reviewer");
        await expect(body).toContainText(/approved these changes/i);
        await this.attachStepScreenshot("09-reaper-pr-approved.png");

        // Validate ATIF-v1.8 report emitted by code-reaper
        const runTag = prBranch.replace("reaper/cleanup-", "reaper-");
        const atifRes = await this.page.request.get(
          `/${spec.owner}/${spec.name}/raw/branch/${prBranch}/reports/${runTag}/atif.json`
        );
        expect(atifRes.status()).toBe(200);
        const atifRaw = await atifRes.text();
        expect(validateAtifLeaf(JSON.parse(atifRaw))).toEqual([]);
        await this.testInfo.attach(`atif-${runTag}.json`, {
          body: atifRaw,
          contentType: "application/json",
        });

        // Merge as human foundry-admin and confirm dead file is gone from main
        const mergeBtn = this.page
          .locator("button.merge-button, button:has-text('Create merge commit')")
          .first();
        await expect(mergeBtn).toBeEnabled({ timeout: 15_000 });
        await mergeBtn.click();
        const confirmBtn = this.page
          .locator("form button[type='submit']:has-text('Create merge commit')")
          .first();
        await expect(confirmBtn).toBeVisible({ timeout: 5_000 });
        await confirmBtn.click();

        await expect
          .poll(
            async () => {
              const r = await this.page.request.get(
                `/${spec.owner}/${spec.name}/raw/branch/${spec.default_branch}/${opts.expectedRemovedFile}`
              );
              return r.status();
            },
            { timeout: 15_000, intervals: [300, 500, 1000] }
          )
          .toBe(404);
      },
      { box: true }
    );
  }
}
