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
  probeServerSigningKeys,
  readContainedSpecFile,
  reconcilePinnedWorkflowsContent,
  reconcileRepo,
  reconcileWorkflowConcurrencyContent,
  resolveRepoSpec,
  validateSpecDoc,
  workflowMatchesPattern,
} from "./reconcile-repos.mjs";
import { runReadOnlyAudit } from "../docs/runbooks/k8s/reconciler/examples/audit-example.mjs";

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
          json: prCreated > 0 ? [{ number: 7, head: { ref: "chore/foundry-reconcile-files" } }] : [],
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
