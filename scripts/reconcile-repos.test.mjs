import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  mergeSpec,
  parseYaml,
  readContainedSpecFile,
  reconcilePinnedWorkflowsContent,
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

test("reconcilePinnedWorkflowsContent pins both reusable workflows and composite actions cleanly", () => {
  const wantMirrorSha = "c2234f7f10f9060fe7d3c7466ce4dac72f0a0be0";
  const wantCfSha = "0123456789abcdef0123456789abcdef01234567";
  const input = [
    "name: Deploy and Mirror",
    "jobs:",
    "  mirror:",
    "    uses: ks/foundry-actions/.forgejo/workflows/mirror-github.yaml@8b314aaf6f02b74868102b8a981f9370585c7e18 # keep comment",
    "  deploy:",
    "    runs-on: ${{ vars.CI_RUNNER }}",
    "    steps:",
    "      - uses: ks/actions/cloudflare-oidc-deploy@main",
    "      - name: Qualified URL composite action",
    "        uses: 'https://git.example.com/ks/actions/cloudflare-oidc-deploy@v1' # pinned",
    "      # uses: ks/actions/cloudflare-oidc-deploy@do-not-touch",
    "",
  ].join("\n");

  const pins = {
    "ks/foundry-actions/.forgejo/workflows/mirror-github.yaml": wantMirrorSha,
    "ks/actions/cloudflare-oidc-deploy": wantCfSha,
  };

  const res = reconcilePinnedWorkflowsContent(input, pins, {
    trustedHosts: ["git.example.com"],
  });
  assert.equal(res.status, "drifted");
  assert.equal(res.drifted.length, 3);
  assert.match(
    res.content,
    new RegExp(`uses: ks/foundry-actions/.forgejo/workflows/mirror-github.yaml@${wantMirrorSha} # keep comment`)
  );
  assert.match(res.content, new RegExp(`- uses: ks/actions/cloudflare-oidc-deploy@${wantCfSha}\\n`));
  assert.match(
    res.content,
    new RegExp(`uses: 'https://git.example.com/ks/actions/cloudflare-oidc-deploy@${wantCfSha}' # pinned`)
  );
  assert.match(res.content, /# uses: ks\/actions\/cloudflare-oidc-deploy@do-not-touch/);

  // Idempotent on second pass
  const second = reconcilePinnedWorkflowsContent(res.content, pins, {
    trustedHosts: ["git.example.com"],
  });
  assert.equal(second.status, "in_sync");
  assert.equal(second.content, res.content);
  assert.deepEqual(second.drifted, []);
});

test("reconcilePinnedWorkflowsContent never rewrites uses: inside multiline YAML block scalars", () => {
  const wantSha = "0123456789abcdef0123456789abcdef01234567";
  const input = [
    "name: Script With Embedded YAML",
    "jobs:",
    "  test:",
    "    runs-on: ${{ vars.CI_RUNNER }}",
    "    steps:",
    "      - name: Generate sample workflow",
    "        run: |",
    "          cat <<'EOF' > /tmp/sample.yaml",
    "          uses: org/actions/deploy@main",
    "          - uses: org/actions/deploy@v1",
    "",
    "          uses: https://git.example.com/org/actions/deploy@main",
    "          EOF",
    "      - run: >-",
    "          echo 'uses: org/actions/deploy@main'",
    "          uses: org/actions/deploy@v2",
    "      - uses: org/actions/deploy@main",
    "",
  ].join("\n");

  const res = reconcilePinnedWorkflowsContent(
    input,
    { "org/actions/deploy": wantSha },
    { trustedHosts: ["git.example.com"] }
  );

  assert.equal(res.status, "drifted");
  assert.equal(res.drifted.length, 1);
  assert.match(res.content, /          uses: org\/actions\/deploy@main\n/);
  assert.match(res.content, /          - uses: org\/actions\/deploy@v1\n/);
  assert.match(res.content, /          uses: https:\/\/git\.example\.com\/org\/actions\/deploy@main\n/);
  assert.match(res.content, /          uses: org\/actions\/deploy@v2\n/);
  assert.match(res.content, new RegExp(`      - uses: org/actions/deploy@${wantSha}\\n`));
});

test("reconcilePinnedWorkflowsContent leaves unrelated external hostnames untouched", () => {
  const wantSha = "fedcba9876543210fedcba9876543210fedcba98";
  const input = [
    "name: Host Safety",
    "jobs:",
    "  check:",
    "    runs-on: ${{ vars.CI_RUNNER }}",
    "    steps:",
    "      - uses: org/actions/deploy@main",
    "      - uses: https://git.example.com/org/actions/deploy@v1",
    "      - uses: https://evil.example/org/actions/deploy@v1",
    "      - uses: https://github.com/org/actions/deploy@v1",
    "",
  ].join("\n");

  // Without trustedHosts, only bare local ref matches
  const bareOnly = reconcilePinnedWorkflowsContent(input, { "org/actions/deploy": wantSha });
  assert.equal(bareOnly.status, "drifted");
  assert.equal(bareOnly.drifted.length, 1);
  assert.match(bareOnly.content, new RegExp(`- uses: org/actions/deploy@${wantSha}\\n`));
  assert.match(bareOnly.content, /- uses: https:\/\/git\.example\.com\/org\/actions\/deploy@v1\n/);
  assert.match(bareOnly.content, /- uses: https:\/\/evil\.example\/org\/actions\/deploy@v1\n/);
  assert.match(bareOnly.content, /- uses: https:\/\/github\.com\/org\/actions\/deploy@v1\n/);

  // With explicit trustedHosts, only bare + trusted host match; untrusted hosts remain untouched
  const withTrusted = reconcilePinnedWorkflowsContent(
    input,
    { "org/actions/deploy": wantSha },
    { trustedHosts: ["https://git.example.com"] }
  );
  assert.equal(withTrusted.status, "drifted");
  assert.equal(withTrusted.drifted.length, 2);
  assert.match(withTrusted.content, new RegExp(`- uses: https://git\\.example\\.com/org/actions/deploy@${wantSha}\\n`));
  assert.match(withTrusted.content, /- uses: https:\/\/evil\.example\/org\/actions\/deploy@v1\n/);
  assert.match(withTrusted.content, /- uses: https:\/\/github\.com\/org\/actions\/deploy@v1\n/);

  // Explicit URL-qualified pin matches only that exact host
  const urlPin = reconcilePinnedWorkflowsContent(input, {
    "https://git.example.com/org/actions/deploy": wantSha,
  });
  assert.equal(urlPin.status, "drifted");
  assert.equal(urlPin.drifted.length, 1);
  assert.match(urlPin.content, new RegExp(`- uses: https://git\\.example\\.com/org/actions/deploy@${wantSha}\\n`));
  assert.match(urlPin.content, /- uses: org\/actions\/deploy@main\n/);
  assert.match(urlPin.content, /- uses: https:\/\/evil\.example\/org\/actions\/deploy@v1\n/);
});

test("reconcilePinnedWorkflowsContent rejects non-40-hex commit SHAs", () => {
  const sample = "jobs:\n  a:\n    uses: org/actions/deploy@main\n";
  for (const badPin of [
    "main",
    "v1.0.0",
    "abcdef1234",
    "0123456789ABCDEF0123456789ABCDEF01234567",
    "0123456789abcdef0123456789abcdef0123456g",
    "0123456789abcdef0123456789abcdef012345678",
  ]) {
    assert.throws(
      () => reconcilePinnedWorkflowsContent(sample, { "org/actions/deploy": badPin }),
      /Invalid pinned_workflows SHA/
    );
  }
});

test("mergeSpec inherits, overrides, and allows false tombstone opt-out for pinned_workflows", () => {
  const defaults = {
    pinned_workflows: {
      "ks/foundry-actions/.forgejo/workflows/mirror-github.yaml": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "ks/actions/cloudflare-oidc-deploy": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  };
  const repo = {
    name: "website",
    pinned_workflows: {
      "ks/foundry-actions/.forgejo/workflows/mirror-github.yaml": false,
      "ks/actions/cloudflare-oidc-deploy": "cccccccccccccccccccccccccccccccccccccccc",
    },
  };
  const merged = mergeSpec(defaults, repo, {});
  assert.equal(merged.pinned_workflows["ks/foundry-actions/.forgejo/workflows/mirror-github.yaml"], false);
  assert.equal(merged.pinned_workflows["ks/actions/cloudflare-oidc-deploy"], "cccccccccccccccccccccccccccccccccccccccc");
});
