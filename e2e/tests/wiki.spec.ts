import { loadRepoSpec } from "../src/env.js";
import { test } from "../src/fixtures.js";
import { attachLighthouseAudit } from "../src/lighthouse.js";

const spec = loadRepoSpec("wiki");

test.describe(`${spec.owner}/${spec.name} declarative provisioning & manual cron dispatch`, () => {
  test.describe.configure({ mode: "serial" });
  test.use({ e2eRepos: ["wiki"] });

  test("verifies repo, CODEOWNERS, branch protection, Actions, and completes a Wiki Entry Proposal issue", async ({
    fj,
    baseURL,
  }, testInfo) => {
    await fj.verifyRepo(spec);
    await fj.verifyCodeowners(spec);
    await fj.verifyBranchProtection(spec);
    await fj.completeIssueFromTemplate(spec, {
      templateName: "Wiki Entry Proposal",
      title: `[Wiki]: Forgejo Actions Runner Runbook (${Date.now()})`,
      fields: {
        topic: "runbooks/forgejo-actions-runner",
        summary: "Document Forgejo Actions runner registration and interval repo audit.",
      },
      dropdowns: { category: "Runbook" },
      expectedBodySnippets: [
        "runbooks/forgejo-actions-runner",
        "Runbook",
        "Document Forgejo Actions runner registration",
      ],
    });
    await fj.verifyActions(spec);
    await attachLighthouseAudit(`${baseURL}/${spec.owner}/${spec.name}`, "wiki", testInfo);
  });

  test("manually dispatches scheduled Code Reaper cronjob via browser UI -> foundry-bot PR -> foundry-reviewer APPROVE -> merge", async ({
    fj,
  }) => {
    await fj.dispatchCodeReaperInBrowser(spec, {
      targetDir: "src",
      reason: "manual-dispatch",
      expectedRemovedFile: "src/legacy-unused.js",
    });
  });
});
