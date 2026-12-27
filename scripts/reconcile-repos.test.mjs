import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { reconcileRepo, standardizeCiRunnerRunsOn } from "./reconcile-repos.mjs";

describe("standardizeCiRunnerRunsOn", () => {
  it("strips single-quoted hardcoded fallback defaults from vars.CI_RUNNER", () => {
    const input = [
      "jobs:",
      "  build:",
      "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-slim' }}",
      "  test:",
      "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-nano' }}",
      "  lint:",
      "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}",
      "",
    ].join("\n");

    const expected = [
      "jobs:",
      "  build:",
      "    runs-on: ${{ vars.CI_RUNNER }}",
      "  test:",
      "    runs-on: ${{ vars.CI_RUNNER }}",
      "  lint:",
      "    runs-on: ${{ vars.CI_RUNNER }}",
      "",
    ].join("\n");

    assert.equal(standardizeCiRunnerRunsOn(input), expected);
  });

  it("strips double-quoted fallbacks and preserves surrounding quotes and comments", () => {
    const input = [
      "jobs:",
      '  a:',
      '    runs-on: "${{ vars.CI_RUNNER || \'ubuntu-slim\' }}" # pinned via repo var',
      '  b:',
      '    runs-on: ${{ vars.CI_RUNNER || "self-hosted" }}',
      "",
    ].join("\n");

    const expected = [
      "jobs:",
      '  a:',
      '    runs-on: "${{ vars.CI_RUNNER }}" # pinned via repo var',
      '  b:',
      '    runs-on: ${{ vars.CI_RUNNER }}',
      "",
    ].join("\n");

    assert.equal(standardizeCiRunnerRunsOn(input), expected);
  });

  it("leaves already standardized, static, and input-overridden runs-on lines unchanged", () => {
    const input = [
      "jobs:",
      "  standardized:",
      "    runs-on: ${{ vars.CI_RUNNER }}",
      "  static:",
      "    runs-on: self-hosted",
      "  reusable:",
      "    runs-on: ${{ inputs.runner || vars.CI_RUNNER || 'self-hosted' }}",
      "",
    ].join("\n");

    assert.equal(standardizeCiRunnerRunsOn(input), input);
  });
});

async function startMockForgejo(workflowsByName) {
  const requests = [];
  const branches = new Set(["main"]);
  const branchFiles = new Map();
  const pulls = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyRaw = Buffer.concat(chunks).toString("utf8");
      const body = bodyRaw ? JSON.parse(bodyRaw) : null;
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push({ method: req.method, pathname: url.pathname, search: url.search, body });

      const json = (status, data) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };

      const p = url.pathname;
      if (req.method === "GET" && p === "/api/v1/repos/acme/demo") {
        return json(200, {
          name: "demo",
          description: "",
          private: false,
          default_branch: "main",
          has_actions: true,
        });
      }
      if (req.method === "GET" && p === "/api/v1/repos/acme/demo/contents/.forgejo/workflows") {
        return json(
          200,
          Object.keys(workflowsByName).map((name) => ({ name, type: "file" }))
        );
      }
      if (req.method === "GET" && p.startsWith("/api/v1/repos/acme/demo/contents/.forgejo/workflows/")) {
        const name = decodeURIComponent(p.split("/").pop());
        const ref = url.searchParams.get("ref") ?? "main";
        const text = ref === "main" ? workflowsByName[name] : branchFiles.get(`${ref}:${name}`) ?? workflowsByName[name];
        if (text === undefined) return json(404, { message: "not found" });
        return json(200, {
          name,
          sha: `sha-${name}`,
          content: Buffer.from(text, "utf8").toString("base64"),
        });
      }
      if (req.method === "GET" && p.startsWith("/api/v1/repos/acme/demo/branches/")) {
        const name = decodeURIComponent(p.split("/").pop());
        return branches.has(name) ? json(200, { name }) : json(404, { message: "not found" });
      }
      if (req.method === "POST" && p === "/api/v1/repos/acme/demo/branches") {
        branches.add(body.new_branch_name);
        return json(201, { name: body.new_branch_name });
      }
      if (req.method === "PUT" && p.startsWith("/api/v1/repos/acme/demo/contents/.forgejo/workflows/")) {
        const name = decodeURIComponent(p.split("/").pop());
        const decoded = Buffer.from(body.content, "base64").toString("utf8");
        branchFiles.set(`${body.branch}:${name}`, decoded);
        return json(200, { content: { name } });
      }
      if (req.method === "GET" && p === "/api/v1/repos/acme/demo/pulls") {
        return json(200, pulls);
      }
      if (req.method === "POST" && p === "/api/v1/repos/acme/demo/pulls") {
        const pr = { number: pulls.length + 1, title: body.title, head: { ref: body.head } };
        pulls.push(pr);
        return json(201, pr);
      }
      return json(404, { message: `unhandled ${req.method} ${p}` });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    branchFiles,
    pulls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("reconcileRepo workflow CI_RUNNER standardization", () => {
  it("reports workflow_ci_runner_drifted in audit mode without mutating", async () => {
    const mock = await startMockForgejo({
      "validate.yaml": "jobs:\n  check:\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-slim' }}\n",
    });
    try {
      const res = await reconcileRepo(
        mock.baseUrl,
        "test-token",
        { owner: "acme", name: "demo", standardize_ci_runner: true },
        "acme",
        "audit",
        process.cwd()
      );
      assert.equal(res.status, "drift_detected");
      assert.deepEqual(res.drift, ["workflow_ci_runner_drifted:validate.yaml"]);
      assert.deepEqual(res.actions, []);
      assert.equal(mock.pulls.length, 0);
    } finally {
      await mock.close();
    }
  });

  it("reconciles drifted runs-on and opens a PR in reconcile mode", async () => {
    const mock = await startMockForgejo({
      "release.yaml": "jobs:\n  release:\n    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-nano' }}\n",
    });
    try {
      const res = await reconcileRepo(
        mock.baseUrl,
        "test-token",
        { owner: "acme", name: "demo", standardize_ci_runner: true },
        "acme",
        "reconcile",
        process.cwd()
      );
      assert.equal(res.status, "reconciled");
      assert.deepEqual(res.drift, ["workflow_ci_runner_drifted:release.yaml"]);
      assert.ok(res.actions.includes("updated_workflow_ci_runner_branch:release.yaml"));
      assert.ok(res.actions.includes("opened_workflow_pin_pr:#1"));
      assert.equal(
        mock.branchFiles.get("chore/foundry-reconcile-workflow-pins:release.yaml"),
        "jobs:\n  release:\n    runs-on: ${{ vars.CI_RUNNER }}\n"
      );
      assert.equal(mock.pulls[0].title, "chore(ci): standardize runs-on to vars.CI_RUNNER");
    } finally {
      await mock.close();
    }
  });

  it("combines pinned_workflows and reconcile_workflow_files in one PR", async () => {
    const targetSha = "0123456789abcdef0123456789abcdef01234567";
    const mock = await startMockForgejo({
      "ci.yaml": [
        "jobs:",
        "  call:",
        "    uses: acme/shared/.forgejo/workflows/lint.yaml@main",
        "  local:",
        "    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-slim' }}",
        "",
      ].join("\n"),
    });
    try {
      const res = await reconcileRepo(
        mock.baseUrl,
        "test-token",
        {
          owner: "acme",
          name: "demo",
          reconcile_workflow_files: true,
          pinned_workflows: {
            "acme/shared/.forgejo/workflows/lint.yaml": targetSha,
          },
        },
        "acme",
        "reconcile",
        process.cwd()
      );
      assert.equal(res.status, "reconciled");
      assert.deepEqual(res.drift, [
        "workflow_pin_drifted:ci.yaml:acme/shared/.forgejo/workflows/lint.yaml",
        "workflow_ci_runner_drifted:ci.yaml",
      ]);
      const updated = mock.branchFiles.get("chore/foundry-reconcile-workflow-pins:ci.yaml");
      assert.ok(updated.includes(`lint.yaml@${targetSha}`));
      assert.ok(updated.includes("runs-on: ${{ vars.CI_RUNNER }}"));
      assert.equal(mock.pulls[0].title, "chore(ci): reconcile pinned workflow SHAs and vars.CI_RUNNER");
    } finally {
      await mock.close();
    }
  });
});
