import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  applyLayer,
  createClient,
  encodePathSegments,
  isProtectedPathError,
  listWorkflowFiles,
  loadSpecs,
  mapWithConcurrency,
  mergeSpec,
  parseYaml,
  probeOwnerKind,
  probeServerSigningKeys,
  probeUserSshKeys,
  readContainedSpecFile,
  reconcileCodeownersContent,
  reconcileOrg,
  reconcilePinnedWorkflowsContent,
  reconcileRepo,
  reconcileRepoWithReport,
  reconcileUser,
  reconcileWorkflowConcurrencyContent,
  resolveCodeownersRules,
  resolveRepoSpec,
  validateSpecDoc,
  workflowMatchesPattern,
} from "./reconcile-repos.mjs";
import { runReadOnlyAudit } from "../docs/runbooks/k8s/reconciler/examples/audit-example.mjs";
import { hasRequiredOrgWriteScope } from "../compose/bootstrap.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function withMockForgejo(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let rawBody = "";
    for await (const chunk of req) rawBody += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    let parsedBody = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const entry = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      searchParams: url.searchParams,
      body: parsedBody,
      headers: req.headers,
    };
    requests.push(entry);

    const reply = await handler(entry);
    const status = reply?.status ?? 200;
    const contentType = reply?.contentType ?? "application/json";
    res.writeHead(status, { "Content-Type": contentType });
    if (reply?.raw !== undefined) {
      res.end(reply.raw);
    } else if (reply?.json !== undefined) {
      res.end(JSON.stringify(reply.json));
    } else {
      res.end("");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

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

test("repos.example.yaml parses workflow_concurrency, allowed_workflows, and globstar patterns cleanly", () => {
  const raw = fs.readFileSync(
    path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/repos.example.yaml"),
    "utf-8"
  );
  const doc = validateSpecDoc(parseYaml(raw), "repos.example.yaml");
  assert.deepEqual(doc.defaults.allowed_workflows, ["agent", "validate", "release", "cron-*"]);
  assert.equal(doc.defaults.prune_disallowed_workflows, false);
  assert.equal(doc.defaults.reconcile_workflow_files, false);
  assert.equal(doc.defaults.fail_on_drift_warnings, false);
  assert.equal(doc.defaults.workflow_concurrency.validate["cancel-in-progress"], true);
  assert.equal(doc.defaults.workflow_concurrency.release["cancel-in-progress"], false);
  assert.equal(doc.defaults.workflow_concurrency.agent["cancel-in-progress"], false);
  assert.equal(doc.defaults.workflow_concurrency["cron-*"]["cancel-in-progress"], false);
  assert.match(doc.profiles.release.branch_protection.protected_file_patterns, /\.forgejo\/workflows\/\*\*/);
  assert.doesNotMatch(doc.profiles.release.branch_protection.protected_file_patterns, /\/workflows\/\*(?:;|$)/);
});

test("workflowMatchesPattern supports exact names and cron-* wildcard prefix", () => {
  assert.equal(workflowMatchesPattern("validate", "validate"), true);
  assert.equal(workflowMatchesPattern("cron-fleet-audit", "cron-*"), true);
  assert.equal(workflowMatchesPattern("cron-daily-review", "cron-*.yaml"), true);
  assert.equal(workflowMatchesPattern("fleet-audit", "cron-*"), false);
});

test("single_cron_workflow is an optional boolean policy", () => {
  assert.throws(
    () => validateSpecDoc({ defaults: { single_cron_workflow: "true" } }),
    /"single_cron_workflow" must be a boolean/
  );
});

test("reconcileRepo reports duplicate cron files and keeps PR and audit-only pruning read-only", async () => {
  const repoPath = "/api/v1/repos/org/app";
  const workflowPath = `${repoPath}/contents/.forgejo/workflows`;
  const files = ["cron-fleet.yaml", "cron-fleet.yml", "legacy.yml"];
  await withMockForgejo(
    (req) => {
      if (req.pathname === repoPath && req.method === "GET") {
        return { json: { name: "app", default_branch: "main" } };
      }
      if (req.pathname === workflowPath && req.method === "GET") {
        return { json: files.map((name) => ({ type: "file", name, sha: `sha-${name}` })) };
      }
      if (req.pathname === `${workflowPath}/legacy.yml` && req.method === "DELETE") {
        return { json: {} };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl, requests }) => {
      const client = createClient(baseUrl, "tok");
      const spec = {
        owner: "org",
        name: "app",
        allowed_workflows: ["agent", "validate", "release", "cron-*"],
        single_cron_workflow: true,
        prune_disallowed_workflows: true,
      };
      for (const [mode, writePolicy] of [
        ["audit", { delivery: "direct" }],
        ["reconcile", { delivery: "pr" }],
        ["reconcile", { delivery: "direct", reconcile_workflow_files: false }],
      ]) {
        const result = await reconcileRepo(client, { ...spec, ...writePolicy }, "org", mode, REPO_ROOT);
        assert.deepEqual(result.actions, []);
        assert.ok(result.drift.includes("workflow_disallowed:.forgejo/workflows/legacy.yml"));
        assert.ok(result.warnings.includes(
          "workflow_multiple_cron_files:.forgejo/workflows/cron-fleet.yaml,.forgejo/workflows/cron-fleet.yml"
        ));
      }
      assert.ok(requests.every((req) => req.method === "GET"));

      const direct = await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
      assert.deepEqual(direct.actions, ["deleted_workflow:.forgejo/workflows/legacy.yml"]);
      const deletes = requests.filter((req) => req.method === "DELETE");
      assert.equal(deletes.length, 1);
      assert.equal(deletes[0].body.sha, "sha-legacy.yml");
    }
  );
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
  const wantCfSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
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

  const bareOnly = reconcilePinnedWorkflowsContent(input, { "org/actions/deploy": wantSha });
  assert.equal(bareOnly.status, "drifted");
  assert.equal(bareOnly.drifted.length, 1);
  assert.match(bareOnly.content, new RegExp(`- uses: org/actions/deploy@${wantSha}\\n`));
  assert.match(bareOnly.content, /- uses: https:\/\/git\.example\.com\/org\/actions\/deploy@v1\n/);
  assert.match(bareOnly.content, /- uses: https:\/\/evil\.example\/org\/actions\/deploy@v1\n/);
  assert.match(bareOnly.content, /- uses: https:\/\/github\.com\/org\/actions\/deploy@v1\n/);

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

  const urlPin = reconcilePinnedWorkflowsContent(input, {
    "https://git.example.com/org/actions/deploy": wantSha,
  });
  assert.equal(urlPin.status, "drifted");
  assert.equal(urlPin.drifted.length, 1);
  assert.match(urlPin.content, new RegExp(`- uses: https://git\\.example\\.com/org/actions/deploy@${wantSha}\\n`));
  assert.match(urlPin.content, /- uses: org\/actions\/deploy@main\n/);
  assert.match(urlPin.content, /- uses: https:\/\/evil\.example\/org\/actions\/deploy@v1\n/);
});

test("reconcilePinnedWorkflowsContent accepts 40-hex and 64-hex SHAs and rejects invalid SHAs", () => {
  const sample = "jobs:\n  a:\n    uses: org/actions/deploy@main\n";
  const sha40 = "0123456789abcdef0123456789abcdef01234567";
  const sha64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  assert.equal(reconcilePinnedWorkflowsContent(sample, { "org/actions/deploy": sha40 }).status, "drifted");
  assert.equal(reconcilePinnedWorkflowsContent(sample, { "org/actions/deploy": sha64 }).status, "drifted");

  for (const badPin of [
    "main",
    "v1.0.0",
    "abcdef1234",
    "0123456789ABCDEF0123456789ABCDEF01234567",
    "0123456789abcdef0123456789abcdef0123456g",
    "0123456789abcdef0123456789abcdef012345678",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde",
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

// ---------------------------------------------------------------------------
// New fail-closed parser, layering, settings, scale, signing-key & audit tests
// ---------------------------------------------------------------------------

test("parseYaml fails closed on unsupported YAML syntax and mis-indented lines", () => {
  assert.throws(() => parseYaml("body: |-\n  hello\n"), /Unsupported YAML block scalar/);
  assert.throws(() => parseYaml("body: >-\n  hello\n"), /Unsupported YAML block scalar/);
  assert.throws(() => parseYaml("body: >\n  hello\n"), /Unsupported YAML block scalar/);
  assert.throws(() => parseYaml("base: &b\n  owner: org\n"), /Unsupported YAML anchor/);
  assert.throws(() => parseYaml("alias: *b\n"), /Unsupported YAML anchor/);
  assert.throws(() => parseYaml("defaults:\n  <<: *b\n"), /Unsupported YAML merge key/);
  assert.throws(() => parseYaml("settings: { private: true }\n"), /Unsupported YAML flow mapping/);
  assert.throws(() => parseYaml("items: [{ a: 1 }]\n"), /Unsupported YAML flow mapping/);
  assert.throws(() => parseYaml("defaults:\n  owner: org\n   bad_indent: true\n"), /Unexpected indentation/);
  assert.throws(() => parseYaml("defaults:\n\towner: org\n"), /tab indentation/);
  assert.throws(() => parseYaml("a: 1\n---\nb: 2\n"), /multi-document/);

  // Empty `{}` and literal `|` remain valid
  const ok = parseYaml("defaults:\n  settings: {}\n  seed_files:\n    CODEOWNERS: |\n      * @org/team\n");
  assert.deepEqual(ok.defaults.settings, {});
  assert.equal(ok.defaults.seed_files.CODEOWNERS, "* @org/team\n");
});

test("parseYaml handles quoted commas in inline lists and preserves all-digit 40/64-char SHAs", () => {
  const numericSha40 = "0123456789012345678901234567890123456789";
  const numericSha64 = "1234567890123456789012345678901234567890123456789012345678901234";
  const parsed = parseYaml(
    [
      'tags: ["a,b", \'c, d\', "e, f, g", plain]',
      "pinned_workflows:",
      `  org/repo/a: ${numericSha40}`,
      `  org/repo/b: ${numericSha64}`,
      "count: 42",
      "zero: 0",
    ].join("\n")
  );

  assert.deepEqual(parsed.tags, ["a,b", "c, d", "e, f, g", "plain"]);
  assert.strictEqual(parsed.pinned_workflows["org/repo/a"], numericSha40);
  assert.strictEqual(parsed.pinned_workflows["org/repo/b"], numericSha64);
  assert.strictEqual(parsed.count, 42);
  assert.strictEqual(parsed.zero, 0);
});

test("validateSpecDoc rejects unknown keys identically for YAML and JSON, with full JSON parity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-parity-"));
  try {
    const badYaml = path.join(tmpDir, "bad.yaml");
    fs.writeFileSync(badYaml, "defaults:\n  owner: org\n  not_a_real_key: true\nrepositories: []\n");
    assert.throws(() => loadSpecs(badYaml), /Unknown config key "not_a_real_key"/);

    const badJson = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badJson, JSON.stringify({ unknown_root: true }));
    assert.throws(() => loadSpecs(badJson), /Unknown top-level spec key "unknown_root"/);

    const specObj = {
      profiles: {
        strict: {
          settings: { allow_squash_merge: true, default_merge_style: "squash" },
          audit: { require_oidc: true, nested: { a: 1 } },
        },
      },
      defaults: { owner: "example-org", profile: "strict", delivery: "pr" },
      repositories: [{ name: "app", settings: { private: true }, audit: { nested: { b: 2 } } }],
    };
    const jsonPath = path.join(tmpDir, "repos.json");
    const yamlPath = path.join(tmpDir, "repos.yaml");
    fs.writeFileSync(jsonPath, JSON.stringify(specObj, null, 2));
    fs.writeFileSync(
      yamlPath,
      [
        "profiles:",
        "  strict:",
        "    settings:",
        "      allow_squash_merge: true",
        "      default_merge_style: squash",
        "    audit:",
        "      require_oidc: true",
        "      nested:",
        "        a: 1",
        "defaults:",
        "  owner: example-org",
        "  profile: strict",
        "  delivery: pr",
        "repositories:",
        "  - name: app",
        "    settings:",
        "      private: true",
        "    audit:",
        "      nested:",
        "        b: 2",
        "",
      ].join("\n")
    );

    const fromJson = loadSpecs(jsonPath);
    const fromYaml = loadSpecs(yamlPath);
    assert.deepEqual(fromYaml.repositories, fromJson.repositories);
    assert.deepEqual(fromYaml.repositories[0].audit, { require_oidc: true, nested: { a: 1, b: 2 } });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("loadSpecs layers *.spec.{yaml,json} lexically and handles Kubernetes ConfigMap ..data/ symlinks", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-k8s-cm-"));
  try {
    // Simulate K8s ConfigMap mount layout:
    //   /spec/..2026_12_26_19_00_00.123456789/{00-..., 50-..., 90-..., CODEOWNERS}
    //   /spec/..data -> ..2026_12_26_19_00_00.123456789
    //   /spec/<file> -> ..data/<file>
    const mountDir = path.join(tmpRoot, "spec");
    const tsDir = path.join(mountDir, "..2026_12_26_19_00_00.123456789");
    fs.mkdirSync(tsDir, { recursive: true });

    const files = {
      "00-profiles.spec.yaml": [
        "profiles:",
        "  strict:",
        "    settings:",
        "      allow_squash_merge: true",
        "      allow_merge_commits: false",
        "    audit:",
        "      tier: base",
        "      checks:",
        "        globstar: true",
        "",
      ].join("\n"),
      "50-org.spec.yaml": [
        "defaults:",
        "  owner: example-org",
        "  profile: strict",
        "  seed_file_refs:",
        "    .forgejo/CODEOWNERS: CODEOWNERS",
        "profiles:",
        "  strict:",
        "    settings:",
        "      default_merge_style: squash",
        "    audit:",
        "      checks:",
        "        cron: true",
        "",
      ].join("\n"),
      "90-repos.spec.json": JSON.stringify({
        repositories: [
          {
            name: "service-a",
            audit: { owner_team: "platform", checks: { oidc: true } },
          },
        ],
      }),
      CODEOWNERS: "* @example-org/platform\n",
    };

    for (const [fname, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tsDir, fname), content, "utf-8");
    }
    fs.symlinkSync("..2026_12_26_19_00_00.123456789", path.join(mountDir, "..data"));
    for (const fname of Object.keys(files)) {
      fs.symlinkSync(path.join("..data", fname), path.join(mountDir, fname));
    }

    const loaded = loadSpecs(mountDir);
    assert.equal(loaded.files.length, 3);
    assert.equal(loaded.specDir, fs.realpathSync(tsDir));
    assert.equal(loaded.repositories.length, 1);
    const repo = loaded.repositories[0];
    assert.equal(repo.owner, "example-org");
    assert.deepEqual(repo.settings, {
      allow_squash_merge: true,
      allow_merge_commits: false,
      default_merge_style: "squash",
    });
    assert.deepEqual(repo.audit, {
      tier: "base",
      owner_team: "platform",
      checks: { globstar: true, cron: true, oidc: true },
    });

    // Must read sibling file inside ConfigMap cleanly and STILL reject traversal
    assert.equal(readContainedSpecFile(loaded.specDir, "CODEOWNERS"), "* @example-org/platform\n");
    assert.equal(readContainedSpecFile(mountDir, "CODEOWNERS"), "* @example-org/platform\n");
    assert.throws(() => readContainedSpecFile(loaded.specDir, "../../etc/passwd"), /does not exist|escapes/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("loadSpecs loads docs/runbooks/k8s/reconciler/examples 3-layer reference examples cleanly", () => {
  const examplesDir = path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/examples");
  const loaded = loadSpecs(examplesDir);
  assert.equal(loaded.files.length, 3);
  assert.deepEqual(
    loaded.repositories.map((r) => `${r.owner}/${r.name}`),
    ["example-org/docs-site", "example-org/app-service", "example-org/release-platform"]
  );
  const rel = loaded.repositories[2];
  assert.equal(rel.settings.default_merge_style, "squash");
  assert.equal(rel.audit.require_oidc_signing, true);
  assert.equal(rel.audit.require_oidc_hashivault_key, true);
  assert.equal(rel.audit.require_globstar_workflow_protection, true);
});

test("reconcileRepo patches only explicit settings, validates unknown keys, and never sends audit:", async () => {
  const patchedPayloads = [];
  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app") {
        return {
          json: {
            name: "app",
            default_branch: "trunk",
            description: "Keep my custom description",
            private: true,
            has_actions: true,
            allow_squash_merge: false,
            allow_merge_commits: true,
            default_merge_style: "merge",
            default_delete_branch_after_merge: false,
            archived: false,
            mirror: false,
            empty: false,
          },
        };
      }
      if (req.method === "PATCH" && req.pathname === "/api/v1/repos/org/app") {
        patchedPayloads.push(req.body);
        return { json: {} };
      }
      return { status: 404, json: { message: "not found" } };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      const spec = resolveRepoSpec(
        { owner: "org", audit: { custom: true } },
        {
          name: "app",
          settings: {
            allow_squash_merge: true,
            default_merge_style: "squash",
            default_delete_branch_after_merge: true,
          },
          audit: { tier: "strict" },
        }
      );

      const res = await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
      assert.equal(res.status, "reconciled");
      assert.equal(patchedPayloads.length, 1);
      // Omitted description, private, default_branch, has_actions MUST NOT be in PATCH
      assert.deepEqual(patchedPayloads[0], {
        allow_squash_merge: true,
        default_merge_style: "squash",
        default_delete_branch_after_merge: true,
      });
      assert.equal("audit" in patchedPayloads[0], false);

      // Unknown Forgejo setting key fails closed
      const badSpec = resolveRepoSpec(
        { owner: "org" },
        { name: "app", settings: { nonexistent_forgejo_field: true } }
      );
      await assert.rejects(
        () => reconcileRepo(client, badSpec, "org", "reconcile", REPO_ROOT),
        /Unknown Forgejo repository setting "nonexistent_forgejo_field"/
      );
    }
  );
});

test("reconcileRepo skips archived, mirror, and empty repos cleanly with zero mutations", async () => {
  for (const flag of ["archived", "mirror", "empty"]) {
    await withMockForgejo(
      (req) => {
        if (req.method === "GET" && req.pathname === `/api/v1/repos/org/${flag}-repo`) {
          return {
            json: {
              name: `${flag}-repo`,
              default_branch: "main",
              archived: flag === "archived",
              mirror: flag === "mirror",
              empty: flag === "empty",
            },
          };
        }
        throw new Error(`Unexpected request for skipped repo: ${req.method} ${req.pathname}`);
      },
      async ({ baseUrl, requests }) => {
        const client = createClient(baseUrl, "tok");
        const res = await reconcileRepo(
          client,
          { owner: "org", name: `${flag}-repo`, settings: { has_actions: true } },
          "org",
          "reconcile",
          REPO_ROOT
        );
        assert.equal(res.status, "skipped");
        assert.equal(res.skip_reason, flag);
        assert.equal(requests.length, 1);
      }
    );
  }
});

test("reconcileRepo respects seed_file_refs create-if-missing and converts protected-path 403/422 to warnings", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-seed-"));
  fs.writeFileSync(path.join(tmpDir, "co.txt"), "* @org/admins\n");
  fs.writeFileSync(path.join(tmpDir, "wf.yaml"), "name: WF\n");
  try {
    await withMockForgejo(
      (req) => {
        if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app") {
          return { json: { name: "app", default_branch: "main", archived: false, mirror: false, empty: false } };
        }
        // Existing seed file -> MUST NOT be overwritten
        if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/contents/CODEOWNERS") {
          return {
            json: { sha: "oldsha", content: Buffer.from("* @custom-owner\n").toString("base64") },
          };
        }
        // Missing protected workflow file -> POST returns 422 ErrFilePathProtected
        if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/contents/.forgejo/workflows/wf.yaml") {
          return { status: 404, json: { message: "not found" } };
        }
        if (req.method === "POST" && req.pathname === "/api/v1/repos/org/app/contents/.forgejo/workflows/wf.yaml") {
          return { status: 422, json: { message: "ErrFilePathProtected: path is protected" } };
        }
        if (req.method === "PUT" && req.pathname === "/api/v1/repos/org/app/contents/CODEOWNERS") {
          throw new Error("seed_file_refs must NEVER overwrite existing CODEOWNERS");
        }
        return { status: 404, json: { message: "not found" } };
      },
      async ({ baseUrl }) => {
        const client = createClient(baseUrl, "tok");
        const res = await reconcileRepo(
          client,
          {
            owner: "org",
            name: "app",
            seed_file_refs: { CODEOWNERS: "co.txt" },
            file_refs: { ".forgejo/workflows/wf.yaml": "wf.yaml" },
          },
          "org",
          "reconcile",
          tmpDir
        );
        assert.equal(res.status, "reconciled_with_warnings");
        assert.equal(res.warnings.length, 1);
        assert.match(res.warnings[0], /^file_write_blocked:\.forgejo\/workflows\/wf\.yaml/);
        assert.equal(isProtectedPathError({ status: 422, message: "ErrFilePathProtected" }), true);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Forgejo paths preserve slashes and encode reserved characters within segments", () => {
  assert.equal(encodePathSegments("chore/foundry-reconcile-files"), "chore/foundry-reconcile-files");
  assert.equal(encodePathSegments("team #1/docs?/a b"), "team%20%231/docs%3F/a%20b");
});

test("reconcileRepo supports delivery: pr without auto-merging and is idempotent on open PR", async () => {
  let branchCreated = false;
  let prCreated = 0;
  let branchFileContent = null;
  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app") {
        return { json: { name: "app", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/contents/.forgejo/CODEOWNERS") {
        const ref = req.searchParams.get("ref");
        if (ref === "main") return { status: 404, json: { message: "not found" } };
        if (branchFileContent !== null) {
          return { json: { sha: "bsha1", content: Buffer.from(branchFileContent).toString("base64") } };
        }
        return { status: 404, json: { message: "not found" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/branches/chore/foundry-reconcile-files") {
        return branchCreated ? { json: { name: "chore/foundry-reconcile-files" } } : { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/org/app/branches") {
        branchCreated = true;
        return { status: 201, json: { name: req.body.new_branch_name } };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/org/app/contents/.forgejo/CODEOWNERS") {
        assert.equal(req.body.branch, "chore/foundry-reconcile-files");
        branchFileContent = Buffer.from(req.body.content, "base64").toString("utf-8");
        return { status: 201, json: {} };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/pulls") {
        return {
          json: prCreated > 0 ? [{ number: 7, head: { ref: "chore/foundry-reconcile-files", repo_id: 1 }, base: { ref: "main", repo_id: 1 } }] : [],
        };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/org/app/pulls") {
        prCreated++;
        return { status: 201, json: { number: 7 } };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.pathname}${req.search}`);
    },
    async ({ baseUrl }) => {
      const client = createClient(baseUrl, "tok");
      const spec = {
        owner: "org",
        name: "app",
        delivery: "pr",
        seed_files: { ".forgejo/CODEOWNERS": "* @org/maintainers\n" },
      };
      const first = await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
      assert.ok(first.actions.includes("opened_files_pr:#7"));
      assert.equal(prCreated, 1);

      // Re-run while PR is still open -> zero duplicate PRs, zero merge calls
      const second = await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
      assert.equal(prCreated, 1);
      assert.equal(second.actions.length, 0);
    }
  );
});

test("reconcileRepo paginates list endpoints and reuses listWorkflowFiles with zero 404 probes", async () => {
  const wfGets = [];
  const labelPages = [
    Array.from({ length: 50 }, (_, i) => ({ name: `lbl-${i}` })),
    [{ name: "lbl-50" }, { name: "target-label" }],
  ];
  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app") {
        return { json: { name: "app", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/labels") {
        const page = Number(req.searchParams.get("page") ?? "1");
        return { json: labelPages[page - 1] ?? [] };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/app/contents/.forgejo/workflows") {
        return {
          json: [{ type: "file", name: "validate.yml", sha: "s1" }],
        };
      }
      if (req.method === "GET" && req.pathname.startsWith("/api/v1/repos/org/app/contents/.forgejo/workflows/")) {
        wfGets.push(req.pathname);
        if (req.pathname.endsWith("/validate.yml")) {
          const content = "name: Validate\nconcurrency:\n  group: v\n  cancel-in-progress: true\non:\n  push:\n";
          return { json: { sha: "s1", content: Buffer.from(content).toString("base64") } };
        }
        return { status: 404, json: { message: "not found" } };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient(baseUrl, "tok");
      const listed = await listWorkflowFiles(client, "org", "app", "main");
      assert.deepEqual(listed, [{ name: "validate.yml", path: ".forgejo/workflows/validate.yml", stem: "validate", sha: "s1" }]);

      const res = await reconcileRepo(
        client,
        {
          owner: "org",
          name: "app",
          labels: [{ name: "target-label" }],
          workflow_concurrency: {
            validate: { group: "v", "cancel-in-progress": true },
            release: { group: "r", "cancel-in-progress": false },
          },
        },
        "org",
        "audit",
        REPO_ROOT
      );
      assert.equal(res.status, "in_sync");
      // Found `target-label` on page 2 and ONLY fetched `validate.yml` (never probed `validate.yaml` or `release.yaml`/`release.yml`!)
      assert.deepEqual(wfGets, ["/api/v1/repos/org/app/contents/.forgejo/workflows/validate.yml"]);
    }
  );
});

test("signing-key preflight blocks require_signed_commits when unconfigured (cached once), allows when configured or overridden", async () => {
  // Case 1: unconfigured signing keys -> cached single probe across 2 repos, refuses to flip true
  let probeCalls = 0;
  const createdBps = [];
  await withMockForgejo(
    (req) => {
      if (req.pathname === "/api/v1/signing-key.gpg" || req.pathname === "/api/v1/signing-key.ssh") {
        probeCalls++;
        return { status: 200, contentType: "text/plain", raw: "" };
      }
      if (req.method === "GET" && req.pathname.startsWith("/api/v1/repos/org/")) {
        if (req.pathname.endsWith("/branch_protections")) return { json: [] };
        return { json: { name: "r", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "POST" && req.pathname.endsWith("/branch_protections")) {
        createdBps.push(req.body);
        return { status: 201, json: req.body };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient(baseUrl, "tok");
      const bpSpec = { branch_name: "main", require_signed_commits: true };
      const r1 = await reconcileRepo(client, { owner: "org", name: "r1", branch_protection: bpSpec }, "org", "reconcile", REPO_ROOT);
      const r2 = await reconcileRepo(client, { owner: "org", name: "r2", branch_protection: bpSpec }, "org", "reconcile", REPO_ROOT);
      assert.equal(probeCalls, 2); // 1 GPG + 1 SSH across BOTH repos (cached!)
      assert.match(r1.warnings[0], /^signing_key_unconfigured:main/);
      assert.match(r2.warnings[0], /^signing_key_unconfigured:main/);
      assert.equal(createdBps[0].require_signed_commits, false);
      assert.equal(createdBps[1].require_signed_commits, false);

      // Explicit override allows flipping require_signed_commits=true
      const r3 = await reconcileRepo(
        client,
        { owner: "org", name: "r3", branch_protection: bpSpec },
        "org",
        "reconcile",
        REPO_ROOT,
        { allowUnconfiguredSigningKey: true }
      );
      assert.equal(r3.warnings.length, 0);
      assert.equal(createdBps[2].require_signed_commits, true);
    }
  );

  // Case 2: SSH signing key configured -> enables require_signed_commits=true cleanly
  const enabledBps = [];
  await withMockForgejo(
    (req) => {
      if (req.pathname === "/api/v1/signing-key.gpg") return { status: 404, contentType: "text/plain", raw: "" };
      if (req.pathname === "/api/v1/signing-key.ssh") {
        return { status: 200, contentType: "text/plain", raw: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey forgejo@example.com\n" };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/signed") {
        return { json: { name: "signed", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/signed/branch_protections") return { json: [] };
      if (req.method === "POST" && req.pathname === "/api/v1/repos/org/signed/branch_protections") {
        enabledBps.push(req.body);
        return { status: 201, json: req.body };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient(baseUrl, "tok");
      const probed = await probeServerSigningKeys(client);
      assert.equal(probed.configured, true);
      assert.ok(probed.ssh);
      const r = await reconcileRepo(
        client,
        { owner: "org", name: "signed", branch_protection: { branch_name: "main", require_signed_commits: true } },
        "org",
        "reconcile",
        REPO_ROOT
      );
      assert.equal(r.warnings.length, 0);
      assert.equal(enabledBps[0].require_signed_commits, true);
    }
  );
});

test("mapWithConcurrency enforces concurrency ceiling and CLI isolates per-repo errors", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return n * 10;
  });
  assert.equal(maxInFlight, 2);
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);

  // CLI fault isolation: repo-bad returns 500, repo-good still gets reconciled, exit code 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-isolation-"));
  const specPath = path.join(tmpDir, "repos.json");
  fs.writeFileSync(
    specPath,
    JSON.stringify({
      defaults: { owner: "org" },
      repositories: [
        { name: "repo-bad", settings: { allow_squash_merge: true } },
        { name: "repo-good", settings: { allow_squash_merge: true } },
      ],
    })
  );
  let patchedGood = false;
  try {
    await withMockForgejo(
      (req) => {
        if (req.pathname === "/api/v1/user") return { json: { login: "org" } };
        if (req.pathname === "/api/v1/repos/org/repo-bad") return { status: 500, json: { message: "boom" } };
        if (req.method === "GET" && req.pathname === "/api/v1/repos/org/repo-good") {
          return {
            json: { name: "repo-good", default_branch: "main", allow_squash_merge: false, archived: false, mirror: false, empty: false },
          };
        }
        if (req.method === "PATCH" && req.pathname === "/api/v1/repos/org/repo-good") {
          patchedGood = true;
          return { json: {} };
        }
        return { status: 404, json: {} };
      },
      async ({ baseUrl }) => {
        let exitCode = 0;
        let stdout = "";
        try {
          const res = await execFileAsync(
            "node",
            [
              path.join(REPO_ROOT, "scripts/reconcile-repos.mjs"),
              "--spec",
              specPath,
              "--mode",
              "reconcile",
              "--concurrency",
              "2",
              "--url",
              baseUrl,
              "--token",
              "tok",
            ],
            { encoding: "utf-8" }
          );
          stdout = String(res.stdout ?? "");
        } catch (err) {
          exitCode = err.code;
          stdout = String(err.stdout ?? "");
        }
        assert.equal(exitCode, 1);
        assert.equal(patchedGood, true);
        assert.match(stdout, /errors=1/);
        assert.match(stdout, /org\/repo-good: status=reconciled/);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("examples/audit-example.mjs detects globstar trap, cron concurrency, OIDC tlog, and signing-key gaps", async () => {
  const examplesDir = path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/examples");
  await withMockForgejo(
    (req) => {
      if (req.pathname === "/api/v1/signing-key.gpg" || req.pathname === "/api/v1/signing-key.ssh") {
        return { status: 404, contentType: "text/plain", raw: "" };
      }
      if (req.method === "GET" && req.pathname.startsWith("/api/v1/repos/example-org/")) {
        if (req.pathname.endsWith("/branch_protections")) {
          if (req.pathname.includes("release-platform")) {
            return {
              json: [
                {
                  rule_name: "main",
                  protected_file_patterns: "CODEOWNERS;.forgejo/workflows/*",
                  require_signed_commits: true,
                },
              ],
            };
          }
          return { json: [] };
        }
        if (req.pathname.endsWith("/contents/.forgejo/workflows")) {
          if (req.pathname.includes("release-platform")) {
            return { json: [{ type: "file", name: "cron-sign.yaml", sha: "s1" }] };
          }
          return { status: 404, json: {} };
        }
        if (req.pathname.endsWith("/contents/.forgejo/workflows/cron-sign.yaml")) {
          const badWf = [
            "name: Cron Sign",
            "on:",
            "  schedule:",
            "    - cron: '0 * * * *'",
            "jobs:",
            "  sign:",
            "    runs-on: ubuntu-slim",
            "    steps:",
            "      - run: cosign sign --yes example.com/img@sha256:abc",
            "",
          ].join("\n");
          return { json: { sha: "s1", content: Buffer.from(badWf).toString("base64") } };
        }
        return { json: { name: "r", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "read-only-token" });
      const report = await runReadOnlyAudit({ specPath: examplesDir, client });
      assert.equal(report.reposAudited, 3);
      assert.equal(report.signingKeys.configured, false);
      const checks = new Set(report.findings.map((f) => f.check));
      assert.ok(checks.has("globstar_trap"));
      assert.ok(checks.has("cron_concurrency"));
      assert.ok(checks.has("cron_timeout"));
      assert.ok(checks.has("oidc_cosign_tlog"));
      assert.ok(checks.has("oidc_cosign_kms"));
      assert.ok(checks.has("server_signing_keys"));
    }
  );
});

test("applyLayer keeps explicit settings and does not invent defaults", () => {
  const merged = applyLayer({ owner: "org" }, { name: "repo-a" });
  assert.equal(merged.settings, undefined);
  assert.equal(merged.private, undefined);
  assert.equal(merged.description, undefined);
});

test("examples/kustomization.yaml composes 3-layer behavior: merge overlay and patches FORGEJO_URL", async (t) => {
  try {
    await execFileAsync("kubectl", ["version", "--client"]);
  } catch {
    t.skip("kubectl not available");
    return;
  }
  const tmpOverlay = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-kustomize-ex-"));
  const examplesDir = path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/examples");
  const baseDir = path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler");
  try {
    for (const f of ["50-downstream-policy.spec.yaml", "90-repos.spec.yaml"]) {
      fs.copyFileSync(path.join(examplesDir, f), path.join(tmpOverlay, f));
    }
    const rawKust = fs
      .readFileSync(path.join(examplesDir, "kustomization.yaml"), "utf-8")
      .replace(
        "https://git.example.com/example-org/foundry.git//docs/runbooks/k8s/reconciler?ref=main",
        path.relative(tmpOverlay, baseDir)
      );
    fs.writeFileSync(path.join(tmpOverlay, "kustomization.yaml"), rawKust, "utf-8");

    const { stdout } = await execFileAsync("kubectl", ["kustomize", tmpOverlay], { encoding: "utf-8" });
    assert.match(stdout, /00-profiles\.spec\.yaml:/);
    assert.match(stdout, /50-downstream-policy\.spec\.yaml:/);
    assert.match(stdout, /90-repos\.spec\.yaml:/);
    assert.match(stdout, /mountPath: \/spec/);
    assert.match(stdout, /- --spec\n\s+- \/spec/);
    const urlMatches = stdout.match(/value: https:\/\/git\.example\.com/g) ?? [];
    assert.equal(urlMatches.length, 2, "FORGEJO_URL strategic-merge patch must apply to both Job and CronJob");
  } finally {
    fs.rmSync(tmpOverlay, { recursive: true, force: true });
  }
});

test("probeUserSshKeys caches per user and required_signing_users flags missing/unverified keys alongside actions_variables", async () => {
  const vars = new Map([["FOUNDRY_SIGNING_FORMAT", "gpg"]]);
  const keyHits = new Map();

  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/signed-app") {
        return {
          json: {
            name: "signed-app",
            default_branch: "main",
            has_actions: true,
            allow_squash_merge: true,
            allow_merge_commits: false,
            allow_rebase: false,
            allow_rebase_explicit: false,
            allow_rebase_update: true,
            default_merge_style: "squash",
            default_delete_branch_after_merge: true,
          },
        };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org/signed-app/branch_protections") {
        return { json: [] };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/org/signed-app/branch_protections") {
        return { status: 201, json: req.body };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/signing-key.gpg") {
        return { status: 404, raw: "" };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/signing-key.ssh") {
        return {
          status: 200,
          contentType: "text/plain",
          raw: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleServerKey forgejo@example.com\n",
        };
      }
      if (req.method === "GET" && req.pathname.startsWith("/api/v1/users/")) {
        const user = decodeURIComponent(req.pathname.split("/")[4]);
        keyHits.set(user, (keyHits.get(user) ?? 0) + 1);
        if (user === "bot-verified") {
          return { json: [{ id: 1, key: "ssh-ed25519 AAAA...", verified: true }] };
        }
        if (user === "bot-unverified") {
          return { json: [{ id: 2, key: "ssh-ed25519 AAAA...", verified: false }] };
        }
        if (user === "bot-unknown") {
          return { json: [{ id: 3, key: "ssh-ed25519 CCCC..." }] };
        }
        return { json: [] };
      }
      if (req.method === "GET" && req.pathname.startsWith("/api/v1/repos/org/signed-app/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        if (!vars.has(name)) return { status: 404, json: { message: "not found" } };
        return { json: { name, data: vars.get(name) } };
      }
      if (req.method === "POST" && req.pathname.startsWith("/api/v1/repos/org/signed-app/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        vars.set(name, req.body.value);
        return { status: 201, json: { name, data: req.body.value } };
      }
      if (req.method === "PUT" && req.pathname.startsWith("/api/v1/repos/org/signed-app/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        vars.set(name, req.body.value);
        return { status: 204 };
      }
      return { status: 404, json: { message: `unhandled ${req.method} ${req.pathname}` } };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "test-token" });
      const loaded = loadSpecs(path.join(REPO_ROOT, "docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml"));
      assert.ok(loaded.profiles["signed-gitops"], "00-profiles.spec.yaml must define signed-gitops profile");

      const spec = resolveRepoSpec(
        { owner: "org" },
        {
          name: "signed-app",
          profile: "signed-gitops",
          required_signing_users: ["bot-verified", "bot-unverified", "bot-unknown", "bot-missing"],
        },
        loaded.profiles
      );

      const res = await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
      assert.equal(res.status, "reconciled_with_warnings");
      assert.ok(res.actions.includes("created_branch_protection:main"));
      assert.ok(res.actions.includes("updated_actions_var:FOUNDRY_SIGNING_FORMAT"));
      assert.ok(res.actions.includes("created_actions_var:FOUNDRY_REQUIRE_SIGNED_COMMITS"));
      assert.equal(vars.get("FOUNDRY_SIGNING_FORMAT"), "ssh");
      assert.equal(vars.get("FOUNDRY_REQUIRE_SIGNED_COMMITS"), "true");

      assert.ok(!res.warnings.some((w) => w.includes("bot-verified")));
      assert.ok(res.warnings.some((w) => w.startsWith("signing_user_key_unverified:bot-unverified")));
      assert.ok(res.warnings.some((w) => w.startsWith("signing_user_key_verification_unknown:bot-unknown")));
      assert.ok(res.warnings.some((w) => w.startsWith("signing_user_key_missing:bot-missing")));

      // Verify per-client caching of probeUserSshKeys
      await probeUserSshKeys(client, "bot-verified");
      assert.equal(keyHits.get("bot-verified"), 1);
    }
  );
});

test("organizations and users scopes reconcile AGENT_RUNNER/CI_RUNNER/AI_GATEWAY_MODEL/SOFTWARE_FACTORY_ENABLED in audit & reconcile modes with layering", async () => {
  const orgVars = new Map([
    ["org-a", new Map([["AGENT_RUNNER", "stale-runner"], ["LEGACY_VAR", "old"]])],
  ]);
  const userVars = new Map([["CI_RUNNER", "ubuntu-nano"]]);
  const repoVars = new Map([["SOFTWARE_FACTORY_ENABLED", "true"]]);
  const mutations = [];

  await withMockForgejo(
    (req) => {
      if (req.method !== "GET") mutations.push(`${req.method} ${req.pathname}`);
      if (req.method === "GET" && req.pathname === "/api/v1/user") {
        return { json: { login: "alice" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/org-a") {
        return { json: { username: "org-a" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/org-missing") {
        return { status: 404, json: { message: "not found" } };
      }
      if (req.pathname.startsWith("/api/v1/orgs/org-a/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        const m = orgVars.get("org-a");
        if (req.method === "GET") {
          return m.has(name) ? { json: { name, data: m.get(name) } } : { status: 404, json: {} };
        }
        if (req.method === "POST" || req.method === "PUT") {
          m.set(name, req.body.value);
          return { status: 204 };
        }
        if (req.method === "DELETE") {
          m.delete(name);
          return { status: 204 };
        }
      }
      if (req.pathname.startsWith("/api/v1/user/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        if (req.method === "GET") {
          return userVars.has(name) ? { json: { name, data: userVars.get(name) } } : { status: 404, json: {} };
        }
        if (req.method === "POST" || req.method === "PUT") {
          userVars.set(name, req.body.value);
          return { status: 204 };
        }
        if (req.method === "DELETE") {
          userVars.delete(name);
          return { status: 204 };
        }
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/org-a/app") {
        return { json: { name: "app", default_branch: "main", has_actions: true } };
      }
      if (req.pathname.startsWith("/api/v1/repos/org-a/app/actions/variables/")) {
        const name = decodeURIComponent(req.pathname.split("/").pop());
        if (req.method === "GET") {
          return repoVars.has(name) ? { json: { name, data: repoVars.get(name) } } : { status: 404, json: {} };
        }
        if (req.method === "POST" || req.method === "PUT") {
          repoVars.set(name, req.body.value);
          return { status: 204 };
        }
        if (req.method === "DELETE") {
          repoVars.delete(name);
          return { status: 204 };
        }
      }
      return { status: 404, json: { message: `unhandled ${req.method} ${req.pathname}` } };
    },
    async ({ baseUrl }) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-scoped-vars-"));
      try {
        fs.writeFileSync(
          path.join(tmpDir, "10-base.spec.yaml"),
          [
            "organizations:",
            "  org-a:",
            "    actions_variables:",
            "      AGENT_RUNNER: ubuntu-slim-spark",
            "      CI_RUNNER: ubuntu-slim",
            "      AI_GATEWAY_MODEL: model-a",
            "users:",
            "  alice:",
            "    actions_variables:",
            "      AGENT_RUNNER: ubuntu-slim-spark",
            "      CI_RUNNER: ubuntu-slim",
            "",
          ].join("\n"),
          "utf-8"
        );
        fs.writeFileSync(
          path.join(tmpDir, "90-override.spec.yaml"),
          [
            "organizations:",
            "  org-a:",
            "    actions_variables:",
            "      AGENT_RUNNER: ubuntu-slim",
            "      AI_GATEWAY_MODEL: model-b",
            "    delete_actions_variables: [LEGACY_VAR]",
            "repositories:",
            "  - owner: org-a",
            "    name: app",
            "    actions_variables:",
            "      SOFTWARE_FACTORY_ENABLED: false",
            "",
          ].join("\n"),
          "utf-8"
        );

        const loaded = loadSpecs(tmpDir);
        assert.equal(loaded.organizations["org-a"].actions_variables.AGENT_RUNNER, "ubuntu-slim");
        assert.equal(loaded.organizations["org-a"].actions_variables.AI_GATEWAY_MODEL, "model-b");
        assert.equal(loaded.organizations["org-a"].actions_variables.CI_RUNNER, "ubuntu-slim");
        assert.equal(loaded.repositories[0].actions_variables.SOFTWARE_FACTORY_ENABLED, false);

        const client = createClient({ baseUrl, token: "test-token" });

        // Audit mode: zero mutations, detects drift across org/user/repo
        const orgAudit = await reconcileOrg(client, "org-a", loaded.organizations["org-a"], "audit");
        assert.equal(orgAudit.status, "drift_detected");
        assert.ok(orgAudit.drift.includes("org_actions_var_drifted:AGENT_RUNNER"));
        assert.ok(orgAudit.drift.includes("org_actions_var_missing:CI_RUNNER"));
        assert.ok(orgAudit.drift.includes("org_actions_var_missing:AI_GATEWAY_MODEL"));
        assert.ok(orgAudit.drift.includes("org_actions_var_unexpected:LEGACY_VAR"));

        const missingOrgRes = await reconcileOrg(
          client,
          "org-missing",
          { actions_variables: { CI_RUNNER: "ubuntu-slim" } },
          "audit"
        );
        assert.equal(missingOrgRes.status, "error");
        assert.match(missingOrgRes.error, /^org_missing:org-missing/);

        const mismatchUserRes = await reconcileUser(
          client,
          "other-user",
          { actions_variables: { AGENT_RUNNER: "ubuntu-slim" } },
          "alice",
          "audit"
        );
        assert.equal(mismatchUserRes.status, "error");
        assert.match(mismatchUserRes.error, /^user_actions_var_owner_mismatch:other-user/);

        const userAudit = await reconcileUser(client, "alice", loaded.users.alice, "alice", "audit");
        assert.equal(userAudit.status, "drift_detected");
        assert.ok(userAudit.drift.includes("user_actions_var_missing:AGENT_RUNNER"));
        assert.ok(userAudit.drift.includes("user_actions_var_drifted:CI_RUNNER"));
        assert.equal(mutations.length, 0, "audit mode must perform zero mutating requests");

        // CLI audit exits 2 on drift
        const reconcilerBin = path.join(REPO_ROOT, "scripts", "reconcile-repos.mjs");
        let auditExit = 0;
        try {
          await execFileAsync("node", [reconcilerBin, "--spec", tmpDir, "--mode", "audit", "--url", baseUrl, "--token", "test-token"]);
        } catch (err) {
          auditExit = err.code;
        }
        assert.equal(auditExit, 2, "CLI --mode audit must exit 2 when org/user/repo vars drift");
        assert.equal(mutations.length, 0, "CLI --mode audit must perform zero mutations");

        // CLI reconcile converges all 3 scopes
        const { stdout: recOut } = await execFileAsync("node", [
          reconcilerBin, "--spec", tmpDir, "--mode", "reconcile", "--url", baseUrl, "--token", "test-token",
        ]);
        assert.match(recOut, /orgs=1 users=1/);
        assert.equal(orgVars.get("org-a").get("AGENT_RUNNER"), "ubuntu-slim");
        assert.equal(orgVars.get("org-a").get("CI_RUNNER"), "ubuntu-slim");
        assert.equal(orgVars.get("org-a").get("AI_GATEWAY_MODEL"), "model-b");
        assert.equal(orgVars.get("org-a").has("LEGACY_VAR"), false);
        assert.equal(userVars.get("AGENT_RUNNER"), "ubuntu-slim-spark");
        assert.equal(userVars.get("CI_RUNNER"), "ubuntu-slim");
        assert.equal(repoVars.get("SOFTWARE_FACTORY_ENABLED"), "false");

        // Subsequent CLI audit exits 0 with drift=0
        const { stdout: cleanAudit } = await execFileAsync("node", [
          reconcilerBin, "--spec", tmpDir, "--mode", "audit", "--url", baseUrl, "--token", "test-token",
        ]);
        assert.match(cleanAudit, /drift=0/);

        // Fail-closed CLI exit 1 tests (zero other drift) for missing org and mismatched user scopes
        const missingOrgSpec = path.join(tmpDir, "missing-org.yaml");
        fs.writeFileSync(
          missingOrgSpec,
          "organizations:\n  org-missing:\n    actions_variables:\n      CI_RUNNER: ubuntu-slim\n",
          "utf-8"
        );
        for (const mode of ["audit", "reconcile"]) {
          let exitCode = 0;
          try {
            await execFileAsync("node", [reconcilerBin, "--spec", missingOrgSpec, "--mode", mode, "--url", baseUrl, "--token", "test-token"]);
          } catch (err) {
            exitCode = err.code;
          }
          assert.equal(exitCode, 1, `CLI --mode ${mode} must exit 1 on missing org scope`);
        }

        const mismatchUserSpec = path.join(tmpDir, "mismatch-user.yaml");
        fs.writeFileSync(
          mismatchUserSpec,
          "users:\n  other-user:\n    actions_variables:\n      AGENT_RUNNER: ubuntu-slim\n",
          "utf-8"
        );
        for (const mode of ["audit", "reconcile"]) {
          let exitCode = 0;
          try {
            await execFileAsync("node", [reconcilerBin, "--spec", mismatchUserSpec, "--mode", mode, "--url", baseUrl, "--token", "test-token"]);
          } catch (err) {
            exitCode = err.code;
          }
          assert.equal(exitCode, 1, `CLI --mode ${mode} must exit 1 on mismatched user scope`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});

test("compose/bootstrap.mjs hasRequiredOrgWriteScope rejects read-only org tokens (403) and accepts write:organization (404)", async () => {
  const makeStubFetch = (status) => async (url, init) => {
    assert.equal(init.method, "DELETE");
    assert.match(String(url), /\/api\/v1\/orgs\/__foundry_scope_probe_nonexistent__$/);
    return { status };
  };
  assert.equal(await hasRequiredOrgWriteScope("http://127.0.0.1:3000", "ro-token", makeStubFetch(403)), false);
  assert.equal(await hasRequiredOrgWriteScope("http://127.0.0.1:3000", "expired-token", makeStubFetch(401)), false);
  assert.equal(await hasRequiredOrgWriteScope("http://127.0.0.1:3000", "rw-token", makeStubFetch(404)), true);
});

test("explicit collaborator grants audit without writes and converge once", async () => {
  let permission = "none";
  let writes = 0;
  const client = {request: async (method, path, body) => {
    if (path === "/repos/org/app") return {default_branch: "main"};
    if (path.endsWith("/permission")) return {permission};
    assert.equal(method, "PUT");
    assert.equal(path, "/repos/org/app/collaborators/foundry-review");
    writes++;
    permission = body.permission;
  }};
  const spec = {owner:"org", name:"app", collaborators:{"foundry-review":"read"}};
  const audit = await reconcileRepo(client, spec, "org", "audit", REPO_ROOT);
  assert.ok(audit.drift.includes("collaborator:foundry-review:read"));
  assert.equal(writes, 0);
  await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
  await reconcileRepo(client, spec, "org", "reconcile", REPO_ROOT);
  assert.equal(writes, 1);
});

test("reconcileCodeownersContent preserves unmanaged path rules after managed block and converges in one pass", () => {
  const existing = ".* @ncrmro\n# Repo-specific docs owner\ndocs/** @alice\n";
  const desired = [{ pattern: ".*", owners: ["@ncrmro", "@foundry-review"] }];

  const first = reconcileCodeownersContent(existing, desired);
  assert.equal(first.status, "drifted");
  assert.equal(
    first.content,
    [
      "# BEGIN FOUNDRY MANAGED CODEOWNERS",
      ".* @ncrmro @foundry-review",
      "# END FOUNDRY MANAGED CODEOWNERS",
      "",
      "# Repo-specific docs owner",
      "docs/** @alice",
      "",
    ].join("\n")
  );

  // Second pass must be byte-identical with zero churn
  const second = reconcileCodeownersContent(first.content, desired);
  assert.equal(second.status, "in_sync");
  assert.equal(second.content, first.content);

  // Missing file creation
  const created = reconcileCodeownersContent(null, desired);
  assert.equal(created.status, "missing");
  assert.equal(
    created.content,
    [
      "# BEGIN FOUNDRY MANAGED CODEOWNERS",
      ".* @ncrmro @foundry-review",
      "# END FOUNDRY MANAGED CODEOWNERS",
      "",
    ].join("\n")
  );
});

test("resolveCodeownersRules expands teams to @org/team for orgs and @member for personal users", () => {
  const teams = {
    maintainers: { members: ["ncrmro"], codeowners_mode: "members" },
    owners: { forgejo_team: "Owners", members: ["ncrmro"] },
    "foundry-reviewers": { permission: "read", members: ["foundry-review"] },
  };
  const rules = [{ pattern: ".*", teams: ["maintainers", "foundry-reviewers"] }];

  assert.deepEqual(resolveCodeownersRules(rules, teams, "ncrmro", "user"), [
    { pattern: ".*", owners: ["@ncrmro", "@foundry-review"] },
  ]);
  assert.deepEqual(resolveCodeownersRules(rules, teams, "ks", "organization"), [
    { pattern: ".*", owners: ["@ncrmro", "@ks/foundry-reviewers"] },
  ]);

  const ownerRules = [
    { pattern: '^(\\.release/.*|cliff\\.toml)$', teams: ["owners"] },
  ];
  assert.deepEqual(resolveCodeownersRules(ownerRules, teams, "ncrmro", "user"), [
    { pattern: '^(\\.release/.*|cliff\\.toml)$', owners: ["@ncrmro"] },
  ]);
  assert.deepEqual(resolveCodeownersRules(ownerRules, teams, "ks", "organization"), [
    { pattern: '^(\\.release/.*|cliff\\.toml)$', owners: ["@ks/Owners"] },
  ]);
});

test("reconcileRepo routes org human CODEOWNERS to @org/Owners without mutating built-in Owners team", async () => {
  const orgTeams = [
    { id: 11, name: "Owners", permission: "owner", includes_all_repositories: true },
  ];
  const membersByTeam = new Map([[11, new Set(["ncrmro"])]]);
  const reposByTeam = new Map();
  let codeowners = null;
  let ownersMutations = 0;

  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks") {
        return { json: { username: "ks" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks/teams") {
        return { json: orgTeams };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/orgs/ks/teams") {
        if (String(req.body?.name ?? "").toLowerCase() === "owners") ownersMutations++;
        const team = { id: orgTeams.length + 100, ...req.body };
        orgTeams.push(team);
        membersByTeam.set(team.id, new Set());
        reposByTeam.set(team.id, new Set());
        return { status: 201, json: team };
      }
      if (req.pathname.startsWith("/api/v1/teams/")) {
        const parts = req.pathname.split("/");
        const tid = Number(parts[4]);
        if (tid === 11 && req.method !== "GET") {
          ownersMutations++;
          return { status: 500, json: { message: "must not mutate built-in Owners team" } };
        }
        if (parts[5] === "members" && req.method === "GET") {
          return { json: [...(membersByTeam.get(tid) ?? [])].map((login) => ({ login })) };
        }
        if (parts[5] === "members" && req.method === "PUT") {
          membersByTeam.get(tid).add(decodeURIComponent(parts[6]));
          return { status: 204 };
        }
        if (parts[5] === "repos" && req.method === "GET") {
          const slug = `${parts[6]}/${parts[7]}`;
          return reposByTeam.get(tid)?.has(slug) ? { json: { full_name: slug } } : { status: 404, json: {} };
        }
        if (parts[5] === "repos" && req.method === "PUT") {
          reposByTeam.get(tid).add(`${parts[6]}/${parts[7]}`);
          return { status: 204 };
        }
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/os") {
        return { json: { name: "os", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/os/contents/CODEOWNERS") {
        if (codeowners === null) return { status: 404, json: {} };
        return { json: { sha: "sha-1", content: Buffer.from(codeowners).toString("base64") } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/os/contents/.forgejo/CODEOWNERS") {
        return { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ks/os/contents/CODEOWNERS") {
        codeowners = Buffer.from(req.body.content, "base64").toString("utf-8");
        return { status: 201, json: {} };
      }
      return { status: 404, json: { message: `unhandled ${req.method} ${req.pathname}` } };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      const teams = {
        maintainers: { forgejo_team: "Owners", permission: "admin", members: ["ncrmro"] },
        "foundry-reviewers": { permission: "read", members: ["foundry-review"] },
      };
      const spec = {
        owner: "ks",
        name: "os",
        teams: ["maintainers", "foundry-reviewers"],
        codeowners: {
          preserve_unmanaged: false,
          rules: [
            { pattern: ".*", teams: ["foundry-reviewers"] },
            { pattern: '^(\\.release/.*|cliff\\.toml)$', teams: ["maintainers"] },
          ],
        },
      };

      const res = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(res.status, "reconciled_with_warnings");
      assert.equal(ownersMutations, 0, "must never create, patch, or attach built-in Owners team");
      assert.ok(res.warnings.includes("skipped_builtin_owners_team:ks/Owners"));
      assert.match(codeowners, /\.\* @ks\/foundry-reviewers/);
      assert.match(codeowners, /\^\(\\\.release\/\.\*\|cliff\\\.toml\)\$ @ks\/Owners/);

      // Normal happy path: maintainers referenced only in codeowners.rules (no permission, not in spec.teams)
      const cleanTeams = {
        maintainers: { forgejo_team: "Owners", members: ["ncrmro"] },
        "foundry-reviewers": { permission: "read", members: ["foundry-review"] },
      };
      const cleanSpec = {
        owner: "ks",
        name: "os",
        teams: ["foundry-reviewers"],
        codeowners: spec.codeowners,
      };
      const second = await reconcileRepo(client, cleanSpec, "ncrmro", "reconcile", REPO_ROOT, { teams: cleanTeams });
      assert.equal(second.status, "in_sync");
      assert.deepEqual(second.warnings, []);
      assert.equal(ownersMutations, 0);
    }
  );
});

test("reconcileRepo projects teams to personal-owner collaborators and idempotent PR fallback for protected CODEOWNERS", async () => {
  const perms = new Map([["foundry", "none"], ["foundry-review", "none"]]);
  let mainCodeowners = ".* @ncrmro\n";
  let prBranchCodeowners = null;
  let prBranchExists = false;
  let openPrs = [];
  let permWrites = 0;
  let prOpens = 0;

  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ncrmro") {
        return { status: 404, json: { message: "not an org" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ncrmro/research") {
        return { json: { name: "research", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.pathname.startsWith("/api/v1/repos/ncrmro/research/collaborators/")) {
        const parts = req.pathname.split("/");
        const login = decodeURIComponent(parts[7]);
        if (req.method === "GET" && parts[8] === "permission") {
          return { json: { permission: perms.get(login) ?? "none" } };
        }
        if (req.method === "PUT") {
          permWrites++;
          perms.set(login, req.body.permission);
          return { status: 204 };
        }
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ncrmro/research/contents/CODEOWNERS") {
        const ref = req.searchParams.get("ref");
        const text = ref === "chore/foundry-reconcile-codeowners" ? prBranchCodeowners : mainCodeowners;
        if (text === null) return { status: 404, json: { message: "not found" } };
        return { json: { sha: "sha-co", content: Buffer.from(text).toString("base64") } };
      }
      if (req.method === "PUT" && req.pathname === "/api/v1/repos/ncrmro/research/contents/CODEOWNERS") {
        if (req.body.branch === "main") {
          return { status: 403, json: { message: "user cannot commit to repo [user: ncrmro]" } };
        }
        prBranchCodeowners = Buffer.from(req.body.content, "base64").toString("utf-8");
        return { json: { content: { sha: "sha-co-2" } } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ncrmro/research/branches/chore/foundry-reconcile-codeowners") {
        return prBranchExists ? { json: { name: "chore/foundry-reconcile-codeowners" } } : { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ncrmro/research/branches") {
        prBranchExists = true;
        prBranchCodeowners = mainCodeowners;
        return { status: 201, json: { name: req.body.new_branch_name } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ncrmro/research/pulls") {
        return { json: openPrs };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ncrmro/research/pulls") {
        prOpens++;
        const pr = { number: 42, head: { ref: req.body.head, repo_id: 1 }, base: { ref: "main", repo_id: 1 } };
        openPrs = [pr];
        return { status: 201, json: pr };
      }
      return { status: 404, json: { message: `unhandled ${req.method} ${req.pathname}` } };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      const teams = {
        maintainers: { members: ["ncrmro"], permission: "admin", codeowners_mode: "members" },
        "foundry-authors": { members: ["foundry"], permission: "write" },
        "foundry-reviewers": { members: ["foundry-review"], permission: "read" },
      };
      const spec = {
        owner: "ncrmro",
        name: "research",
        seed_files: { ".forgejo/CODEOWNERS": ".* @legacy" },
        teams: ["foundry-authors", "foundry-reviewers"],
        codeowners: {
          rules: [{ pattern: ".*", teams: ["maintainers", "foundry-reviewers"] }],
        },
      };

      // 1. Audit mode detects drift with zero writes
      const audit = await reconcileRepo(client, spec, "ncrmro", "audit", REPO_ROOT, { teams });
      assert.equal(audit.status, "drift_detected");
      assert.ok(audit.drift.includes("collaborator:foundry:write"));
      assert.ok(audit.drift.includes("collaborator:foundry-review:read"));
      assert.ok(audit.drift.includes("codeowners:CODEOWNERS_drifted"));
      assert.ok(!audit.drift.some((v) => v.startsWith("seed_file:")));
      assert.equal(permWrites, 0);
      assert.equal(prOpens, 0);

      // 2. First reconcile grants bots (skipping repo owner ncrmro) and opens 1 PR on protected CODEOWNERS
      const first = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(first.status, "reconciled");
      assert.equal(perms.get("foundry"), "write");
      assert.equal(perms.get("foundry-review"), "read");
      assert.equal(perms.has("ncrmro"), false, "must never add personal owner as collaborator");
      assert.equal(permWrites, 2);
      assert.equal(prOpens, 1);
      assert.ok(first.actions.includes("opened_codeowners_pr:#42"));
      assert.match(prBranchCodeowners, /\.\* @ncrmro @foundry-review/);

      // 3. Re-running while PR is open produces 0 collaborator writes and 0 duplicate PRs
      const whileOpen = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(permWrites, 2);
      assert.equal(prOpens, 1);
      assert.equal(whileOpen.actions.length, 0);

      // 4. Once PR merges to main, subsequent run is completely in_sync (0 drift, 0 writes)
      mainCodeowners = prBranchCodeowners;
      openPrs = [];
      const converged = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(converged.status, "in_sync");
      assert.deepEqual(converged.drift, []);
      assert.deepEqual(converged.actions, []);
    }
  );
});

test("reconcileRepo creates native Forgejo org teams, attaches repos, writes @org/team CODEOWNERS, and is idempotent", async () => {
  const orgTeams = [];
  const membersByTeam = new Map();
  const reposByTeam = new Map();
  let codeowners = null;
  let writes = 0;

  await withMockForgejo(
    (req) => {
      if (req.method !== "GET") writes++;
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks") {
        return { json: { username: "ks" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks/teams") {
        return { json: orgTeams };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/orgs/ks/teams") {
        const team = { id: orgTeams.length + 100, ...req.body };
        orgTeams.push(team);
        membersByTeam.set(team.id, new Set());
        reposByTeam.set(team.id, new Set());
        return { status: 201, json: team };
      }
      if (req.pathname.startsWith("/api/v1/teams/")) {
        const parts = req.pathname.split("/");
        const tid = Number(parts[4]);
        if (parts[5] === "members" && req.method === "GET") {
          return { json: [...(membersByTeam.get(tid) ?? [])].map((login) => ({ login })) };
        }
        if (parts[5] === "members" && req.method === "PUT") {
          membersByTeam.get(tid).add(decodeURIComponent(parts[6]));
          return { status: 204 };
        }
        if (parts[5] === "repos" && req.method === "GET") {
          const slug = `${parts[6]}/${parts[7]}`;
          return reposByTeam.get(tid)?.has(slug) ? { json: { full_name: slug } } : { status: 404, json: {} };
        }
        if (parts[5] === "repos" && req.method === "PUT") {
          reposByTeam.get(tid).add(`${parts[6]}/${parts[7]}`);
          return { status: 204 };
        }
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/os") {
        return { json: { name: "os", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/os/contents/CODEOWNERS") {
        if (codeowners === null) return { status: 404, json: {} };
        return { json: { sha: "sha-1", content: Buffer.from(codeowners).toString("base64") } };
      }
      if (req.method === "GET" && [".forgejo", ".gitea", "docs"].some(dir => req.pathname === `/api/v1/repos/ks/os/contents/${dir}/CODEOWNERS`)) {
        return { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ks/os/contents/CODEOWNERS") {
        codeowners = Buffer.from(req.body.content, "base64").toString("utf-8");
        return { status: 201, json: {} };
      }
      return { status: 404, json: { message: `unhandled ${req.method} ${req.pathname}` } };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      assert.equal(await probeOwnerKind(client, "ks"), "organization");
      const teams = {
        "foundry-authors": { permission: "write", members: ["foundry"] },
        "foundry-reviewers": { permission: "read", members: ["foundry-review"] },
      };
      const spec = {
        owner: "ks",
        name: "os",
        seed_files: { ".forgejo/CODEOWNERS": ".* @legacy\n^policy/ @human\n" },
        teams: ["foundry-authors", "foundry-reviewers"],
        codeowners: {
          rules: [{ pattern: ".*", owners: ["@ncrmro"], teams: ["foundry-reviewers"] }],
        },
      };

      const first = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(first.status, "reconciled");
      assert.equal(orgTeams.length, 2);
      assert.ok(membersByTeam.get(100).has("foundry"));
      assert.ok(membersByTeam.get(101).has("foundry-review"));
      assert.ok(reposByTeam.get(100).has("ks/os"));
      assert.ok(reposByTeam.get(101).has("ks/os"));
      assert.match(codeowners, /\.\* @ncrmro @ks\/foundry-reviewers/);

      assert.ok(codeowners.includes("^policy/ @human"));
      assert.ok(!codeowners.includes("@legacy"));
      const writesAfterFirst = writes;
      const second = await reconcileRepo(client, spec, "ncrmro", "reconcile", REPO_ROOT, { teams });
      assert.equal(second.status, "in_sync");
      assert.deepEqual(second.drift, []);
      assert.equal(writes, writesAfterFirst, "second pass must issue zero writes");
    }
  );
});

test("loadSpecs layers top-level teams and repo codeowners cleanly and rejects invalid team refs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-teams-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "10-teams.spec.yaml"),
      [
        "teams:",
        "  foundry-authors:",
        "    permission: write",
        "    members: [foundry]",
        "  foundry-reviewers:",
        "    permission: read",
        "    members: [foundry-review]",
        "defaults:",
        "  owner: ncrmro",
        "  teams: [foundry-authors]",
        "  codeowners:",
        "    rules:",
        "      - pattern: \".*\"",
        "        owners: [\"@ncrmro\"]",
        "        teams: [foundry-reviewers]",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmpDir, "90-repos.spec.yaml"),
      [
        "repositories:",
        "  - name: research",
        "    teams: [foundry-reviewers]",
        "",
      ].join("\n")
    );

    const loaded = loadSpecs(tmpDir);
    assert.deepEqual(loaded.teams["foundry-authors"].members, ["foundry"]);
    assert.deepEqual(loaded.repositories[0].teams, ["foundry-authors", "foundry-reviewers"]);
    assert.equal(loaded.repositories[0].codeowners.rules[0].pattern, ".*");

    assert.throws(
      () => validateSpecDoc({ teams: { bad: { permission: "superadmin" } } }, "bad.yaml"),
      /Invalid "permission"/
    );
    assert.throws(
      () =>
        validateSpecDoc(
          { repositories: [{ name: "x", codeowners: { rules: [{ pattern: ".*", owners: ["ncrmro"] }] } }] },
          "bad-co.yaml"
        ),
      /must start with "@"/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reconcileRepo validates and converges enable_approvals_whitelist and ignore_stale_approvals on main", async () => {
  assert.throws(
    () =>
      validateSpecDoc(
        { defaults: { branch_protection: { enable_approvals_whitelist: "false" } } },
        "bad-eaw.yaml"
      ),
    /"enable_approvals_whitelist" must be a boolean/
  );
  assert.throws(
    () =>
      validateSpecDoc(
        { repositories: [{ name: "demo", branch_protection: { ignore_stale_approvals: 1 } }] },
        "bad-isa.yaml"
      ),
    /"ignore_stale_approvals" must be a boolean/
  );

  let currentBp = {
    branch_name: "main",
    rule_name: "main",
    enable_approvals_whitelist: true,
    ignore_stale_approvals: true,
    required_approvals: 1,
    dismiss_stale_approvals: true,
    block_on_rejected_reviews: true,
    block_on_official_review_requests: true,
    enable_merge_whitelist: false,
  };
  const patches = [];
  const client = {
    async request(method, reqPath, body) {
      if (method === "GET" && reqPath === "/repos/ncrmro/demo") {
        return { name: "demo", default_branch: "main", archived: false, mirror: false, empty: false };
      }
      if (method === "PATCH" && reqPath === "/repos/ncrmro/demo/branch_protections/main") {
        patches.push(body);
        currentBp = { ...currentBp, ...body };
        return currentBp;
      }
      return null;
    },
    async paginate(reqPath) {
      if (reqPath === "/repos/ncrmro/demo/branch_protections") return [currentBp];
      return [];
    },
  };

  const spec = {
    owner: "ncrmro",
    name: "demo",
    branch_protection: {
      branch_name: "main",
      enable_approvals_whitelist: false,
      ignore_stale_approvals: false,
      required_approvals: 1,
      dismiss_stale_approvals: true,
      block_on_rejected_reviews: true,
      block_on_official_review_requests: true,
      enable_merge_whitelist: false,
    },
  };

  const first = await reconcileRepo(client, spec, "ncrmro", "reconcile", "/tmp", { ownerKind: "user" });
  assert.ok(
    first.drift.includes("branch_protection_drifted:main:enable_approvals_whitelist,ignore_stale_approvals"),
    `Unexpected drift: ${first.drift.join(", ")}`
  );
  assert.ok(
    first.actions.includes("updated_branch_protection:main:enable_approvals_whitelist,ignore_stale_approvals"),
    `Unexpected actions: ${first.actions.join(", ")}`
  );
  assert.equal(patches.length, 1);
  assert.equal(patches[0].enable_approvals_whitelist, false);
  assert.equal(patches[0].ignore_stale_approvals, false);

  const second = await reconcileRepo(client, spec, "ncrmro", "reconcile", "/tmp", { ownerKind: "user" });
  assert.deepEqual(second.drift, []);
  assert.deepEqual(second.actions, []);
  assert.equal(second.status, "in_sync");
});

test("a later branch failure retains verified grants and does not abort the next repo", async () => {
  const client = { async request(method, path) {
    if (path.endsWith("/permission")) return { permission: this.grant ?? "none" };
    if (method === "PUT" && path.endsWith("/collaborators/reviewer")) {
      this.grant = "read";
      return;
    }
    if (path.includes("/contents/")) return null;
    if (path.includes("/branches/")) {
      assert.equal(path, "/repos/demo/first/branches/chore/foundry-reconcile-files");
      throw Error("branch lookup failed (400)");
    }
    return { default_branch: "main" };
  }};
  const results = await mapWithConcurrency([
    { owner: "demo", name: "first", collaborators: { reviewer: "read" },
      delivery: "pr", files: { "README.md": "hello" } },
    { owner: "demo", name: "second" },
  ], 1, (spec) => reconcileRepoWithReport(client, spec, "operator", "reconcile", REPO_ROOT));
  assert.equal(results[0].status, "error");
  assert.match(results[0].error, /branch lookup failed/);
  assert.deepEqual(results[0].actions, ["granted:reviewer:read"]);
  assert.equal(results[1].status, "in_sync");
});

test("unconfirmed team membership or repository attachment fails closed", async () => {
  for (const missing of ["membership", "attachment"]) {
    const client = {
      async paginate(path) {
        if (path.endsWith("/teams")) return [{ id: 7, includes_all_repositories: false, name: "reviewers", permission: "read", units_map: { "repo.pulls": "read" } }];
        return missing === "membership" ? [] : [{ login: "reviewer" }];
      },
      async request(method, path) {
        if (method === "PUT" || path.startsWith("/teams/")) return null;
        return { name: "sample" };
      },
    };
    await assert.rejects(reconcileRepo(client, { owner: "org", name: "sample", teams: ["reviewers"] },
      "operator", "reconcile", REPO_ROOT, { teams: { reviewers: { members: ["reviewer"], permission: "read", units_map: { "repo.pulls": "read" } } } }),
      missing === "membership" ? /membership not confirmed/ : /repository not confirmed/);
  }
});

for (const units of [undefined, null, [], "invalid", { "repo.code": "read" }]) {
  test(`repair and verify unconfirmed pull access: ${JSON.stringify(units)}`, async () => {
    const team = { id: 9, name: "reviewers", permission: "read", includes_all_repositories: true,
      units_map: units };
    let writes = 0;
    const client = {
      async paginate() { return [structuredClone(team)]; },
      async request(method, path, body) {
        if (path !== "/teams/9") return {};
        if (method === "PATCH") {
          writes++;
          team.units_map = body.units_map;
          return null;
        }
        return structuredClone(team);
      },
    };
    const run = (mode) => reconcileRepo(client, { owner: "org", name: "sample", teams: ["reviewers"] },
      "operator", mode, REPO_ROOT, { teams: { reviewers: { permission: "read", includes_all_repositories: true } } });
    assert.equal((await run("audit")).status, "drift_detected");
    assert.equal(writes, 0);
    assert.equal((await run("reconcile")).status, "reconciled");
    assert.equal(team.units_map["repo.pulls"], "read");
    assert.equal((await run("reconcile")).status, "in_sync");
    assert.equal(writes, 1);
  });

}

test("managed ownership preserves alternate paths and never writes a second seed", async () => {
  for (const path of [".gitea/CODEOWNERS", "docs/CODEOWNERS"]) {
    const writes = [];
    const client = { async request(method, endpoint, body) {
      if (endpoint.startsWith("/orgs/")) return null;
      if (!endpoint.includes("/contents/")) return { default_branch: "main" };
      if (method === "GET") return endpoint.endsWith("/" + path + "?ref=main")
        ? { sha: "1", content: Buffer.from("^policy/ @human\n").toString("base64") } : null;
      writes.push(endpoint);
      assert.match(Buffer.from(body.content, "base64").toString(), /\^policy\/ @human/);
    }};
    await reconcileRepo(client, { owner: "demo", name: "app",
      seed_files: { ".forgejo/CODEOWNERS": ".* @old" },
      seed_file_refs: { ".forgejo/CODEOWNERS": "obsolete-owner-seed.txt" },
      codeowners: { rules: [{ pattern: ".*", owners: ["@reviewer"] }] },
    }, "operator", "reconcile", REPO_ROOT);
    assert.deepEqual(writes, ["/repos/demo/app/contents/" + path]);
  }
});

test("reconcileCodeownersContent rejects unmatched or nested markers fail-closed", () => {
  assert.throws(
    () =>
      reconcileCodeownersContent(
        "# BEGIN FOUNDRY MANAGED CODEOWNERS\n.* @foundry-review\n# unmanaged without end\n",
        [{ pattern: ".*", owners: ["@foundry-review"] }]
      ),
    /unterminated BEGIN/
  );
  assert.throws(
    () =>
      reconcileCodeownersContent(
        ".* @ncrmro\n# END FOUNDRY MANAGED CODEOWNERS\n",
        [{ pattern: ".*", owners: ["@foundry-review"] }]
      ),
    /unmatched END/
  );
  assert.throws(
    () =>
      reconcileCodeownersContent(
        "# BEGIN FOUNDRY MANAGED CODEOWNERS\n# BEGIN FOUNDRY MANAGED CODEOWNERS\n# END FOUNDRY MANAGED CODEOWNERS\n",
        [{ pattern: ".*", owners: ["@foundry-review"] }]
      ),
    /nested BEGIN/
  );
});

test("concurrent org-team reconciliation serializes team creation, prunes extra members, and patches scope/units drift", async () => {
  const orgTeams = [
    {
      id: 200,
      name: "foundry-reviewers",
      permission: "read",
      includes_all_repositories: true,
      units_map: { "repo.code": "write" },
    },
  ];
  const membersByTeam = new Map([[200, new Set(["foundry-review", "stale-bot"])]]);
  const reposByTeam = new Map([[200, new Set()]]);
  let createCalls = 0;
  let patchCalls = 0;
  let pruneCalls = 0;

  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks") {
        return { json: { username: "ks" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks/teams") {
        return { json: [...orgTeams] };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/orgs/ks/teams") {
        createCalls += 1;
        if (orgTeams.some((t) => t.name === req.body.name)) {
          return { status: 422, json: { message: "Team already exists" } };
        }
        const created = { id: 200 + orgTeams.length, ...req.body };
        orgTeams.push(created);
        membersByTeam.set(created.id, new Set());
        reposByTeam.set(created.id, new Set());
        return { status: 201, json: created };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/teams/200") return { json: orgTeams[0] };
      if (req.method === "PATCH" && req.pathname === "/api/v1/teams/200") {
        patchCalls += 1;
        Object.assign(orgTeams[0], req.body);
        return { json: orgTeams[0] };
      }
      if (req.pathname.startsWith("/api/v1/teams/")) {
        const parts = req.pathname.split("/");
        const tid = Number(parts[4]);
        if (parts[5] === "members" && req.method === "GET") {
          return { json: [...(membersByTeam.get(tid) ?? [])].map((login) => ({ login })) };
        }
        if (parts[5] === "members" && req.method === "PUT") {
          membersByTeam.get(tid).add(parts[6]);
          return { status: 204 };
        }
        if (parts[5] === "members" && req.method === "DELETE") {
          pruneCalls += 1;
          membersByTeam.get(tid).delete(parts[6]);
          return { status: 204 };
        }
        if (parts[5] === "repos" && req.method === "GET") {
          const slug = `${parts[6]}/${parts[7]}`;
          return reposByTeam.get(tid)?.has(slug) ? { json: { full_name: slug } } : { status: 404, json: {} };
        }
        if (parts[5] === "repos" && req.method === "PUT") {
          reposByTeam.get(tid).add(`${parts[6]}/${parts[7]}`);
          return { status: 204 };
        }
      }
      if (req.method === "GET" && /^\/api\/v1\/repos\/ks\/repo-[1-4]$/.test(req.pathname)) {
        const name = req.pathname.split("/").pop();
        return { json: { name, default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      const teams = {
        "foundry-authors": { permission: "write", members: ["foundry"] },
        "foundry-reviewers": {
          permission: "read",
          members: ["foundry-review"],
          includes_all_repositories: false,
          prune_members: true,
        },
      };
      const specs = ["repo-1", "repo-2", "repo-3", "repo-4"].map((name) => ({
        owner: "ks",
        name,
        teams: ["foundry-authors", "foundry-reviewers"],
      }));

      const results = await mapWithConcurrency(specs, 4, (s) =>
        reconcileRepo(client, s, "ncrmro", "reconcile", REPO_ROOT, { teams })
      );
      assert.equal(createCalls, 1, "concurrent workers must create foundry-authors exactly once");
      assert.equal(patchCalls, 1, "scope/units drift on foundry-reviewers patched once");
      assert.equal(pruneCalls, 1, "stale-bot pruned once");
      assert.ok(!membersByTeam.get(200).has("stale-bot"));
      assert.equal(orgTeams[0].includes_all_repositories, false);
      assert.equal(orgTeams[0].units_map["repo.code"], "read");
      for (const r of results) {
        assert.notEqual(r.status, "error");
      }
    }
  );
});

test("reconcileRepo respects reconcile_workflow_files: false under delivery: pr, probes all 4 CODEOWNERS paths, creates org repos via /orgs, and ignores fork PRs", async () => {
  let createdPath = null;
  let openedPrPayloads = [];
  const wfContent = "name: Validate\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-nano\n    steps:\n      - run: echo ok\n";

  await withMockForgejo(
    (req) => {
      if (req.method === "GET" && req.pathname === "/api/v1/orgs/ks") {
        return { json: { username: "ks" } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo") {
        return createdPath
          ? { json: { name: "new-repo", default_branch: "main", archived: false, mirror: false, empty: false } }
          : { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/orgs/ks/repos") {
        createdPath = req.pathname;
        return { status: 201, json: { name: "new-repo", default_branch: "main", archived: false, mirror: false, empty: false } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/contents/docs/CODEOWNERS") {
        return { json: { sha: "sha-docs", content: Buffer.from(".* @someone\n").toString("base64") } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/contents/.forgejo/CODEOWNERS") {
        return { json: { sha: "sha-fg", content: Buffer.from(".* @other\n").toString("base64") } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/contents/.forgejo/workflows") {
        return { json: [{ type: "file", name: "validate.yaml", path: ".forgejo/workflows/validate.yaml", sha: "wf-1" }] };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/contents/.forgejo/workflows/validate.yaml") {
        return { json: { sha: "wf-1", content: Buffer.from(wfContent).toString("base64") } };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/branches/chore/foundry-reconcile-codeowners") {
        return { status: 404, json: {} };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ks/new-repo/branches") {
        return { status: 201, json: { name: req.body.new_branch_name } };
      }
      if (req.method === "PUT" && req.pathname === "/api/v1/repos/ks/new-repo/contents/docs/CODEOWNERS") {
        return { json: {} };
      }
      if (req.method === "GET" && req.pathname === "/api/v1/repos/ks/new-repo/pulls") {
        // Fork PR with colliding head.ref must NOT suppress same-repo reconciler PR
        return {
          json: [
            {
              number: 99,
              head: { ref: "chore/foundry-reconcile-codeowners", repo_id: 999 },
              base: { ref: "main", repo_id: 1 },
            },
          ],
        };
      }
      if (req.method === "POST" && req.pathname === "/api/v1/repos/ks/new-repo/pulls") {
        openedPrPayloads.push(req.body);
        return { status: 201, json: { number: 100 } };
      }
      return { status: 404, json: {} };
    },
    async ({ baseUrl }) => {
      const client = createClient({ baseUrl, token: "tok" });
      const res = await reconcileRepo(
        client,
        {
          owner: "ks",
          name: "new-repo",
          delivery: "pr",
          reconcile_workflow_files: false,
          seed_files: { ".forgejo/CODEOWNERS": ".* @should-be-suppressed\n" },
          codeowners: {
            rules: [{ pattern: ".*", owners: ["@foundry-review"] }],
          },
          workflow_concurrency: {
            validate: { group: "validate-${{ forgejo.ref }}", "cancel-in-progress": true },
          },
        },
        "ncrmro",
        "reconcile",
        REPO_ROOT
      );
      assert.equal(createdPath, "/api/v1/orgs/ks/repos", "org repo creation must use /orgs/{owner}/repos");
      assert.ok(
        res.warnings.some((w) => w.startsWith("codeowners_shadow_file:.forgejo/CODEOWNERS")),
        "must warn about competing lower-priority shadow CODEOWNERS"
      );
      assert.ok(
        res.warnings.some((w) => w.startsWith("workflow_concurrency_missing:")),
        "reconcile_workflow_files: false must keep workflow checks audit-only even under delivery: pr"
      );
      assert.equal(openedPrPayloads.length, 1, "only CODEOWNERS PR should be opened, not a workflow PR");
      assert.equal(openedPrPayloads[0].head, "chore/foundry-reconcile-codeowners");
      assert.match(openedPrPayloads[0].body, /Auto-merge:\s*false/i);
    }
  );
});

test("distinct initial owner seeds fail closed before any owner file is written", async () => {
  const client = { async request(method, endpoint) {
    assert.equal(method, "GET");
    if (endpoint.startsWith("/orgs/") || endpoint.includes("/contents/")) return null;
    return { default_branch: "main" };
  }};
  await assert.rejects(reconcileRepo(client, {
    owner: "demo", name: "app",
    seed_files: { "CODEOWNERS": "^policy/ @human", "docs/CODEOWNERS": "^ops/ @operator" },
    codeowners: { rules: [{ pattern: ".*", owners: ["@reviewer"] }] },
  }, "operator", "reconcile", REPO_ROOT), /Conflicting CODEOWNERS seeds/);
});

test("closed delivery branches stay untouched and replacement PRs survive default branch changes", async () => {
  const branch = "chore/foundry-reconcile-files";
  const sha = "a".repeat(40);
  const replacement = branch + "-" + sha;
  let currentSha = sha;
  const base = { ref: "release/stable#1%", repo_id: 1 };
  const pulls = [
    { head: { ref: branch, repo_id: 2 }, base },
    { head: { ref: branch, repo_id: 1 }, base: { ...base, ref: "staging" } },
  ];
  let created = false;
  let content;
  const client = {
    async paginate(path) {
      assert.equal(path, "/repos/demo/app/pulls?state=open");
      return pulls;
    },
    async request(method, path, body) {
      const route = method + " " + path.replace("/repos/demo/app", "");
      if (route === "GET ") return { default_branch: base.ref };
      if (route === "GET /branches/" + branch) return { name: branch };
      if (route === "GET /branches/release/stable%231%25") return { commit: { id: currentSha } };
      if (route === "GET /contents/README.md?ref=release%2Fstable%231%25") return null;
      if (route === "POST /branches") {
        assert.deepEqual(body, { new_branch_name: replacement, old_ref_name: sha });
        if (created) throw Error("branch already exists");
        created = true;
        return {};
      }
      if (route === "GET /contents/README.md?ref=" + encodeURIComponent(replacement)) {
        return content ? { content } : null;
      }
      if (route === "POST /contents/README.md") {
        assert.equal(body.branch, replacement);
        assert.equal(content, undefined);
        content = body.content;
        return {};
      }
      if (route === "POST /pulls") {
        assert.equal(body.head, replacement);
        assert.equal(body.base, base.ref);
        assert.match(body.body, /Auto-merge: false/);
        pulls.push({ head: { ref: body.head, repo_id: 1 }, base });
        return { number: 9 };
      }
      throw Error("Unexpected request: " + route);
    },
  };
  const run = () => reconcileRepo(client, {
    owner: "demo", name: "app", delivery: "pr", files: { "README.md": "hello" },
  }, "operator", "reconcile", REPO_ROOT);
  assert.ok((await run()).actions.includes("opened_files_pr:#9"));
  currentSha = "b".repeat(40);
  assert.deepEqual((await run()).actions, []);
  pulls.push({ head: { ref: branch, repo_id: 1 }, base });
  await assert.rejects(run, /Multiple open proposals/);
  pulls.length = 0;
  currentSha = sha;
  await assert.rejects(run, /branch already exists/);
});
