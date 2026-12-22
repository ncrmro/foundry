import { loadRepoSpec } from "../src/env.js";
import { test } from "../src/fixtures.js";
import { attachLighthouseAudit } from "../src/lighthouse.js";

const spec = loadRepoSpec("research");

test.describe(`${spec.owner}/${spec.name} pure software foundry flows`, () => {
  test.describe.configure({ mode: "serial" });
  test.use({ e2eRepos: ["research"] });

  test("deep-research: Draft PR -> Undraft -> foundry-reviewer APPROVE -> human merge", async ({
    fj,
    baseURL,
  }, testInfo) => {
    await fj.verifyRepo(spec);
    await fj.verifyCodeowners(spec);
    await fj.verifyBranchProtection(spec);

    const issue = await fj.completeIssueFromTemplate(spec, {
      templateName: "Deep Research (3-Stage DAG)",
      templateFile: "deep-research.yaml",
      title: `RQ [Deep]: Kata microVM isolation overhead (${Date.now()})`,
      fields: {
        question:
          "What is the cold-start latency and memory overhead of running Foundry under runtimeClassName: kata?",
        acceptance:
          "Reproducible benchmarks, valid ATIF-v1.8 trajectory, foundry-reviewer approval, and human merge.",
      },
      dropdowns: { data_boundary: "self-hosted-only" },
      expectedBodySnippets: [
        "cold-start latency and memory overhead",
        "self-hosted-only",
        "ATIF-v1.8",
      ],
    });

    const pr = await fj.waitForBotPullRequest(spec, issue.number, "deep-research");
    await fj.verifyAtifAndDagArtifacts(spec, pr, issue.number, "deep-research", {
      stages: 6,
      steps: 5,
    });
    await fj.mergePullRequestAsHuman(spec, pr, issue.number, "deep-research");
    await fj.verifyActions(spec);
    await attachLighthouseAudit(`${baseURL}/${spec.owner}/${spec.name}`, "research", testInfo);
  });

  test("contemporary-research: Draft PR -> Undraft -> foundry-reviewer APPROVE -> human merge", async ({
    fj,
  }) => {
    const issue = await fj.completeIssueFromTemplate(spec, {
      templateName: "Contemporary Research (2-Stage Brief)",
      templateFile: "contemporary-research.yaml",
      title: `RQ [Contemporary]: LCD CI portability across Forgejo and act (${Date.now()})`,
      fields: {
        question:
          "What is the current ecosystem consensus on lowest-common-denominator CI workflow portability across Forgejo Actions, GitHub Actions, and nektos/act?",
        acceptance:
          "Concise brief, valid ATIF-v1.8 trajectory (3 steps), foundry-reviewer approval, and human merge.",
      },
      dropdowns: { data_boundary: "sanitized-external-ok" },
      expectedBodySnippets: [
        "lowest-common-denominator CI workflow portability",
        "sanitized-external-ok",
        "ATIF-v1.8",
      ],
    });

    const pr = await fj.waitForBotPullRequest(spec, issue.number, "contemporary-research");
    await fj.verifyAtifAndDagArtifacts(spec, pr, issue.number, "contemporary-research", {
      stages: 4,
      steps: 3,
    });
    await fj.mergePullRequestAsHuman(spec, pr, issue.number, "contemporary-research");
  });
});
