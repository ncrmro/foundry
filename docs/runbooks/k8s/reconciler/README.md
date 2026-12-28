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

## 2. Fail-Closed Parsing, `--spec <dir>` Layering & Explicit `settings:`

- **Fail-closed parser + JSON parity:** `parseYaml()` rejects unsupported YAML syntax (`|-`, `>-`, `&`, `*`, `<<:`, flow maps `{...}`, multi-document `---`, tab indentation, and unparsed/mis-indented trailing lines) and unknown config keys before any Forgejo API call. All-digit 40/64-char commit SHAs stay strings, quoted commas inside `[...]` are preserved, and canonical `.json` specs are supported identically.
- **Lexical directory layering (`--spec /spec`):** When `--spec` points to a directory (such as a Kubernetes ConfigMap volume mounted at `/spec`), `loadSpecs()` discovers `*.spec.{yaml,yml,json}` in strict lexical order (`00-*.spec.yaml` → `50-*.spec.yaml` → `90-*.spec.yaml`) and composes `defaults`, `profiles`, and `repositories` through `applyLayer()` (falling back to `repos.{yaml,yml,json}` when no `*.spec.*` files exist). `specDir` is resolved via `fs.realpathSync` on the first layer file so Kubernetes ConfigMap `..data/` symlinks never trip `readContainedSpecFile()` containment checks.
- **Explicit-only `settings:` passthrough:** Repository settings are only patched when explicitly declared in `settings:` (or legacy top-level `description`, `private`, `default_branch`, `has_actions`). Omitted fields are **never** defaulted or clobbered. Declared keys are validated against Forgejo's `GET /repos/{owner}/{name}` response before patching (covering `allow_squash_merge`, `allow_merge_commits`, `allow_rebase`, `allow_rebase_explicit`, `allow_rebase_update`, `default_merge_style`, `default_delete_branch_after_merge`, `has_actions`, etc.).
- **Declarative Org, User & Repo Actions Variables:** Top-level `organizations.<org>.actions_variables`, `users.<username>.actions_variables`, and per-repo/default `actions_variables` declaratively reconcile Forgejo Actions variables (`AGENT_RUNNER`, `CI_RUNNER`, `AI_GATEWAY_MODEL`, `SOFTWARE_FACTORY_ENABLED`, etc.) in both `--mode audit` (read-only drift detection, exit `2` on drift) and `--mode reconcile`. Use `null` in a higher layer to opt out of an inherited default without deleting existing variables, or declare `delete_actions_variables: [...]` to remove stale overrides. Because Forgejo's `/api/v1/user/actions/variables` endpoint manages only the authenticated token owner, mismatched `users.<name>` entries and missing `organizations.<org>` entries fail closed (`status=error`, CLI exit `1`) so declared variables are never silently unchecked or unapplied.
- **Scale & fault isolation:** List endpoints (`labels`, `branch_protections`, `tag_protections`, `pulls`) are paginated automatically; `archived`, `mirror`, and `empty` repositories are skipped cleanly; fleet execution uses bounded concurrency (`--concurrency` / `RECONCILE_CONCURRENCY`, default `4`) with per-repo `try/catch` fault isolation.

## 3. Critical Forgejo Governance Gotchas

### `gobwas/glob` `.` Separator Trap in `protected_file_patterns`

Forgejo 17 compiles `protected_file_patterns` with `gobwas/glob` using both `.` and `/` as separators (`glob.Compile(expr, '.', '/')`). Single `*` does **not** cross `.`, so `.forgejo/workflows/*` fails to match `agent.yaml` or `release.yml`, and leaving `.gitea/`, `.github/`, or `docs/CODEOWNERS` unprotected allows shadowing. Always use `**` and cover every shadow location:

```yaml
protected_file_patterns: "CODEOWNERS;docs/CODEOWNERS;.gitea/CODEOWNERS;.forgejo/CODEOWNERS;.forgejo/workflows/**;.gitea/workflows/**;.github/workflows/**"
```

### Safe Protected-File Delivery (`seed_files` & `delivery: pr`)

Forgejo's `/contents` API enforces `protected_file_patterns` even for admins (`ErrFilePathProtected`, HTTP 403/422).

- Use **`seed_files` / `seed_file_refs`** to create initial files when missing without ever overwriting existing files.
- Use **`delivery: pr`** to deliver managed file and workflow updates via a branch + Pull Request (never auto-merged) instead of direct writes on protected branches.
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

## 4. Cluster Prerequisites & 3-Layer Flux / Kustomize Composition

The base manifests mount `ConfigMap/foundry-repos-spec` at `/spec` and run `node /scripts/reconcile-repos.mjs --spec /spec --mode reconcile`. Required runtime inputs in the target namespace:

- **`FORGEJO_URL`** — defaults to `http://foundry-forgejo:3000`; patch the named `FORGEJO_URL` env var in your overlay.
- **`Secret/foundry-secrets` (key `FORGEJO_TOKEN`)** — Forgejo API token with permission to manage the declared repositories.

See the 4 vendor-neutral reference examples under [`examples/`](examples/):

1. [`examples/00-profiles.spec.yaml`](examples/00-profiles.spec.yaml) — Portable `open` / `auto-merge` / `strict` profiles using `settings:` passthrough and `**` `protected_file_patterns`.
2. [`examples/50-downstream-policy.spec.yaml`](examples/50-downstream-policy.spec.yaml) + [`examples/90-repos.spec.yaml`](examples/90-repos.spec.yaml) + [`examples/kustomization.yaml`](examples/kustomization.yaml) — Buildable 3-layer Kustomize `behavior: merge` overlay with `seed_files` (`.forgejo/CODEOWNERS`), `pinned_workflows`, inert `audit:` parameters, and named `FORGEJO_URL` strategic-merge patches.
3. [`examples/audit-example.mjs`](examples/audit-example.mjs) — Minimal standalone **read-only** auditor importing `{ loadSpecs, createClient, listWorkflowFiles, probeServerSigningKeys }` from `reconcile-repos.mjs` (intended to run in a separate `CronJob` with a read-scoped token).
4. Effect-based Playwright E2E test in [`e2e/tests/repo-governance.spec.ts`](../../../../e2e/tests/repo-governance.spec.ts) proving `docs/probe.md` writes succeed (`201`) while `.forgejo/workflows/probe.yaml` writes are rejected (`>=400`).

## 5. Exported Read-Only Library Surface

`reconcile-repos.mjs` guards its CLI entrypoint with an `import.meta.url` realpath check so external read-only auditors can import its helpers without triggering mutations:

- `loadSpecs(specPath)` → `{ specDir, files, defaults, profiles, repositories }` (includes deep-merged inert `audit:` blocks per repo)
- `createClient({ baseUrl, token, fetchImpl?, timeoutMs? })` (or `(baseUrl, token, opts?)`) → `{ baseUrl, request, paginate }`
- `listWorkflowFiles(client, owner, repo, ref?)` → sorted `[{ name, path, stem, sha }]`
- `probeServerSigningKeys(client)` → cached `{ configured, gpg, ssh }`
- `parseYaml(src)`, `resolveRepoSpec(defaults, repo, profiles)` (alias `mergeSpec`), `applyLayer(base, layer)`, `validateSpecDoc(doc, sourceLabel)`

## 6. Supported Workflow Governance Policies

In `*.spec.{yaml,json}` (`defaults`, `profiles.<name>`, or per-repo entries):

- **`allowed_workflows` / `extra_allowed_workflows`:** Allowlist workflow filenames (exact stems or `cron-*` globs) under `.forgejo/workflows/`.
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
