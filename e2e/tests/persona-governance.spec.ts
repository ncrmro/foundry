import fs from "node:fs";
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

    // 1. Validate snapshotted persona-generator output feeds valid persona slugs into research-paper-panel
    const genPersonas = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "examples", "usecases", "persona-generator", "generated-personas.json"),
        "utf-8"
      )
    ) as { source_issue: string; personas: Array<{ slug: string; role: string }> };
    expect(genPersonas.source_issue).toMatch(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#[0-9]+$/);
    expect(genPersonas.personas.length).toBeGreaterThanOrEqual(3);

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

      const bpRes = await fetch(
        `${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/branch_protections/main`,
        { headers: { Authorization: `token ${auth.token}`, Accept: "application/json" } }
      );
      expect(bpRes.status, `${repo.name} missing main branch protection`).toBe(200);
      const bp = (await bpRes.json()) as { required_approvals: number; enable_merge_whitelist: boolean };
      expect(bp.required_approvals).toBeGreaterThanOrEqual(1);
      expect(bp.enable_merge_whitelist).toBe(true);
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
  });
});
