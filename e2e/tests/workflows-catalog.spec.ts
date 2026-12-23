import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAuthEnv } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES_DIR = path.join(REPO_ROOT, "deploy", "k8s", "base", "files");
const REPOS_JSON_PATH = path.join(FILES_DIR, "repos.json");

interface DeclaredRepo {
  owner?: string;
  name: string;
  file_refs?: Record<string, string>;
}

interface DeclaredWorkflow {
  file: string;
  refFile: string;
  workflowName: string;
}

function loadDeclarativeWorkflowMatrix(): Array<{
  owner: string;
  repo: string;
  workflows: DeclaredWorkflow[];
}> {
  const spec = JSON.parse(fs.readFileSync(REPOS_JSON_PATH, "utf-8")) as {
    defaults?: { owner?: string };
    repositories: DeclaredRepo[];
  };
  const defaultOwner = spec.defaults?.owner ?? "foundry-admin";

  return spec.repositories.map((r) => {
    const owner = r.owner ?? defaultOwner;
    const workflows: DeclaredWorkflow[] = [];
    for (const [repoRelPath, refFile] of Object.entries(r.file_refs ?? {})) {
      if (!repoRelPath.startsWith(".forgejo/workflows/") || !repoRelPath.endsWith(".yaml")) {
        continue;
      }
      const yaml = fs.readFileSync(path.join(FILES_DIR, refFile), "utf-8");
      const match = yaml.match(/^name:\s*(.+)$/m);
      if (!match) {
        throw new Error(`Missing top-level 'name:' field in ${refFile}`);
      }
      const workflowName = match[1].trim().replace(/^["']|["']$/g, "");
      workflows.push({
        file: path.basename(repoRelPath),
        refFile,
        workflowName,
      });
    }
    return { owner, repo: r.name, workflows };
  });
}

test.describe("Declarative Forgejo Actions Workflow Catalog (by workflow name)", () => {
  test.use({ e2eRepos: ["wiki", "research"] });

  test("verifies every workflow declared in repos.json is present by name in Forgejo Actions UI", async ({
    fj: _fj,
    e2eUser,
    page,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const matrix = loadDeclarativeWorkflowMatrix();
    expect(matrix.length).toBeGreaterThanOrEqual(2);

    const totalWorkflows = matrix.reduce((acc, m) => acc + m.workflows.length, 0);
    expect(totalWorkflows).toBeGreaterThanOrEqual(8);

    const apiHeaders = {
      Accept: "application/json",
      Authorization: `token ${e2eUser.token}`,
    };

    for (const entry of matrix) {
      await test.step(`verify.${entry.owner}/${entry.repo}.actions-ui`, async () => {
        await page.goto(`/${entry.owner}/${entry.repo}/actions`, {
          waitUntil: "domcontentloaded",
        });

        const sidebar = page.locator(".action-view-left, .ui.vertical.menu, main").first();
        await expect(sidebar).toBeVisible({ timeout: 15_000 });

        for (const wf of entry.workflows) {
          // 1. Verify workflow appears in Forgejo's Actions sidebar by its declarative filename
          const wfLink = page.getByRole("link", { name: wf.file, exact: true }).first();
          await expect(
            wfLink,
            `Expected workflow "${wf.file}" (${wf.workflowName}) in ${entry.owner}/${entry.repo}/actions`
          ).toBeVisible({ timeout: 10_000 });
          await expect(wfLink).toHaveAttribute("href", new RegExp(`workflow=${wf.file.replace(".", "\\.")}`));

          // 2. Click the workflow and verify Forgejo parsed `workflow_dispatch` cleanly ("Run workflow" visible)
          await wfLink.click();
          await expect(page.getByRole("button", { name: /Run workflow/i }).first()).toBeVisible({
            timeout: 10_000,
          });

          // 3. Verify raw workflow file in repo matches the declared YAML `name:`
          const rawResp = await fetch(
            `${auth.url}/${entry.owner}/${entry.repo}/raw/branch/main/.forgejo/workflows/${encodeURIComponent(
              wf.file
            )}`,
            { headers: apiHeaders }
          );
          expect(rawResp.status, `Missing .forgejo/workflows/${wf.file}`).toBe(200);
          const rawText = await rawResp.text();
          expect(rawText).toContain(`name: ${wf.workflowName}`);
        }

        const shotPath = testInfo.outputPath(`actions-catalog-${entry.repo}.png`);
        await page.screenshot({ path: shotPath, fullPage: true });
        await testInfo.attach(`actions-catalog-${entry.repo}`, {
          path: shotPath,
          contentType: "image/png",
        });
      });
    }
  });
});
