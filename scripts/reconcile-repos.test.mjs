import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  mergeSpec,
  parseYaml,
  readContainedSpecFile,
  reconcileWorkflowConcurrencyContent,
  workflowMatchesPattern,
} from "./reconcile-repos.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("inserts missing concurrency block right after name:", () => {
  const input = [
    "name: Validate",
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-slim",
    "",
  ].join("\n");

  const res = reconcileWorkflowConcurrencyContent(input, {
    group: "validate-${{ forgejo.event.pull_request.number || forgejo.ref }}",
    "cancel-in-progress": true,
  });

  assert.equal(res.status, "missing");
  assert.equal(
    res.content,
    [
      "name: Validate",
      "concurrency:",
      "  group: validate-${{ forgejo.event.pull_request.number || forgejo.ref }}",
      "  cancel-in-progress: true",
      "on:",
      "  push:",
      "    branches: [main]",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-slim",
      "",
    ].join("\n")
  );
});

test("replaces drifted concurrency block in-place (e.g. ks-config validate.yml)", () => {
  const input = [
    "name: Validate",
    "concurrency:",
    "  group: validate-${{ forgejo.event.pull_request.number || forgejo.ref }}",
    "  cancel-in-progress: ${{ forgejo.event_name == 'pull_request' }}",
    "'on':",
    "  push:",
    "    branches: [main]",
    "",
  ].join("\n");

  const res = reconcileWorkflowConcurrencyContent(input, {
    group: "validate-${{ forgejo.event.pull_request.number || forgejo.ref }}",
    "cancel-in-progress": true,
  });

  assert.equal(res.status, "drifted");
  assert.match(res.content, /cancel-in-progress: true\n'on':/);
  assert.doesNotMatch(res.content, /event_name == 'pull_request'/);
});

test("detects in-sync concurrency block regardless of YAML quoting", () => {
  const input = [
    "name: Release",
    "concurrency:",
    '  group: "release-${{ forgejo.ref_name }}"',
    "  cancel-in-progress: false",
    "on:",
    "  push:",
    "    branches: [main]",
    "",
  ].join("\n");

  const res = reconcileWorkflowConcurrencyContent(input, {
    group: "release-${{ forgejo.ref_name }}",
    "cancel-in-progress": false,
  });

  assert.equal(res.status, "in_sync");
  assert.equal(res.content, input);
});

test("mergeSpec inherits and overrides workflow_concurrency and allows opt-out", () => {
  const defaults = {
    workflow_concurrency: {
      validate: { group: "validate-${{ forgejo.ref }}", "cancel-in-progress": true },
      release: { group: "release-${{ forgejo.ref_name }}", "cancel-in-progress": false },
      agent: { group: "agent-${{ forgejo.ref }}", "cancel-in-progress": false },
    },
  };
  const repo = {
    name: "custom",
    workflow_concurrency: {
      agent: false,
      release: { group: "release-main", "cancel-in-progress": false },
    },
  };

  const merged = mergeSpec(defaults, repo, {});
  assert.equal(merged.workflow_concurrency.validate["cancel-in-progress"], true);
  assert.equal(merged.workflow_concurrency.release.group, "release-main");
  assert.equal(merged.workflow_concurrency.agent, false);
});

test("repos.example.yaml parses workflow_concurrency and allowed_workflows defaults cleanly", () => {
  const raw = fs.readFileSync(
    path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/repos.example.yaml"),
    "utf-8"
  );
  const doc = parseYaml(raw);
  assert.deepEqual(doc.defaults.allowed_workflows, ["agent", "validate", "release", "cron-*"]);
  assert.equal(doc.defaults.prune_disallowed_workflows, false);
  assert.equal(doc.defaults.reconcile_workflow_files, false);
  assert.equal(doc.defaults.fail_on_drift_warnings, false);
  assert.equal(doc.defaults.workflow_concurrency.validate["cancel-in-progress"], true);
  assert.equal(doc.defaults.workflow_concurrency.release["cancel-in-progress"], false);
  assert.equal(doc.defaults.workflow_concurrency.agent["cancel-in-progress"], false);
  assert.equal(doc.defaults.workflow_concurrency["cron-*"]["cancel-in-progress"], false);
});

test("workflowMatchesPattern supports exact names and cron-* wildcard prefix", () => {
  assert.equal(workflowMatchesPattern("validate", "validate"), true);
  assert.equal(workflowMatchesPattern("cron-fleet-audit", "cron-*"), true);
  assert.equal(workflowMatchesPattern("cron-daily-review", "cron-*.yaml"), true);
  assert.equal(workflowMatchesPattern("fleet-audit", "cron-*"), false);
});

test("starter workflow templates are idempotent under default workflow_concurrency", () => {
  const rawSpec = fs.readFileSync(
    path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/repos.example.yaml"),
    "utf-8"
  );
  const wc = parseYaml(rawSpec).defaults.workflow_concurrency;
  const pairs = [
    ["templates/workflows/validate.yaml", wc.validate],
    ["templates/workflows/release.yaml", wc.release],
    ["templates/workflows/agent.yaml", wc.agent],
    ["templates/workflows/cron-template.yaml", wc["cron-*"]],
  ];
  for (const [rel, policy] of pairs) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8");
    const res = reconcileWorkflowConcurrencyContent(content, policy);
    assert.equal(res.status, "in_sync", `${rel} should be in_sync with repos.example.yaml`);
  }
});

test("mergeSpec appends extra_allowed_workflows additively without replacing defaults", () => {
  const defaults = { allowed_workflows: ["agent", "validate", "release", "cron-*"] };
  const repo = { name: "foundry", extra_allowed_workflows: ["map-reduce", "pr-policy-gate"] };
  const merged = mergeSpec(defaults, repo, {});
  assert.deepEqual(merged.allowed_workflows, ["agent", "validate", "release", "cron-*"]);
  assert.deepEqual(merged.extra_allowed_workflows, ["map-reduce", "pr-policy-gate"]);
});

test("reconcileWorkflowConcurrencyContent preserves comments before next key, handles multiline name and ---", () => {
  const withComment = [
    "name: Validate",
    "concurrency:",
    "  group: old",
    "  cancel-in-progress: false",
    "# Keep this comment above on:",
    "on:",
    "  push:",
    "",
  ].join("\n");
  const r1 = reconcileWorkflowConcurrencyContent(withComment, {
    group: "new",
    "cancel-in-progress": "true",
  });
  assert.equal(r1.status, "drifted");
  assert.match(r1.content, /cancel-in-progress: true\n# Keep this comment above on:\non:/);

  const multilineName = ["name: >-", "  Long Workflow", "  Name", "on:", "  push:", ""].join("\n");
  const r2 = reconcileWorkflowConcurrencyContent(multilineName, {
    group: "validate",
    "cancel-in-progress": true,
  });
  assert.equal(r2.status, "missing");
  assert.match(r2.content, /  Name\nconcurrency:\n  group: validate\n  cancel-in-progress: true\non:/);

  const docSep = ["---", "on:", "  push:", ""].join("\n");
  const r3 = reconcileWorkflowConcurrencyContent(docSep, {
    group: "validate",
    "cancel-in-progress": true,
  });
  assert.equal(r3.status, "missing");
  assert.match(r3.content, /^---\nconcurrency:/);
});

test("readContainedSpecFile rejects traversal and missing files", () => {
  const specDir = path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler");
  assert.throws(() => readContainedSpecFile(specDir, "../../../../package.json"), /escapes spec directory/);
  assert.throws(() => readContainedSpecFile(specDir, "does-not-exist.yaml"), /does not exist/);
  assert.throws(() => readContainedSpecFile(specDir, "files"), /not a regular file/);
});
