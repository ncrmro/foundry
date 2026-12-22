import { test } from "../src/evidence.js";
import { ForgejoPage } from "../src/pom/forgejo.page.js";
import { loadDevAuthEnv } from "../src/runtime.js";

const auth = loadDevAuthEnv();
const adminUser = auth.FORGEJO_ADMIN_USER;

test.describe(`${adminUser}/research declarative Forgejo provisioning`, () => {
  test("verifies repo, CODEOWNERS, branch protection, Actions, and completes a Research Question issue", async ({
    evidencePage,
    evidence,
    baseURL,
  }) => {
    const fj = new ForgejoPage(evidencePage, evidence);
    evidence.setMetadata({
      repo: `${adminUser}/research`,
      template: ".forgejo/ISSUE_TEMPLATE/research-question.yaml",
    });

    await fj.verifyRepo(
      adminUser,
      "research",
      "Foundry research questions, evidence, and experiments",
      "main"
    );
    await evidence.captureMemory(evidencePage, "after-repo-verify");

    await fj.verifyCodeowners(adminUser, "research", "main", [
      "# Declaratively managed by Foundry repo reconciler",
      `* @${adminUser}`,
      `/questions/ @${adminUser}`,
    ]);

    await fj.verifyBranchProtection(adminUser, "research", "main");

    const runTag = Date.now();
    await fj.completeIssueFromTemplate(adminUser, "research", {
      templateName: "Research Question (RQ)",
      title: `RQ: Kata microVM isolation overhead for Forgejo runners (${runTag})`,
      fields: {
        question:
          "What is the cold-start latency and memory overhead of running Foundry workloads under runtimeClassName: kata?",
        acceptance:
          "Reproducible latency/memory benchmarks recorded in ncrmro-development with Kustomize dev vs dev-podman overlays.",
      },
      dropdowns: {
        research_type: "benchmark-evaluation",
      },
      expectedBodySnippets: [
        "cold-start latency and memory overhead",
        "benchmark-evaluation",
        "ncrmro-development",
      ],
    });
    await evidence.captureMemory(evidencePage, "after-issue-submit");

    await fj.verifyActions(adminUser, "research");
    await evidence.captureLighthouse(`${baseURL}/${adminUser}/research`);
  });
});
