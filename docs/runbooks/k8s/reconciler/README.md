# Standalone Foundry Repo Reconciler Base (Flux / Kustomize)

Reference Kustomize base that packages **only** `reconcile-repos.mjs`, an instant-on-deploy `Job` (`foundry-repo-reconcile`), and a scheduled drift-healing `CronJob` (`foundry-repo-reconcile-scheduled`) — without pulling in the Forgejo `StatefulSet`.

## 1. Start Read-Only (`--mode audit`)

Before deploying mutating cluster jobs, run a read-only drift audit locally against your Forgejo instance using either a single spec file (`.yaml`/`.json`) or a layered spec directory:

```bash
FORGEJO_URL="https://git.example.com" \
FORGEJO_TOKEN="<forgejo-token>" \
node scripts/reconcile-repos.mjs --spec docs/runbooks/k8s/reconciler/examples --mode audit
```

Exit codes: `0` (in sync), `2` (drift detected or `--fail-on-warnings`), `1` (error).

## 2. Why the Reconciler Manages Each Surface

The reconciler enforces Forgejo governance declaratively so repository settings, bot permissions, review gates, and CI hygiene cannot silently drift across a fleet:

| Surface | Spec Key(s) | Why It Is Managed |
| --- | --- | --- |
| **Merge / squash settings** | `settings:` (`allow_squash_merge`, `default_merge_style`, `allow_merge_commits`, `allow_fast_forward_only_merge`, `default_delete_branch_after_merge`) | Keeps `main` linear with atomic Conventional Commits (`FR-026` / `SC-013`). Unattended merges always use `squash`; `allow_fast_forward_only_merge: true` is an explicit per-repo opt-in for `milestone/*` promotion. Omitted fields are never defaulted or clobbered. |
| **Logical teams & `@<org>/Owners` projection** | Top-level `teams:`, repo `teams: [...]` | Separates write-capable `@foundry` from read-only `@foundry-review` (`FR-001` / `FR-005`). On organization repos, logical teams create/converge native Forgejo teams (including `permission`, `includes_all_repositories`, `units_map`, and optional `prune_members: true`) and render `@<org>/<team>` in `CODEOWNERS`. On personal user repos, members project to direct collaborator grants and `@<member>` handles. References to Forgejo's built-in `Owners` team (`forgejo_team: Owners`) route `CODEOWNERS` to `@<org>/Owners` on orgs and `@<maintainer>` on personal repos without ever mutating `Owners`. |
| **Bounded `CODEOWNERS`** | `codeowners:` (`path`, `preserve_unmanaged`, `delivery`, `rules:`) | Routes ordinary PRs (`.*`) to `@foundry-review` / `@<org>/foundry-reviewers` while enforcing human review on release metadata (`^(\.release/.*|cliff\.toml)$`) and policy/governance files (`CODEOWNERS`, `.forgejo/**`, `.gitea/**`, `.github/**`, `AGENTS.md`, `CLAUDE.md`, `.agents/**`). Managed rules live inside `# BEGIN FOUNDRY MANAGED CODEOWNERS` / `# END FOUNDRY MANAGED CODEOWNERS` markers; malformed markers fail closed. Forgejo 17 probes `CODEOWNERS` → `docs/CODEOWNERS` → `.gitea/CODEOWNERS` → `.forgejo/CODEOWNERS` in that order and **unions** owners across all matching lines. The reconciler mirrors that exact lookup order and warns on competing shadow files. When declarative `codeowners:` rules are active, `CODEOWNERS` entries in `seed_files`/`seed_file_refs` are automatically suppressed. |
| **`main`, `release/*`, `hotfix/*` branch protections** | `branch_protection:`, `branch_protections:` | Prevents direct pushes (`enable_push: false`), enforces `gobwas/glob` `**` `protected_file_patterns` so OIDC-trusted workflows and `CODEOWNERS` cannot be bypassed, requires independent approval (`required_approvals: 1`, `dismiss_stale_approvals: true`, `block_on_rejected_reviews: true`, `enable_approvals_whitelist: true` with `approvals_whitelist_username` so read-only `@foundry-review` can satisfy `main` while `@foundry` cannot), and hard-gates `release/*` merges to human maintainers (`enable_merge_whitelist: true`). Note: `PATCH /branch_protections/release%2F*` requires an internal Forgejo URL that does not reject `%2F` (Envoy rejects `%2F` with HTTP 400). |
| **Tag protections** | `tag_protections:` | Prevents bots from minting or moving release tags (`v*`, `*-v*`, `*-rev*`), preserving the human release boundary (`FR-027` / `SC-014`). |
| **`SOFTWARE_FACTORY_ENABLED` & runner variables** | `organizations.<org>.actions_variables`, `users.<user>.actions_variables`, `actions_variables`, `delete_actions_variables` | Controls whether autonomous factory workflows (`ncrmro/agents`) run on a repo (`SOFTWARE_FACTORY_ENABLED=true`) and standardizes runner labels (`AGENT_RUNNER`, `CI_RUNNER`, `AI_GATEWAY_MODEL`). **Opt-out recipe:** set `SOFTWARE_FACTORY_ENABLED: "false"` on a repo to disable factory automation explicitly; use `null` in a higher layer only to stop managing an inherited variable without deleting a live value, or `delete_actions_variables: [...]` to remove a stale override. |
| **Workflow concurrency & SHA pinning** | `allowed_workflows`, `extra_allowed_workflows`, `workflow_concurrency`, `pinned_workflows`, `trusted_workflow_hosts`, `reconcile_workflow_files` | Prevents overlapping CI/release/cron runs from racing on shared state and pins cataloged reusable workflows / composite actions to immutable 40-hex (SHA-1) or 64-hex (SHA-256) commits. Setting `reconcile_workflow_files: false` keeps workflow checks audit-only (warnings) even when `delivery: pr` is enabled for `CODEOWNERS`/seed files. |

## 3. Security Postures & Layer Composition

### Portable Security Postures (`00-profiles.spec.yaml`)

| Posture | `main` Enforcement | Why It Exists | When to Choose / Opt Out |
| --- | --- | --- | --- |
| **`open`** | `enable_push: true`, `required_approvals: 0`, `CODEOWNERS` protected | Low-friction personal scratchpads or docs repos with no OIDC/release trust boundary. | Choose only for non-OIDC scratch repos; opt out immediately (`auto-merge` or stricter) if the repo is trusted by OpenBao OIDC or deploys to production. |
| **`auto-merge`** *(default — Human release approval)* | `enable_push: false`, `required_approvals: 1`, `dismiss_stale_approvals: true`, `block_on_rejected_reviews: true`, `block_on_official_review_requests: true`, `**` workflow protection, `release/*` protection | Enables the **Two-Tier Review & Release Model** (`SPEC.md` `FR-027`): `@foundry` + `@foundry-review` continuously squash-merge ordinary undrafted PRs on `main`, while `@luce` / `@vega` / `@drago` batch-review RCs and humans approve/merge release & policy PRs. | Default for all enrolled factory repos. Opt individual PRs out via `--draft`, `no-auto-merge` label, or `Auto-merge: false` in the PR body; opt a repo out via `SOFTWARE_FACTORY_ENABLED: "false"`. |
| **`strict`** | Same as `auto-merge` plus `apply_to_admins: true`, `block_on_outdated_branch: true`, `require_signed_commits: true` | High-assurance repos where even org admins must follow PR review, up-to-date branches, and cryptographic commit signing. | Choose once Forgejo server-side SSH signing and `required_signing_users` keys are verified live. |
| **`signed-gitops`** | Same as `strict` plus `sources.yaml;releases/**` protected paths and `FOUNDRY_SIGNING_FORMAT=ssh`, `FOUNDRY_REQUIRE_SIGNED_COMMITS=true` | Flux / GitOps source repos where signed commits and immutable release manifests anchor cluster deployment integrity. | Choose for production GitOps control repos after signing-key preflight passes in `--mode audit`. |

### Fail-Closed Parsing, `--spec <dir>` Layering & Precedence

- **Fail-closed parser + JSON parity:** `parseYaml()` rejects unsupported YAML syntax (`|-`, `>-`, `&`, `*`, `<<:`, flow maps `{...}`, multi-document `---`, tab indentation, and unparsed/mis-indented trailing lines) and unknown config keys before any Forgejo API call. All-digit 40/64-char commit SHAs stay strings, quoted commas inside `[...]` are preserved, and canonical `.json` specs are supported identically.
- **Lexical directory layering (`--spec /spec`):** `loadSpecs()` discovers `*.spec.{yaml,yml,json}` in strict lexical order (`00-*.spec.yaml` → `50-*.spec.yaml` → `90-*.spec.yaml`) and composes top-level `teams`, `organizations`, `users`, `defaults`, `profiles`, and `repositories` via `applyLayer()`. Effective per-repository resolution always follows **`defaults` → `profiles.<name>` → `repositories[i]`** (later keys win; object maps deep-merge; `branch_protections` / `tag_protections` merge by `rule_name` / `name_pattern`; `teams` and `extra_allowed_workflows` union). `specDir` is resolved via `fs.realpathSync` so Kubernetes ConfigMap `..data/` symlinks never trip `readContainedSpecFile()`.
- **Scale & fault isolation:** List endpoints (`labels`, `branch_protections`, `tag_protections`, `pulls`) are paginated automatically; `archived`, `mirror`, and `empty` repositories are skipped cleanly; fleet execution uses bounded concurrency (`--concurrency` / `RECONCILE_CONCURRENCY`, default `4`) with per-repo `try/catch` fault isolation and per-`(org, team)` locking to prevent concurrent org-team creation races.

## 4. Critical Forgejo Governance Gotchas

### `gobwas/glob` `.` Separator Trap in `protected_file_patterns`

Forgejo 17 compiles `protected_file_patterns` with `gobwas/glob` using both `.` and `/` as separators (`glob.Compile(expr, '.', '/')`). Single `*` does **not** cross `.`, so `.forgejo/workflows/*` fails to match `agent.yaml` or `release.yml`, and leaving `.gitea/`, `.github/`, or `docs/CODEOWNERS` unprotected allows shadowing. Always use `**` and cover every shadow location:

```yaml
protected_file_patterns: "CODEOWNERS;docs/CODEOWNERS;.gitea/CODEOWNERS;.forgejo/CODEOWNERS;.forgejo/workflows/**;.gitea/workflows/**;.github/workflows/**"
```

### Safe Protected-File Delivery (`seed_files` & `delivery: pr`)

Forgejo's `/contents` API enforces `protected_file_patterns` even for admins (`ErrFilePathProtected`, HTTP 403/422).

- Use **`seed_files` / `seed_file_refs`** to create initial files when missing without ever overwriting existing files.
- Use **`delivery: pr`** to deliver managed file and workflow updates via a branch + Pull Request (never auto-merged) instead of direct writes on protected branches.
- PR delivery reuses one open proposal in the same repository targeting the default branch. If the usual branch remains after a PR closes, the reconciler leaves it intact and creates a replacement suffixed with the current default branch commit. Multiple matching PRs or an occupied replacement name stop delivery before file writes. Inspect the competing refs before retrying. Closing a proposal does not disable the underlying declared policy.
- In direct mode (`delivery: direct`), protected-path write rejections (`ErrFilePathProtected`) are converted to structured warnings (`file_write_blocked:*` / `seed_file_blocked:*` / `workflow_update_blocked:*`) rather than aborting the fleet. Direct in-place workflow rewrites (`reconcile_workflow_files: true`) and pruning (`prune_disallowed_workflows: true`) on protected branches are deprecated in favor of `delivery: pr`.

### Signed-Commit Preflight Guard & Forgejo Server Signing

Before flipping `require_signed_commits: true` on a branch protection rule, `reconcile-repos.mjs` probes `/api/v1/signing-key.gpg` and `/api/v1/signing-key.ssh` (cached once per run). If neither instance signing key is configured, it refuses to enable `require_signed_commits: true` and emits a structured `signing_key_unconfigured:*` warning (overrideable only via `--allow-unconfigured-signing-key` or `allow_unconfigured_signing_key: true` for client-only SSH signing tests).

When enabling Forgejo server-side SSH signing in production (or Docker Compose), configure:

- `FORGEJO__repository_0X2E_signing__FORMAT=ssh` (uses OpenSSH `SSHSIG` instead of GPG)
- `FORGEJO__repository_0X2E_signing__SIGNING_KEY=/data/gitea/signing/signing_key.pub` (**Important:** for `FORMAT=ssh`, Forgejo expects the `.pub` public key path and resolves the private key alongside it without `.pub`)
- `FORGEJO__repository_0X2E_signing__INITIAL_COMMIT=always` (signs initial repository commits)
- `FORGEJO__repository_0X2E_signing__CRUD_ACTIONS=always` (signs web UI / Contents API commits)
- `FORGEJO__repository_0X2E_signing__MERGES=always` (**Caveat:** setting `MERGES=approved` leaves self-merges and merges without prior formal approval unsigned, which causes Forgejo's pre-receive hook to reject merges whenever `require_signed_commits: true` is active.)
- `FORGEJO__repository_0X2E_signing__DEFAULT_TRUST_MODEL=collaborator`

To verify that declared human or bot accounts have registered (and verified) SSH signing keys, declare `required_signing_users: ["foundry-bot"]` in a profile or repository entry. `reconcile-repos.mjs` probes `/api/v1/users/{username}/keys` once per user (`probeUserSshKeys`) and fails closed with structured warnings: `signing_user_key_missing:<user>`, `signing_user_key_unverified:<user>`, or `signing_user_key_verification_unknown:<user>` when Forgejo omits the `verified` field.

## 5. Cluster Prerequisites & 3-Layer Flux / Kustomize Composition

The base manifests mount `ConfigMap/foundry-repos-spec` at `/spec` and run `node /scripts/reconcile-repos.mjs --spec /spec --mode reconcile`. Required runtime inputs in the target namespace:

- **`FORGEJO_URL`** — defaults to `http://foundry-forgejo:3000`; patch the named `FORGEJO_URL` env var in your overlay. For mutating reconciler workloads that patch wildcard branch protections (`release/*`, `hotfix/*`), use an internal Forgejo Service URL that does not reject encoded slashes (`%2F`), and declare `trusted_workflow_hosts` for your external hostname so `pinned_workflows` still matches full URLs.
- **`Secret/foundry-secrets` (key `FORGEJO_TOKEN`)** — Forgejo API token with permission to manage the declared repositories.

See the Layer 1 base and vendor-neutral reference examples under [`examples/`](examples/):

1. [`examples/00-profiles.spec.yaml`](examples/00-profiles.spec.yaml) — Live Layer 1 base (`open` / `auto-merge` / `strict` / `signed-gitops` profiles) using `settings:` passthrough and `**` `protected_file_patterns`.
2. [`examples/50-downstream-policy.spec.yaml`](examples/50-downstream-policy.spec.yaml) + [`examples/90-repos.spec.yaml`](examples/90-repos.spec.yaml) + [`examples/kustomization.yaml`](examples/kustomization.yaml) — Buildable 3-layer Kustomize `behavior: merge` overlay with `seed_files` (`.forgejo/CODEOWNERS`), `pinned_workflows`, inert `audit:` parameters, and named `FORGEJO_URL` strategic-merge patches.
3. [`examples/audit-example.mjs`](examples/audit-example.mjs) — Minimal standalone **read-only** auditor importing `{ loadSpecs, createClient, listWorkflowFiles, probeServerSigningKeys }` from `reconcile-repos.mjs` (intended to run in a separate `CronJob` with a read-scoped token).
4. Effect-based Playwright E2E test in [`e2e/tests/repo-governance.spec.ts`](../../../../e2e/tests/repo-governance.spec.ts) proving `docs/probe.md` writes succeed (`201`) while `.forgejo/workflows/probe.yaml` writes are rejected (`>=400`).

## 6. Exported Read-Only Library Surface

`reconcile-repos.mjs` guards its CLI entrypoint with an `import.meta.url` realpath check so external read-only auditors can import its helpers without triggering mutations:

- `loadSpecs(specPath)` → `{ specDir, files, teams, organizations, users, defaults, profiles, repositories }` (includes deep-merged inert `audit:` blocks per repo)
- `createClient({ baseUrl, token, fetchImpl?, timeoutMs? })` (or `(baseUrl, token, opts?)`) → `{ baseUrl, request, paginate }`
- `listWorkflowFiles(client, owner, repo, ref?)` → sorted `[{ name, path, stem, sha }]`
- `probeServerSigningKeys(client)` → cached `{ configured, gpg, ssh }`
- `parseYaml(src)`, `resolveRepoSpec(defaults, repo, profiles)` (alias `mergeSpec`), `applyLayer(base, layer)`, `validateSpecDoc(doc, sourceLabel)`

## 7. Supported Workflow Governance Policies

In `*.spec.{yaml,json}` (`defaults`, `profiles.<name>`, or per-repo entries):

- **`allowed_workflows` / `extra_allowed_workflows`:** Allowlist workflow filenames (exact stems or `cron-*` globs) under `.forgejo/workflows/`.
- **`single_cron_workflow`:** Report more than one `cron-*` workflow file per repository. The check counts files irrespective of extension, and leaves schedule and job migrations to maintainers.
- **`prune_disallowed_workflows`:** Opt in to direct deletion of files outside the allowlist when direct delivery permits workflow writes. With `delivery: pr` or `reconcile_workflow_files: false`, drift is reported for maintainer-authored migrations.
- **`workflow_concurrency`:** Enforce top-level `concurrency:` blocks on matching workflows (use `false` to opt a specific repo out). Reuses the single `listWorkflowFiles()` listing with zero redundant 404 probes.
- **`pinned_workflows`:** Audit or pin `uses: <target>@<ref>` references across `.forgejo/workflows/*.{yaml,yml}` to strict **40-character (SHA-1) or 64-character (SHA-256)** lowercase hex commit SHAs for both reusable workflows (`jobs.<id>.uses`) and composite actions (`steps[].uses`). Bare `<owner>/<repo>` pin keys match bare local references and hostnames explicitly trusted via `FORGEJO_URL` or `trusted_workflow_hosts`; unrelated external hostnames and `uses:` strings inside multiline YAML block scalars (`run: |`, `run: >-`, etc.) are never rewritten. Set an entry to `false` on a repo to opt out of a default pin.
- **`audit`:** Reserved inert object deep-merged across layers (`00` → `50` → `90` and `defaults` → `profile` → `repo`) and never sent to Forgejo; consumed directly by downstream read-only auditors.

## Recommended alerts

Load the [Prometheus alert rules](../../grafana/foundry-reconciler-alerts.yaml) in the
Prometheus data source used by Grafana, or copy the groups into a PrometheusRule
under `spec.groups`. Adjust the namespace and resource names to match your installation.
Failed Jobs and Flux Ready=False fire immediately. Missing Flux readiness metrics
warn after five minutes. Verify that kube-state-metrics exports Job conditions
and that your monitoring stack collects Flux Kustomization conditions.
