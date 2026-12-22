import { expect, test, type Page } from "@playwright/test";
import type { EvidenceRecorder } from "../evidence.js";

export interface IssueTemplateSubmission {
  templateName: string;
  title: string;
  fields: Record<string, string>;
  dropdowns?: Record<string, string>;
  expectedBodySnippets: string[];
}

/**
 * Page Object Model for Forgejo (`fj`) accessed through the zero-auth admin proxy.
 *
 * Every shared workflow is wrapped in a boxed `test.step("<domain.key>", ..., { box: true })`
 * so stack traces point cleanly to the spec and `metrics-reporter.ts` collects
 * stable per-step timings across commits.
 */
export class ForgejoPage {
  constructor(
    readonly page: Page,
    readonly evidence?: EvidenceRecorder
  ) {}

  async verifyCleanPortBlocksSpoof(
    cleanUrl: string,
    headerSecret: string,
    adminUser: string
  ): Promise<void> {
    await test.step(
      "stack.clean-port-spoof-blocked",
      async () => {
        const headers: Record<string, string> = {
          "X-WEBAUTH-USER": adminUser,
        };
        if (headerSecret) {
          headers[`X-Local-Autologin-${headerSecret}`] = adminUser;
        }
        const res = await this.page.request.get(
          `${cleanUrl.replace(/\/$/, "")}/api/v1/user`,
          { headers }
        );
        expect(
          [401, 403],
          `Clean port ${cleanUrl} must strip spoofed autologin headers`
        ).toContain(res.status());
      },
      { box: true }
    );
  }

  async verifyRunnerOnline(runnerName: string): Promise<void> {
    await test.step(
      "stack.runner-online",
      async () => {
        const response = await this.page.goto("/admin/actions/runners", {
          waitUntil: "domcontentloaded",
        });
        expect(response?.status(), "GET /admin/actions/runners").toBe(200);
        const runnerRow = this.page
          .locator("tr")
          .filter({ hasText: runnerName })
          .first();
        await expect(runnerRow).toBeVisible();
        await expect(runnerRow).toContainText(/Idle|Active/i);
      },
      { box: true }
    );
  }

  async verifyRepo(
    owner: string,
    repo: string,
    description: string,
    defaultBranch: string
  ): Promise<void> {
    await test.step(
      "repo.verify",
      async () => {
        const response = await this.page.goto(`/${owner}/${repo}`, {
          waitUntil: "domcontentloaded",
        });
        expect(response?.status(), `GET /${owner}/${repo} should succeed`).toBe(200);
        expect(this.page.url()).not.toContain("/user/login");

        await expect(this.page.locator('a[href="/user/login"]').first()).toHaveCount(0);
        const navAvatar = this.page
          .getByRole("navigation", { name: "Navigation bar" })
          .getByRole("img", { name: owner });
        await expect(navAvatar).toBeVisible();

        await expect(this.page).toHaveTitle(new RegExp(`${owner}/${repo}`, "i"));
        await expect(this.page.locator(`a[href="/${owner}/${repo}"]`).first()).toBeVisible();
        await expect(this.page.locator("body")).toContainText(description);

        const branchSelector = this.page.locator(".branch-dropdown-button, .repo-button-row");
        await expect(branchSelector.first()).toContainText(defaultBranch);

        // Verify Actions tab here to avoid an extra repo navigation later.
        await expect(
          this.page.locator(`a[href="/${owner}/${repo}/actions"]`).first()
        ).toBeVisible();

        await this.evidence?.captureScreenshot(this.page, "repo-overview");
      },
      { box: true }
    );
  }

  async verifyCodeowners(
    owner: string,
    repo: string,
    branch: string,
    expectedLines: string[]
  ): Promise<void> {
    await test.step(
      "codeowners.verify",
      async () => {
        const response = await this.page.goto(
          `/${owner}/${repo}/src/branch/${branch}/CODEOWNERS`,
          { waitUntil: "domcontentloaded" }
        );
        expect(response?.status(), `GET CODEOWNERS on ${owner}/${repo}`).toBe(200);
        const fileView = this.page.locator(".file-view, .code-view, .view-raw, body");
        for (const line of expectedLines) {
          await expect(fileView.first()).toContainText(line);
        }
        await this.evidence?.captureScreenshot(this.page, "codeowners");
      },
      { box: true }
    );
  }

  async verifyBranchProtection(
    owner: string,
    repo: string,
    branch: string
  ): Promise<void> {
    await test.step(
      "branch-protection.verify",
      async () => {
        const response = await this.page.goto(`/${owner}/${repo}/settings/branches`, {
          waitUntil: "domcontentloaded",
        });
        expect(
          response?.status(),
          `GET /${owner}/${repo}/settings/branches should be accessible to admin`
        ).toBe(200);
        expect(this.page.url()).not.toContain("/user/login");

        const editRuleLink = this.page.locator(
          `a[href*="/${owner}/${repo}/settings/branches/edit?rule_name=${encodeURIComponent(branch)}"]`
        );
        await expect(editRuleLink.first()).toBeVisible();
        await expect(this.page.locator("body")).toContainText(branch);

        await editRuleLink.first().click();
        await this.page.waitForLoadState("domcontentloaded");

        await expect(this.page.locator('input[name="required_approvals"]')).toHaveValue("1");
        await expect(
          this.page.locator('input[name="dismiss_stale_approvals"]')
        ).toBeChecked();
        await expect(
          this.page.locator('input[name="block_on_rejected_reviews"]')
        ).toBeChecked();
        await expect(
          this.page.locator('input[name="block_on_outdated_branch"]')
        ).toBeChecked();

        await this.evidence?.captureScreenshot(this.page, "branch-protection");
      },
      { box: true }
    );
  }

  async completeIssueFromTemplate(
    owner: string,
    repo: string,
    submission: IssueTemplateSubmission
  ): Promise<string> {
    await test.step(
      "issue.open-template",
      async () => {
        const response = await this.page.goto(`/${owner}/${repo}/issues/new/choose`, {
          waitUntil: "domcontentloaded",
        });
        expect(
          response?.status(),
          `GET /${owner}/${repo}/issues/new/choose should list issue templates`
        ).toBe(200);
        await this.evidence?.captureScreenshot(this.page, "issue-template-chooser");

        const templateRow = this.page
          .locator(".flex-item, .item, tr, div")
          .filter({ hasText: submission.templateName })
          .filter({ has: this.page.locator('a[href*="template="]') })
          .first();
        await expect(templateRow).toBeVisible();
        await templateRow.locator('a[href*="template="]').first().click();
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
          const field = this.page.locator(
            `input[name="form-field-${fieldId}"], textarea[name="form-field-${fieldId}"]`
          );
          await expect(field).toBeVisible();
          await field.fill(value);
        }

        for (const [fieldId, optionText] of Object.entries(submission.dropdowns ?? {})) {
          const select = this.page.locator(`select[name="form-field-${fieldId}"]`);
          if ((await select.count()) > 0 && (await select.isVisible())) {
            await select.selectOption({ label: optionText });
          } else {
            const dropdown = this.page
              .locator(`.ui.dropdown:has([name="form-field-${fieldId}"])`)
              .first();
            await expect(dropdown).toBeVisible();
            await dropdown.click();
            const item = dropdown
              .locator(".menu .item", { hasText: optionText })
              .first();
            await expect(item).toBeVisible();
            await item.click();
          }
        }

        await this.evidence?.captureScreenshot(this.page, "issue-template-filled");

        const submitBtn = this.page.getByRole("button", { name: /^create issue$/i });
        await expect(submitBtn).toBeVisible();
        await Promise.all([
          this.page.waitForURL(/\/issues\/\d+/),
          submitBtn.click(),
        ]);
        await this.page.waitForLoadState("domcontentloaded");

        await expect(this.page.locator("body")).toContainText(submission.title);
        for (const snippet of submission.expectedBodySnippets) {
          await expect(this.page.locator("body")).toContainText(snippet);
        }

        const issueUrl = this.page.url();
        this.evidence?.setMetadata({ issueUrl });
        await this.evidence?.captureScreenshot(this.page, "issue-created");
        return issueUrl;
      },
      { box: true }
    );
  }

  async verifyActions(owner: string, repo: string): Promise<void> {
    await test.step(
      "actions.verify",
      async () => {
        const response = await this.page.goto(`/${owner}/${repo}/actions`, {
          waitUntil: "domcontentloaded",
        });
        expect(
          response?.status(),
          `GET /${owner}/${repo}/actions should succeed when Actions are enabled`
        ).toBe(200);
        await expect(this.page).toHaveURL(new RegExp(`/${owner}/${repo}/actions`));
        await this.evidence?.captureScreenshot(this.page, "actions");
      },
      { box: true }
    );
  }
}
