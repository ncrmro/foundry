import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import { validateMapReducePayload } from "../../scripts/validate-map-reduce.mjs";
import { validatePersonaPanelPayload } from "../../scripts/validate-persona-panel.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const USECASES_DIR = path.join(REPO_ROOT, "examples", "usecases");
const MAP_REDUCE_TEMPLATE = path.join(REPO_ROOT, "docs", "runbooks", "k8s", "base", "files", "map-reduce.yaml");

const USE_CASE_SLUGS = [
  "deep-research",
  "persona-panel-review",
  "persona-generator",
  "research-paper-panel",
  "product-asset-pin-sync",
  "cots-multi-harness-eval",
  "cots-eval-to-panel-gate",
] as const;

async function upsertFile(opts: {
  baseUrl: string;
  token: string;
  owner: string;
  repo: string;
  branch: string;
  createBranchFromMain?: boolean;
  filePath: string;
  content: string;
  message: string;
}): Promise<void> {
  const url = `${opts.baseUrl}/api/v1/repos/${opts.owner}/${opts.repo}/contents/${opts.filePath}`;
  const lookupRef = opts.createBranchFromMain ? "main" : opts.branch;
  const existing = await fetch(`${url}?ref=${encodeURIComponent(lookupRef)}`, {
    headers: { Authorization: `token ${opts.token}` },
  });
  let sha: string | undefined;
  if (existing.ok) {
    const body = (await existing.json()) as { sha?: string };
    sha = body.sha;
  }
  const res = await fetch(url, {
    method: sha ? "PUT" : "POST",
    headers: {
      Authorization: `token ${opts.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...(opts.createBranchFromMain
        ? { branch: "main", new_branch: opts.branch }
        : { branch: opts.branch }),
      content: Buffer.from(opts.content, "utf-8").toString("base64"),
      message: opts.message,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Failed to inject ${opts.filePath}: ${res.status} ${await res.text()}`);
  }
}

test.describe("Self-Contained Use-Case Folders Injection", () => {
  test("validates all 4 use-case folders and injects their workflows into Forgejo", async ({
    fj,
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const branch = `usecases-${crypto.randomBytes(3).toString("hex")}`;

    // 1. Validate every use-case folder's DAG and JSON payload locally
    for (const slug of USE_CASE_SLUGS) {
      const dir = path.join(USECASES_DIR, slug);
      expect(fs.existsSync(path.join(dir, "README.md")), `${slug}/README.md`).toBe(true);
      expect(fs.existsSync(path.join(dir, "workflow.yaml")), `${slug}/workflow.yaml`).toBe(true);

      const dagPath = path.join(dir, "dag.json");
      if (fs.existsSync(dagPath)) {
        const dag = JSON.parse(fs.readFileSync(dagPath, "utf-8"));
        expect(validateDagV1(dag), `${slug}/dag.json`).toEqual([]);
      }

      const payloadPath = path.join(dir, "payload.json");
      if (fs.existsSync(payloadPath)) {
        const payload = JSON.parse(fs.readFileSync(payloadPath, "utf-8"));
        expect(validateMapReducePayload(payload), `${slug}/payload.json`).toEqual([]);
      }
      for (const wfFile of fs.readdirSync(dir).filter((f) => /^wave\d+.*\.json$/.test(f))) {
        const panelDoc = JSON.parse(fs.readFileSync(path.join(dir, wfFile), "utf-8"));
        expect(validatePersonaPanelPayload(panelDoc), `${slug}/${wfFile}`).toEqual([]);
      }
      const sourcesPath = path.join(dir, "sources.yaml");
      if (fs.existsSync(sourcesPath)) {
        const srcText = fs.readFileSync(sourcesPath, "utf-8");
        expect(srcText, `${slug}/sources.yaml`).toContain("/releases/download/");
        expect(srcText, `${slug}/sources.yaml`).toMatch(/sha256:\s*[a-f0-9]{64}/);
      }
      const atifDir = path.join(dir, "atif");
      if (fs.existsSync(atifDir)) {
        for (const af of fs.readdirSync(atifDir).filter((f) => f.endsWith(".atif.json"))) {
          const atifDoc = JSON.parse(fs.readFileSync(path.join(atifDir, af), "utf-8"));
          expect(validateAtifLeaf(atifDoc), `${slug}/atif/${af}`).toEqual([]);
        }
      }
    }

    // 2. Inject Foundry's reusable map-reduce primitive into the test branch
    await upsertFile({
      baseUrl: auth.url,
      token: e2eUser.token,
      owner: wiki.owner,
      repo: wiki.name,
      branch,
      createBranchFromMain: true,
      filePath: ".forgejo/workflows/map-reduce.yaml",
      content: fs.readFileSync(MAP_REDUCE_TEMPLATE, "utf-8"),
      message: "test(examples): inject reusable map-reduce primitive",
    });

    // 3. Inject each self-contained use-case workflow.yaml into .forgejo/workflows/
    for (const slug of USE_CASE_SLUGS) {
      const wfContent = fs.readFileSync(path.join(USECASES_DIR, slug, "workflow.yaml"), "utf-8");
      await upsertFile({
        baseUrl: auth.url,
        token: e2eUser.token,
        owner: wiki.owner,
        repo: wiki.name,
        branch,
        filePath: `.forgejo/workflows/${slug}.yaml`,
        content: wfContent,
        message: `test(examples): inject ${slug} use-case workflow`,
      });
    }

    // 4. Confirm the chained COTS eval -> persona panel gate workflow renders in Forgejo UI
    void fj;
    await page.goto(
      `${auth.url}/${wiki.owner}/${wiki.name}/src/branch/${branch}/.forgejo/workflows/cots-eval-to-panel-gate.yaml`
    );
    await expect(page.locator("body")).toContainText("cots_eval");
    await expect(page.locator("body")).toContainText("panel_review");
    await expect(page.locator("body")).toContainText("map-reduce.yaml");
  });
});
