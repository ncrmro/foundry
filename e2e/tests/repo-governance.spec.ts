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

    // 4. Verify layered YAML specs, effect-based `gobwas/glob` `**` enforcement, signing-key preflight, and SSH bot signing
    const tmpRepoName = `release-posture-e2e-${Date.now()}`;
    const tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-release-e2e-"));
    const tmpLayerDir = path.join(tmpWorkDir, "spec");
    fs.mkdirSync(tmpLayerDir, { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "docs", "runbooks", "k8s", "reconciler", "examples", "00-profiles.spec.yaml"),
      path.join(tmpLayerDir, "00-profiles.spec.yaml")
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, "docs", "runbooks", "k8s", "base", "files", "pr-policy-gate.yaml"),
      path.join(tmpLayerDir, "pr-policy-gate.yaml")
    );
    fs.writeFileSync(
      path.join(tmpLayerDir, "90-probe.spec.yaml"),
      [
        "defaults:",
        `  owner: ${auth.user}`,
        "repositories:",
        `  - name: ${tmpRepoName}`,
        "    profile: auto-merge",
        // The production profile blocks every push. Isolate the protected-file
        // glob check on this disposable repository with a writable control path.
        "    branch_protection:",
        "      enable_push: true",
        "      apply_to_admins: true",
        "    settings:",
        "      description: Ephemeral E2E repo verifying gobwas/glob ** write-rejection effect",
        "    seed_file_refs:",
        "      .forgejo/workflows/pr-policy-gate.yaml: pr-policy-gate.yaml",
        "",
      ].join("\n"),
      "utf-8"
    );

    const tmpSpecPath = path.join(tmpWorkDir, "repos.yaml");
    const exampleYaml = fs
      .readFileSync(path.join(REPO_ROOT, "docs", "runbooks", "k8s", "reconciler", "repos.example.yaml"), "utf-8")
      .replace(
        /repositories:[\s\S]*$/,
        `repositories:\n  - name: ${tmpRepoName}\n    settings:\n      description: Ephemeral E2E repo verifying YAML spec, release posture, and SSH bot signing\n    profile: release\n`
      );
    fs.writeFileSync(tmpSpecPath, exampleYaml, "utf-8");

    let uploadedKeyId: number | null = null;
    try {
      const reconciler = path.join(REPO_ROOT, "scripts", "reconcile-repos.mjs");

      // 4a. Reconcile layered `--spec <dir>` (`00-profiles.spec.yaml` + `90-probe.spec.yaml`) with `auto-merge` (`**` globstar patterns)
      execFileSync(
        "node",
        [reconciler, "--spec", tmpLayerDir, "--mode", "reconcile", "--url", auth.url, "--token", auth.token],
        { encoding: "utf-8", stdio: "pipe" }
      );
      const layerAuditOut = execFileSync(
        "node",
        [reconciler, "--spec", tmpLayerDir, "--mode", "audit", "--url", auth.url, "--token", auth.token],
        { encoding: "utf-8", stdio: "pipe" }
      );
      expect(layerAuditOut).toContain("drift=0");

      const gateRes = await fetch(
        `${auth.url}/${auth.user}/${tmpRepoName}/raw/branch/main/.forgejo/workflows/pr-policy-gate.yaml`,
        { headers: adminHeaders }
      );
      expect(gateRes.status, "seed_file_refs must seed pr-policy-gate.yaml before branch protection").toBe(200);
      expect(await gateRes.text()).toContain("name: PR Policy Gate");

      // 4b. Effect-based `gobwas/glob` `**` proof against Forgejo `/contents` API:
      //     unprotected `docs/probe.md` MUST succeed (201), while protected `.forgejo/workflows/probe.yaml`
      //     (containing a `.` separator!) and shadow paths MUST be rejected (>= 400).
      const unprotectedProbeRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/contents/docs/probe.md`,
        {
          method: "POST",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({
            branch: "main",
            content: Buffer.from("# Unprotected probe\n", "utf-8").toString("base64"),
            message: "test: write unprotected docs/probe.md",
          }),
        }
      );
      expect(
        unprotectedProbeRes.status,
        "Writing unprotected docs/probe.md must succeed with 201"
      ).toBe(201);

      for (const protectedPath of [
        ".forgejo/workflows/probe.yaml",
        ".github/workflows/probe.yaml",
        "docs/CODEOWNERS",
      ]) {
        const encoded = protectedPath.split("/").map(encodeURIComponent).join("/");
        const protectedProbeRes = await fetch(
          `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/contents/${encoded}`,
          {
            method: "POST",
            headers: { ...adminHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({
              branch: "main",
              content: Buffer.from("name: Probe\n", "utf-8").toString("base64"),
              message: `test: blocked write to ${protectedPath}`,
            }),
          }
        );
        expect(
          protectedProbeRes.status,
          `Writing protected path ${protectedPath} must be rejected (>=400) by gobwas/glob ** pattern`
        ).toBeGreaterThanOrEqual(400);
      }

      // 4c. Apply strict `release` posture (with explicit signing-key preflight override for local dev Compose)
      execFileSync(
        "node",
        [
          reconciler,
          "--spec",
          tmpSpecPath,
          "--mode",
          "reconcile",
          "--allow-unconfigured-signing-key",
          "--url",
          auth.url,
          "--token",
          auth.token,
        ],
        { encoding: "utf-8", stdio: "pipe" }
      );
      const auditOut = execFileSync(
        "node",
        [
          reconciler,
          "--spec",
          tmpSpecPath,
          "--mode",
          "audit",
          "--allow-unconfigured-signing-key",
          "--url",
          auth.url,
          "--token",
          auth.token,
        ],
        { encoding: "utf-8", stdio: "pipe" }
      );
      expect(auditOut).toContain("drift=0");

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
        "CODEOWNERS;docs/CODEOWNERS;.gitea/CODEOWNERS;.forgejo/CODEOWNERS;.forgejo/workflows/**;.gitea/workflows/**;.github/workflows/**;sources.yaml;releases/**"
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

      // 5. OpenBao-free bot SSH commit signing proof (Ed25519 key registered on foundry-bot)
      const sshKeyPath = path.join(tmpWorkDir, "foundry-bot-signing");
      execFileSync(
        "ssh-keygen",
        ["-t", "ed25519", "-N", "", "-C", "foundry-bot@example.com", "-f", sshKeyPath],
        { stdio: "pipe" }
      );
      const pubKey = fs.readFileSync(`${sshKeyPath}.pub`, "utf-8").trim();

      // Grant foundry-bot write access on the ephemeral repo and register its SSH signing key
      const collabRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/collaborators/foundry-bot`,
        {
          method: "PUT",
          headers: { ...adminHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ permission: "write" }),
        }
      );
      expect([200, 204]).toContain(collabRes.status);

      const keyRes = await fetch(`${auth.url}/api/v1/admin/users/foundry-bot/keys`, {
        method: "POST",
        headers: {
          ...adminHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: `e2e-bot-sign-${Date.now()}`, key: pubKey, read_only: true }),
      });
      expect(keyRes.status, "Failed to register bot SSH signing key").toBe(201);
      const keyObj = (await keyRes.json()) as { id: number };
      uploadedKeyId = keyObj.id;

      // Clone, sign commit with Ed25519 SSH key, push feature branch, verify Forgejo records SSH signature
      const cloneDir = path.join(tmpWorkDir, "clone");
      const authedUrl = auth.url.replace("://", `://foundry-bot:${auth.botToken}@`);
      execFileSync("git", ["clone", `${authedUrl}/${auth.user}/${tmpRepoName}.git`, cloneDir], {
        stdio: "pipe",
      });
      execFileSync("git", ["-C", cloneDir, "checkout", "-b", "feat/bot-signed-commit"], {
        stdio: "pipe",
      });
      fs.writeFileSync(path.join(cloneDir, "signed-proof.txt"), "Signed by foundry-bot via Ed25519 SSH\n");
      execFileSync("git", ["-C", cloneDir, "add", "signed-proof.txt"], { stdio: "pipe" });
      execFileSync(
        "git",
        [
          "-C",
          cloneDir,
          "-c",
          "user.name=foundry-bot",
          "-c",
          "user.email=foundry-bot@foundry.local",
          "-c",
          "gpg.format=ssh",
          "-c",
          `user.signingkey=${sshKeyPath}`,
          "commit",
          "-S",
          "-m",
          "feat(release): demonstrate OpenBao-free SSH bot commit signing",
        ],
        { stdio: "pipe" }
      );
      const signedSha = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
        encoding: "utf-8",
      }).trim();
      execFileSync("git", ["-C", cloneDir, "push", "-u", "origin", "feat/bot-signed-commit"], {
        stdio: "pipe",
      });

      const commitRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/git/commits/${signedSha}`,
        { headers: adminHeaders }
      );
      expect(commitRes.status).toBe(200);
      const commitJson = (await commitRes.json()) as {
        commit?: { verification?: { verified?: boolean; signature?: string; reason?: string } };
      };
      expect(commitJson.commit?.verification?.signature).toContain("-----BEGIN SSH SIGNATURE-----");

      // Also prove unsigned direct push to `main` is rejected when `require_signed_commits: true`
      execFileSync("git", ["-C", cloneDir, "checkout", "main"], { stdio: "pipe" });
      fs.writeFileSync(path.join(cloneDir, "unsigned.txt"), "unsigned attempt\n");
      execFileSync("git", ["-C", cloneDir, "add", "unsigned.txt"], { stdio: "pipe" });
      execFileSync(
        "git",
        [
          "-C",
          cloneDir,
          "-c",
          "user.name=foundry-admin",
          "-c",
          "user.email=foundry-admin@foundry.local",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "chore: unsigned commit should be rejected",
        ],
        { stdio: "pipe" }
      );
      const adminPushUrl = auth.url.replace("://", `://${auth.user}:${auth.token}@`);
      let unsignedRejected = false;
      try {
        execFileSync("git", ["-C", cloneDir, "push", `${adminPushUrl}/${auth.user}/${tmpRepoName}.git`, "main"], {
          stdio: "pipe",
        });
      } catch {
        unsignedRejected = true;
      }
      expect(unsignedRejected, "Unsigned push to require_signed_commits main branch must be rejected").toBe(true);
    } finally {
      if (uploadedKeyId !== null) {
        await fetch(`${auth.url}/api/v1/admin/users/foundry-bot/keys/${uploadedKeyId}`, {
          method: "DELETE",
          headers: adminHeaders,
        });
      }
      fs.rmSync(tmpWorkDir, { recursive: true, force: true });
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}`, {
        method: "DELETE",
        headers: { Authorization: `token ${auth.token}` },
      });
    }
  });
});
