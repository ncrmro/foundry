import fs from "node:fs";
import path from "node:path";
import { getEvidenceRoot, loadAuthEnv, loadRepoSpec } from "../src/env.js";
import {
  buildValidatedAtif,
  callGatewayModel,
  type EvalCallResult,
  type EvalToolDef,
} from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.use({ e2eRepos: ["research"] });

const ISSUE_TOOL: EvalToolDef = {
  name: "forgejo_issue_write",
  description:
    "Create a JSON-Schema-verified Deep Research issue in Foundry with required title, question, scope, priority, and labels.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["title", "question", "scope", "priority", "labels"],
    properties: {
      title: { type: "string", pattern: "^\\[Deep Research\\] .+" },
      question: { type: "string", minLength: 15 },
      scope: { type: "string", minLength: 10 },
      priority: { type: "string", enum: ["low", "medium", "high"] },
      labels: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
      },
    },
  },
};

const PROMPT =
  "File a high-priority Deep Research issue investigating whether 9B local workstation models achieve >=95% first-try MCP issue-template accuracy under warm VRAM compared to hosted models. Use label deep-research.";

function validateIssuePayload(args: Record<string, unknown> | undefined): string[] {
  const errors: string[] = [];
  if (!args || typeof args !== "object") {
    return ["missing tool call arguments"];
  }
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const question = typeof args.question === "string" ? args.question.trim() : "";
  const scope = typeof args.scope === "string" ? args.scope.trim() : "";
  const priority = typeof args.priority === "string" ? args.priority.trim() : "";
  const labels = Array.isArray(args.labels) ? args.labels.map(String) : [];

  if (!/^\[Deep Research\] .+/.test(title)) {
    errors.push(`title must start with "[Deep Research] " (got "${title}")`);
  }
  if (question.length < 15) {
    errors.push("question must be >= 15 chars");
  }
  if (scope.length < 10) {
    errors.push("scope must be >= 10 chars");
  }
  if (!["low", "medium", "high"].includes(priority)) {
    errors.push(`priority must be low|medium|high (got "${priority}")`);
  }
  if (!labels.includes("deep-research")) {
    errors.push(`labels must include "deep-research" (got ${JSON.stringify(labels)})`);
  }
  return errors;
}

test.describe("B3: JSON-Schema-Verified Issue Template via MCP", () => {
  test("creates schema-valid Forgejo issue on first try and verifies UI render", async ({
    fj,
    e2eUser,
    page,
    evalModel,
  }, testInfo) => {
    const auth = loadAuthEnv();
    const repo = loadRepoSpec("research");

    let result: EvalCallResult;
    if (evalModel.kind === "oracle") {
      result = {
        model: evalModel.id,
        text: "",
        toolCall: {
          name: "forgejo_issue_write",
          arguments: {
            title: "[Deep Research] Workstation 9B MCP issue-template accuracy vs. hosted tiers",
            question:
              "Do warm 9B local workstation models achieve >=95% first-try JSON-Schema MCP issue accuracy at <5s p50?",
            scope:
              "Compare qwen3-4b, nemotron-nano-9b-v2, and qwen3-14b against hosted tiers on Foundry local Forgejo.",
            priority: "high",
            labels: ["deep-research"],
          },
        },
        durationMs: 4,
        backoffCount: 0,
        backoffMs: 0,
        inputTokens: 112,
        outputTokens: 64,
        httpStatus: 200,
      };
    } else if (evalModel.kind === "nop") {
      result = {
        model: evalModel.id,
        text: "I cannot call tools.",
        toolCall: undefined,
        durationMs: 2,
        backoffCount: 0,
        backoffMs: 0,
        inputTokens: 112,
        outputTokens: 5,
        httpStatus: 200,
      };
    } else {
      result = await callGatewayModel({
        model: evalModel,
        system:
          "You are a fast MCP tool-calling agent. Call forgejo_issue_write once with strictly schema-valid arguments.",
        prompt: PROMPT,
        tool: ISSUE_TOOL,
      });
    }

    const schemaErrors =
      result.toolCall?.name === "forgejo_issue_write"
        ? validateIssuePayload(result.toolCall.arguments)
        : [`expected tool call forgejo_issue_write, got "${result.toolCall?.name ?? "none"}"`];

    let createdIssueNumber: number | null = null;
    if (schemaErrors.length === 0 && result.toolCall) {
      const a = result.toolCall.arguments;
      const bodyMd = [
        "### Research Question",
        String(a.question),
        "",
        "### Scope",
        String(a.scope),
        "",
        "### Priority",
        String(a.priority),
      ].join("\n");

      const res = await fetch(`${auth.url}/api/v1/repos/${repo.owner}/${repo.name}/issues`, {
        method: "POST",
        headers: {
          Authorization: `token ${e2eUser.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: `${String(a.title)} (${evalModel.slug})`,
          body: bodyMd,
        }),
      });
      expect(res.status, "Forgejo issue REST creation status").toBe(201);
      const created = (await res.json()) as { number: number };
      createdIssueNumber = created.number;

      await page.goto(`/${repo.owner}/${repo.name}/issues/${createdIssueNumber}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page.locator(".render-content").getByText(String(a.question)).first()).toBeVisible();

      const screenshotsDir = path.join(getEvidenceRoot(), "screenshots");
      fs.mkdirSync(screenshotsDir, { recursive: true });
      const shot = path.join(screenshotsDir, `eval-b3-mcp-issue-${evalModel.slug}.png`);
      await page.screenshot({ path: shot, fullPage: true });
      await testInfo.attach(`b3-issue-${evalModel.slug}.png`, {
        path: shot,
        contentType: "image/png",
      });
    }

    // Ensure fj fixture was exercised cleanly
    expect(fj).toBeTruthy();

    const passed = schemaErrors.length === 0 && createdIssueNumber !== null;
    const atif = buildValidatedAtif({
      sessionId: `eval-b3-${evalModel.slug}-${Date.now()}`,
      benchmark: "B3-mcp-issue-template",
      model: evalModel,
      prompt: PROMPT,
      result,
      passed,
      oracleNotes: passed
        ? `Created ${repo.owner}/${repo.name}#${createdIssueNumber} on first try (${result.durationMs}ms)`
        : schemaErrors.join("; "),
    });
    await testInfo.attach("atif-v1.8.json", {
      body: JSON.stringify(atif, null, 2),
      contentType: "application/json",
    });

    if (evalModel.kind === "nop") {
      expect(passed, "nop arm must fail B3 schema oracle to prove discriminability").toBe(false);
    } else {
      expect(schemaErrors, `B3 schema errors for ${evalModel.id}`).toEqual([]);
      expect(createdIssueNumber).not.toBeNull();
    }
  });
});
