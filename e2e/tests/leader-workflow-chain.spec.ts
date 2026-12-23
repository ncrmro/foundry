import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import { loadAuthEnv } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILES_DIR = path.join(REPO_ROOT, "docs", "runbooks", "k8s", "base", "files");

test.describe("Leader Agent -> Child 3-Step Map-Reduce Analysis Workflow Chain", () => {
  test("leader-dispatch.yaml invokes map-reduce-analysis.yaml live on Forgejo and matches leader/worker/analyst ATIF", async () => {
    const auth = loadAuthEnv();
    const adminHeaders = {
      Authorization: `token ${auth.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };

    // 1. Validate canonical ATIF-v1.8 trajectory contains explicit leader, map-worker, and reduce-analyst roles
    const atif = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "examples", "atif", "leader-workflow-chain.atif.json"), "utf-8")
    ) as {
      steps: Array<{ source: string; extra?: { agent_role?: string; stage?: string } }>;
    };
    expect(validateAtifLeaf(atif)).toEqual([]);
    const roles = atif.steps.map((s) => s.extra?.agent_role).filter(Boolean);
    expect(roles.filter((r) => r === "leader").length).toBe(2);
    expect(roles.filter((r) => r === "map-worker").length).toBe(3);
    expect(roles.filter((r) => r === "reduce-analyst").length).toBe(1);

    // 2. Create ephemeral Forgejo repo, seed both workflows + FORGEJO_TOKEN secret
    const repoName = `leader-chain-e2e-${Date.now()}`;
    const createRes = await fetch(`${auth.url}/api/v1/user/repos`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: repoName,
        auto_init: true,
        default_branch: "main",
        private: false,
      }),
    });
    expect(createRes.status).toBe(201);

    try {
      const rp = `${auth.url}/api/v1/repos/${auth.user}/${repoName}`;
      for (const wf of ["map-reduce-analysis.yaml", "leader-dispatch.yaml"]) {
        const content = fs.readFileSync(path.join(FILES_DIR, wf), "utf-8");
        const putRes = await fetch(`${rp}/contents/.forgejo/workflows/${wf}`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            branch: "main",
            content: Buffer.from(content, "utf-8").toString("base64"),
            message: `ci: seed ${wf}`,
          }),
        });
        expect(putRes.status, `Failed to seed ${wf}`).toBe(201);
      }

      const secretRes = await fetch(`${rp}/actions/secrets/FOUNDRY_DISPATCH_TOKEN`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ data: auth.token }),
      });
      expect([201, 204]).toContain(secretRes.status);

      // 3. Dispatch ONLY the leader workflow; it must dynamically invoke the 3-step child map-reduce workflow
      const runTag = `e2e-${Date.now()}`;
      const dispatchRes = await fetch(
        `${rp}/actions/workflows/leader-dispatch.yaml/dispatches`,
        {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            ref: "main",
            inputs: { child_workflow: "map-reduce-analysis.yaml", run_tag: runTag },
          }),
        }
      );
      expect(dispatchRes.status, "leader-dispatch.yaml dispatch failed").toBe(204);

      // 4. Poll until BOTH leader-dispatch.yaml (leader) AND map-reduce-analysis.yaml (plan + 3 map + analyze) succeed
      await expect
        .poll(
          async () => {
            const tasksRes = await fetch(`${rp}/actions/tasks`, { headers: adminHeaders });
            if (tasksRes.status !== 200) return "fetch_error";
            const data = (await tasksRes.json()) as {
              workflow_runs?: Array<{ workflow_id?: string; name?: string; status?: string }>;
            };
            const runs = data.workflow_runs ?? [];
            const leaderOk = runs.some(
              (r) => r.workflow_id === "leader-dispatch.yaml" && r.status === "success"
            );
            const planOk = runs.some(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                r.name === "plan" &&
                r.status === "success"
            );
            const mapCount = runs.filter(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                (r.name ?? "").startsWith("map") &&
                r.status === "success"
            ).length;
            const analyzeOk = runs.some(
              (r) =>
                r.workflow_id === "map-reduce-analysis.yaml" &&
                r.name === "analyze" &&
                r.status === "success"
            );
            if (leaderOk && planOk && mapCount >= 3 && analyzeOk) return "all_success";
            return `leader=${leaderOk},plan=${planOk},map=${mapCount},analyze=${analyzeOk}`;
          },
          { timeout: 90_000, intervals: [1500, 2000] }
        )
        .toBe("all_success");
    } finally {
      await fetch(`${auth.url}/api/v1/repos/${auth.user}/${repoName}`, {
        method: "DELETE",
        headers: { Authorization: `token ${auth.token}` },
      });
    }
  });
});
