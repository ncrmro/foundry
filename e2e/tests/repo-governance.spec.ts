import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES_DIR = path.join(REPO_ROOT, "docs", "runbooks", "k8s", "base", "files");
const REPOS_JSON_PATH = path.join(FILES_DIR, "repos.json");

interface DeclaredRepo {
  owner?: string;
  name: string;
  file_refs?: Record<string, string>;
}

function loadDeclarativeWorkflowMatrix(): Array<{
  owner: string;
  repo: string;
  workflows: Array<{ file: string; workflowName: string }>;
}> {
  const spec = JSON.parse(fs.readFileSync(REPOS_JSON_PATH, "utf-8")) as {
    defaults?: { owner?: string };
    repositories: DeclaredRepo[];
  };
  const defaultOwner = spec.defaults?.owner ?? "foundry-admin";

  return spec.repositories.map((r) => {
    const owner = r.owner ?? defaultOwner;
    const workflows: Array<{ file: string; workflowName: string }> = [];
    for (const [repoRelPath, refFile] of Object.entries(r.file_refs ?? {})) {
      if (!repoRelPath.startsWith(".forgejo/workflows/") || !repoRelPath.endsWith(".yaml")) {
        continue;
      }
      const yaml = fs.readFileSync(path.join(FILES_DIR, refFile), "utf-8");
      const match = yaml.match(/^name:\s*(.+)$/m);
      if (!match) {
        throw new Error(`Missing top-level 'name:' field in ${refFile}`);
      }
      workflows.push({
        file: path.basename(repoRelPath),
        workflowName: match[1].trim().replace(/^["']|["']$/g, ""),
      });
    }
    return { owner, repo: r.name, workflows };
  });
}

test.describe("Declarative Repository Governance, Workflow Catalog & Release Posture", () => {
  test.use({ e2eRepos: ["wiki", "research"] });

  test("verifies CODEOWNERS, branch/tag protections, issue templates, workflow catalog, and granular release posture", async ({
    fj: _fj,
    e2eUser,
    page,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const research = loadRepoSpec("research");

    // 1. Offline discovery check covering all self-contained use-case folders
    const validateOut = execFileSync(
      "node",
      [path.join(REPO_ROOT, "scripts", "validate-usecases.mjs")],
      { encoding: "utf-8", stdio: "pipe" }
    );
    expect(validateOut).toContain("OK   Validated");

    // 2. Live CODEOWNERS, knowledge-posture branch protections, tag protections, and YAML issue templates
    const userHeaders = { Authorization: `token ${e2eUser.token}`, Accept: "application/json" };
    const adminHeaders = { Authorization: `token ${auth.token}`, Accept: "application/json" };

    for (const repo of [wiki, research]) {
      const coRes = await fetch(
        `${auth.url}/${repo.owner}/${repo.name}/raw/branch/main/CODEOWNERS`,
        { headers: userHeaders }
      );
      expect(coRes.status, `${repo.name} missing CODEOWNERS`).toBe(200);
      expect(await coRes.text()).toContain("@foundry-admin");

      const bpListRes = await fetch(
        `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/branch_protections`,
        { headers: adminHeaders }
      );
      expect(bpListRes.status).toBe(200);
      const bpList = (await bpListRes.json()) as Array<{
        rule_name?: string;
        branch_name?: string;
        required_approvals: number;
        enable_merge_whitelist: boolean;
        apply_to_admins?: boolean;
        protected_file_patterns?: string;
        require_signed_commits?: boolean;
      }>;
      for (const expectedRule of ["main", "release/*", "hotfix/*"]) {
        const bp = bpList.find(
          (b) => b.rule_name === expectedRule || b.branch_name === expectedRule
        );
        expect(bp, `${repo.name} missing branch protection "${expectedRule}"`).toBeDefined();
        expect(bp!.required_approvals).toBeGreaterThanOrEqual(1);
        expect(bp!.enable_merge_whitelist).toBe(true);
      }
      const mainBp = bpList.find((b) => b.rule_name === "main" || b.branch_name === "main");
      expect(mainBp?.apply_to_admins).toBe(false);
      expect(mainBp?.protected_file_patterns).toBe("CODEOWNERS");
      expect(mainBp?.require_signed_commits).toBe(false);

      const tpListRes = await fetch(
        `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/tag_protections`,
        { headers: adminHeaders }
      );
      expect(tpListRes.status).toBe(200);
      const tpList = (await tpListRes.json()) as Array<{
        name_pattern: string;
        whitelist_usernames: string[];
      }>;
      for (const expectedPattern of ["v*", "*-v*", "*-rev*"]) {
        const tp = tpList.find((t) => t.name_pattern === expectedPattern);
        expect(tp, `${repo.name} missing tag protection "${expectedPattern}"`).toBeDefined();
        expect(tp!.whitelist_usernames).toContain("foundry-admin");
      }
    }

    for (const tpl of [
      { repo: wiki, file: ".forgejo/ISSUE_TEMPLATE/wiki-entry.yaml" },
      { repo: research, file: ".forgejo/ISSUE_TEMPLATE/deep-research.yaml" },
      { repo: research, file: ".forgejo/ISSUE_TEMPLATE/contemporary-research.yaml" },
    ]) {
      const res = await fetch(
        `${auth.url}/${tpl.repo.owner}/${tpl.repo.name}/raw/branch/main/${tpl.file}`,
        { headers: userHeaders }
      );
      expect(res.status, `Missing ${tpl.file}`).toBe(200);
      const yaml = await res.text();
      expect(yaml).toMatch(/^name:\s+/m);
      expect(yaml).toContain("required: true");
    }

    // 3. Verify every workflow declared in repos.json renders in Forgejo Actions UI
    const matrix = loadDeclarativeWorkflowMatrix();
    expect(matrix.length).toBeGreaterThanOrEqual(2);
    for (const entry of matrix) {
      await page.goto(`/${entry.owner}/${entry.repo}/actions`, { waitUntil: "domcontentloaded" });
      for (const wf of entry.workflows) {
        const wfLink = page.getByRole("link", { name: wf.file, exact: true }).first();
        await expect(
          wfLink,
          `Expected workflow "${wf.file}" (${wf.workflowName}) in ${entry.owner}/${entry.repo}/actions`
        ).toBeVisible({ timeout: 10_000 });
      }
    }

    // 4. Verify granular "release" posture seeds pr-policy-gate.yaml & reconciles with drift=0
    const baseSpec = JSON.parse(fs.readFileSync(REPOS_JSON_PATH, "utf-8")) as {
      profiles: Record<string, unknown>;
      defaults: Record<string, unknown>;
    };
    const tmpRepoName = `release-posture-e2e-${Date.now()}`;
    const tmpSpecPath = path.join(os.tmpdir(), `${tmpRepoName}.json`);
    const tmpSpec = {
      profiles: baseSpec.profiles,
      defaults: baseSpec.defaults,
      repositories: [
        {
          name: tmpRepoName,
          description: "Ephemeral E2E repo verifying granular release security posture",
          profile: "release",
          file_refs: {
            ".forgejo/workflows/pr-policy-gate.yaml": path.join(FILES_DIR, "pr-policy-gate.yaml"),
          },
        },
      ],
    };
    // Resolve relative file_refs against FILES_DIR by placing temp spec in FILES_DIR? No: pass relative path from os.tmpdir()
    const relGate = path.relative(os.tmpdir(), path.join(FILES_DIR, "pr-policy-gate.yaml"));
    tmpSpec.repositories[0].file_refs[".forgejo/workflows/pr-policy-gate.yaml"] = relGate;
    fs.writeFileSync(tmpSpecPath, JSON.stringify(tmpSpec, null, 2), "utf-8");

    try {
      const reconciler = path.join(REPO_ROOT, "scripts", "reconcile-repos.mjs");
      execFileSync(
        "node",
        [reconciler, "--spec", tmpSpecPath, "--mode", "reconcile", "--url", auth.url, "--token", auth.token],
        { encoding: "utf-8", stdio: "pipe" }
      );
      const auditOut = execFileSync(
        "node",
        [reconciler, "--spec", tmpSpecPath, "--mode", "audit", "--url", auth.url, "--token", auth.token],
        { encoding: "utf-8", stdio: "pipe" }
      );
      expect(auditOut).toContain("drift=0");

      const gateRes = await fetch(
        `${auth.url}/${auth.user}/${tmpRepoName}/raw/branch/main/.forgejo/workflows/pr-policy-gate.yaml`,
        { headers: adminHeaders }
      );
      expect(gateRes.status, "release profile must seed pr-policy-gate.yaml").toBe(200);
      expect(await gateRes.text()).toContain("name: PR Policy Gate");

      const relBpRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/branch_protections`,
        { headers: adminHeaders }
      );
      expect(relBpRes.status).toBe(200);
      const relBps = (await relBpRes.json()) as Array<{
        rule_name?: string;
        branch_name?: string;
        apply_to_admins: boolean;
        protected_file_patterns: string;
        enable_status_check: boolean;
        status_check_contexts: string[];
        require_signed_commits: boolean;
      }>;

      const relMain = relBps.find((b) => b.rule_name === "main" || b.branch_name === "main");
      expect(relMain).toBeDefined();
      expect(relMain!.apply_to_admins).toBe(true);
      expect(relMain!.require_signed_commits).toBe(true);
      expect(relMain!.protected_file_patterns).toBe(
        "CODEOWNERS;.forgejo/workflows/*;sources.yaml;releases/*"
      );
      expect(relMain!.enable_status_check).toBe(true);
      expect(relMain!.status_check_contexts).toEqual(
        expect.arrayContaining([
          "PR Policy Gate / conventional-commits (pull_request)",
          "PR Policy Gate / release-pins (pull_request)",
        ])
      );

      const relHotfix = relBps.find((b) => b.rule_name === "hotfix/*");
      expect(relHotfix).toBeDefined();
      expect(relHotfix!.apply_to_admins).toBe(false);
      expect(relHotfix!.require_signed_commits).toBe(true);
      expect(relHotfix!.enable_status_check).toBe(true);
    } finally {
      fs.rmSync(tmpSpecPath, { force: true });
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}`, {
        method: "DELETE",
        headers: { Authorization: `token ${auth.token}` },
      });
    }
  });
});
