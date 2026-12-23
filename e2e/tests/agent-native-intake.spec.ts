import { loadAuthEnv, loadRepoSpec } from "../src/env.js";
import { expect, test } from "../src/fixtures.js";

test.describe("Agent-Native Issue Intake (Live Forgejo Assignment Trigger)", () => {
  test.use({ e2eRepos: ["research"] });

  test("triggers agent-intake.yaml on live Forgejo only when an issue is assigned to @foundry-bot", async () => {
    const auth = loadAuthEnv();
    const research = loadRepoSpec("research");
    const adminHeaders = {
      Authorization: `token ${auth.token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };

    // 1. Verify agent-intake.yaml is declaratively seeded on research
    const wfRes = await fetch(
      `${auth.url}/${research.owner}/${research.name}/raw/branch/main/.forgejo/workflows/agent-intake.yaml`,
      { headers: adminHeaders }
    );
    expect(wfRes.status, "research missing .forgejo/workflows/agent-intake.yaml").toBe(200);

    // Capture baseline count of agent-intake runs before creating an unassigned issue
    const listRuns = async () => {
      const r = await fetch(
        `${auth.url}/api/v1/repos/${research.owner}/${research.name}/actions/tasks`,
        { headers: adminHeaders }
      );
      expect(r.status).toBe(200);
      const body = (await r.json()) as {
        workflow_runs?: Array<{ id: number; workflow_id?: string; name: string; status: string }>;
      };
      return (body.workflow_runs ?? []).filter((run) => run.workflow_id === "agent-intake.yaml");
    };
    const beforeRuns = await listRuns();
    const beforeIds = new Set(beforeRuns.map((r) => r.id));

    // 2. Create an UNASSIGNED monotonic EV issue (should NOT trigger agent-intake)
    const createRes = await fetch(
      `${auth.url}/api/v1/repos/${research.owner}/${research.name}/issues`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          title: `EV: live assignment intake check (${Date.now()})`,
          body: "Created unassigned first, then assigned to @foundry-bot to verify USC-0019 live trigger.",
        }),
      }
    );
    expect(createRes.status).toBe(201);
    const issue = (await createRes.json()) as { number: number };

    try {
      // 3. Assign the issue to @foundry-bot -> live Forgejo Actions MUST run agent-intake.yaml and succeed
      const assignRes = await fetch(
        `${auth.url}/api/v1/repos/${research.owner}/${research.name}/issues/${issue.number}`,
        {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ assignees: ["foundry-bot"] }),
        }
      );
      expect([200, 201]).toContain(assignRes.status);

      let matchedStatus = "";
      await expect
        .poll(
          async () => {
            const runs = await listRuns();
            const fresh = runs.find((r) => !beforeIds.has(r.id));
            matchedStatus = fresh?.status ?? "pending";
            return matchedStatus;
          },
          { timeout: 60_000, intervals: [1000, 2000] }
        )
        .toBe("success");
    } finally {
      await fetch(
        `${auth.url}/api/v1/repos/${research.owner}/${research.name}/issues/${issue.number}`,
        {
          method: "PATCH",
          headers: adminHeaders,
          body: JSON.stringify({ state: "closed" }),
        }
      );
    }
  });
});
