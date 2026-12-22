import { test } from "../src/evidence.js";
import { ForgejoPage } from "../src/pom/forgejo.page.js";
import { loadDevAuthEnv } from "../src/runtime.js";

const auth = loadDevAuthEnv();
const adminUser = auth.FORGEJO_ADMIN_USER;

test.describe(`${adminUser}/wiki declarative Forgejo provisioning`, () => {
  test("verifies repo, CODEOWNERS, branch protection, Actions, and completes a Wiki Entry Proposal issue", async ({
    evidencePage,
    evidence,
    baseURL,
  }) => {
    const fj = new ForgejoPage(evidencePage, evidence);
    evidence.setMetadata({
      repo: `${adminUser}/wiki`,
      template: ".forgejo/ISSUE_TEMPLATE/wiki-entry.yaml",
    });

    await fj.verifyRepo(
      adminUser,
      "wiki",
      "Foundry knowledge base and operational wiki",
      "main"
    );
    await evidence.captureMemory(evidencePage, "after-repo-verify");

    await fj.verifyCodeowners(adminUser, "wiki", "main", [
      "# Declaratively managed by Foundry repo reconciler",
      `* @${adminUser}`,
    ]);

    await fj.verifyBranchProtection(adminUser, "wiki", "main");

    const runTag = Date.now();
    await fj.completeIssueFromTemplate(adminUser, "wiki", {
      templateName: "Wiki Entry Proposal",
      title: `[Wiki]: Forgejo Actions Runner Runbook (${runTag})`,
      fields: {
        topic: "runbooks/forgejo-actions-runner",
        summary:
          "Document zero-auth loopback proxy boundaries, runner registration, and interval repo audit.",
      },
      dropdowns: {
        category: "Runbook",
      },
      expectedBodySnippets: [
        "runbooks/forgejo-actions-runner",
        "Runbook",
        "Document zero-auth loopback proxy boundaries",
      ],
    });
    await evidence.captureMemory(evidencePage, "after-issue-submit");

    await fj.verifyActions(adminUser, "wiki");
    await evidence.captureLighthouse(`${baseURL}/${adminUser}/wiki`);
  });
});
