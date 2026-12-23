import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePersonaPanelPayload } from "../../scripts/validate-persona-panel.mjs";
import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["wiki", "research"] });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test.describe("Parallel Persona Governance, Cross-Repo Issue Handoff & CODEOWNERS Compliance", () => {
  test("verifies persona-generator -> research-paper-panel snapshots, CODEOWNERS, branch protection, and issue template schemas", async ({
    e2eUser,
  }) => {
    const auth = loadAuthEnv();
    const wiki = loadRepoSpec("wiki");
    const research = loadRepoSpec("research");

    // 1. Validate snapshotted persona-generator output carries full bio-grounded persona definitions
    const genPersonas = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", "usecases", "persona-generator", "generated-personas.json"),
        "utf-8"
      )
    ) as {
      schema_version: string;
      source_issue: string;
      blind_node_stripped: boolean;
      personas: Array<{
        slug: string;
        frontmatter: {
          name: string;
          default_role: string;
          default_org: string;
          birthday: string;
          hometown: string;
          income: string;
          education: string;
          facsimile?: string;
        };
        archetype: string;
        voice_and_stance: string[];
        evaluation_checklist: string[];
        anti_patterns: string[];
      }>;
    };
    expect(genPersonas.schema_version).toBe("foundry-persona-set-v1");
    expect(genPersonas.source_issue).toMatch(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#[0-9]+$/);
    expect(genPersonas.blind_node_stripped).toBe(true);
    expect(genPersonas.personas.length).toBeGreaterThanOrEqual(3);
    for (const p of genPersonas.personas) {
      expect(p.slug).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/);
      expect(p.frontmatter.name.length).toBeGreaterThan(2);
      expect(p.frontmatter.default_role.length).toBeGreaterThan(2);
      expect(p.frontmatter.default_org.length).toBeGreaterThan(2);
      expect(p.frontmatter.birthday).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(p.frontmatter.hometown.length).toBeGreaterThan(2);
      expect(p.frontmatter.income.length).toBeGreaterThan(2);
      expect(p.frontmatter.education.length).toBeGreaterThan(2);
      expect(p.frontmatter.facsimile).toBeUndefined();
      expect(p.archetype.length).toBeGreaterThan(20);
      expect(p.voice_and_stance.length).toBeGreaterThanOrEqual(3);
      expect(p.evaluation_checklist.length).toBeGreaterThanOrEqual(3);
      expect(p.anti_patterns.length).toBeGreaterThanOrEqual(3);
    }

    const w1 = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", "usecases", "research-paper-panel", "wave1-title-only.json"),
        "utf-8"
      )
    );
    const w2 = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", "usecases", "research-paper-panel", "wave2-full-paper.json"),
        "utf-8"
      )
    );
    expect(validatePersonaPanelPayload(w1)).toEqual([]);
    expect(validatePersonaPanelPayload(w2)).toEqual([]);

    const reactions = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", "usecases", "research-paper-panel", "social-reactions.json"),
        "utf-8"
      )
    ) as {
      shares: { hacker_news: { title: string }; reddit: { subreddit: string; title: string } };
      persona_reactions: Array<{ persona: string; wave1_title_only: string; wave2_full_paper: string }>;
    };
    expect(reactions.shares.hacker_news.title.length).toBeGreaterThan(10);
    expect(reactions.shares.reddit.subreddit).toMatch(/^r\//);
    expect(reactions.persona_reactions.length).toBe(3);

    const faq = fs.readFileSync(
      path.join(REPO_ROOT, "examples", "usecases", "research-paper-panel", "faq.md"),
      "utf-8"
    );
    expect(faq).toContain("### Q:");

    // 2. Evaluate CODEOWNERS and branch protection compliance on live Forgejo repos
    const headers = { Authorization: `token ${e2eUser.token}`, Accept: "application/json" };
    for (const repo of [wiki, research]) {
      const coRes = await fetch(
        `${auth.url}/${repo.owner}/${repo.name}/raw/branch/main/CODEOWNERS`,
        { headers }
      );
      expect(coRes.status, `${repo.name} missing CODEOWNERS`).toBe(200);
      const coText = await coRes.text();
      expect(coText).toContain("@foundry-admin");

      const bpListRes = await fetch(
        `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/branch_protections`,
        { headers: { Authorization: `token ${auth.token}`, Accept: "application/json" } }
      );
      expect(bpListRes.status, `${repo.name} branch_protections list failed`).toBe(200);
      const bpList = (await bpListRes.json()) as Array<{
        rule_name?: string;
        branch_name?: string;
        required_approvals: number;
        enable_merge_whitelist: boolean;
      }>;
      for (const expectedRule of ["main", "release/*", "hotfix/*"]) {
        const bp = bpList.find(
          (b) => b.rule_name === expectedRule || b.branch_name === expectedRule
        );
        expect(bp, `${repo.name} missing branch protection "${expectedRule}"`).toBeDefined();
        expect(bp!.required_approvals).toBeGreaterThanOrEqual(1);
        expect(bp!.enable_merge_whitelist).toBe(true);
      }
      const mainBp = bpList.find((b) => b.rule_name === "main" || b.branch_name === "main") as
        | {
            apply_to_admins?: boolean;
            protected_file_patterns?: string;
            require_signed_commits?: boolean;
          }
        | undefined;
      expect(mainBp?.apply_to_admins).toBe(false);
      expect(mainBp?.protected_file_patterns).toBe("CODEOWNERS");
      expect(mainBp?.require_signed_commits).toBe(false);

      const tpListRes = await fetch(
        `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/tag_protections`,
        { headers: { Authorization: `token ${auth.token}`, Accept: "application/json" } }
      );
      expect(tpListRes.status, `${repo.name} tag_protections list failed`).toBe(200);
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

    // 3. Evaluate Forgejo YAML issue templates declare required schema validations
    for (const tpl of [
      { repo: wiki, file: ".forgejo/ISSUE_TEMPLATE/wiki-entry.yaml" },
      { repo: research, file: ".forgejo/ISSUE_TEMPLATE/deep-research.yaml" },
      { repo: research, file: ".forgejo/ISSUE_TEMPLATE/contemporary-research.yaml" },
    ]) {
      const res = await fetch(
        `${auth.url}/${tpl.repo.owner}/${tpl.repo.name}/raw/branch/main/${tpl.file}`,
        { headers }
      );
      expect(res.status, `Missing ${tpl.file}`).toBe(200);
      const yaml = await res.text();
      expect(yaml).toMatch(/^name:\s+/m);
      expect(yaml).toMatch(/^body:\s*$/m);
      expect(yaml).toContain("required: true");
    }

    // 4. Verify granular "release" security posture reconciles cleanly on an ephemeral repo
    const baseSpec = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "config", "repos.json"), "utf-8")
    ) as {
      profiles: Record<string, unknown>;
      owners: Record<string, unknown>;
      defaults: Record<string, unknown>;
    };
    const tmpRepoName = `release-posture-e2e-${Date.now()}`;
    const tmpSpecPath = path.join(os.tmpdir(), `${tmpRepoName}.json`);
    const tmpSpec = {
      profiles: baseSpec.profiles,
      owners: baseSpec.owners,
      defaults: baseSpec.defaults,
      repositories: [
        {
          name: tmpRepoName,
          description: "Ephemeral E2E repo verifying granular release security posture",
          profile: "release",
        },
      ],
    };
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

      const relBpRes = await fetch(
        `${auth.url}/api/v1/repos/${auth.user}/${tmpRepoName}/branch_protections`,
        { headers: { Authorization: `token ${auth.token}`, Accept: "application/json" } }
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
          "PR Policy Gate / conventional-commits",
          "PR Policy Gate / lfs-and-pins",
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
