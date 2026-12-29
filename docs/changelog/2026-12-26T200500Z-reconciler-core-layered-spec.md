# 2026-12-26: Fail-Closed Layered Reconciler Core, Explicit Settings Passthrough & Read-Only Audit Library Surface (`#18`)

## Summary

Hardened Foundry's zero-dependency declarative Forgejo repository reconciler (`docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs`) into a fail-closed, lexically layered governance engine with an exported read-only JS library surface, while fixing live Forgejo 17 governance hazards and scrubbing downstream leaks from `docs/cosign-signing.md`.

## Key Changes

- **Fail-closed `parseYaml()` + JSON parity:** Rejects unsupported YAML syntax (`|-`, `|+`, `>`, `>-`, `>+`, `&`, `*`, `<<:`, flow maps `{...}`, multi-document `---`, tab indentation, and unparsed/mis-indented trailing lines) and unknown config keys before any Forgejo API call; fixes quoted commas inside `[...]` flow sequences and preserves all-digit 40/64-character commit SHAs as strings.
- **Explicit-only `settings:` passthrough:** Replaced hardcoded 4-field `desiredSettings` defaults (`description`, `private`, `default_branch`, `has_actions`) with an explicit-only `settings:` map validated against Forgejo's `GET /repos/{owner}/{name}` response so omitted keys are never clobbered.
- **`--spec <dir>` lexical layering & inert `audit:`:** Added `loadSpecs(specPath)` supporting single files or directories of lexically sorted `*.spec.{yaml,yml,json}` layers (with legacy `repos.{yaml,yml,json}` fallback), resolving `specDir` via `fs.realpathSync` on the first layer file so Kubernetes ConfigMap `..data/` symlinks do not trip `readContainedSpecFile()`. Deep-merges per-repo `audit:` blocks across layers without ever sending them to Forgejo.
- **Scale, fault isolation & safe protected-file delivery:** Added pagination (`client.paginate`) across Forgejo list endpoints, bounded concurrency (`--concurrency` / `RECONCILE_CONCURRENCY`), per-repo `try/catch` fault isolation, clean skipping of `archived` / `mirror` / `empty` repos, single-listing reuse of `listWorkflowFiles()`, `gobwas/glob` `**` `protected_file_patterns` fixes, protected-path rejection (`ErrFilePathProtected` 403/422) warning conversion, create-if-missing `seed_files`/`seed_file_refs`, and non-auto-merging branch+PR delivery (`delivery: "pr"`).
- **40/64-hex SHA pins & signing-key preflight:** Widened `pinned_workflows` SHA validation to 40-hex (SHA-1) and 64-hex (SHA-256) per `#17`; added cached `/api/v1/signing-key.{gpg,ssh}` preflight guard refusing to flip `require_signed_commits: true` when instance signing is unconfigured unless explicitly overridden.
- **Exported read-only library surface & Kustomize base/examples:** Exported `{ loadSpecs, createClient, listWorkflowFiles, parseYaml, resolveRepoSpec, probeServerSigningKeys, ... }` with `import.meta.url` entrypoint guard; updated `docs/runbooks/k8s/reconciler/` manifests to mount `foundry-repos-spec` at `--spec /spec`; added 4 vendor-neutral reference examples (`examples/00-profiles.spec.yaml`, `examples/50-downstream-policy.spec.yaml` + `90-repos.spec.yaml` + `kustomization.yaml`, `examples/audit-example.mjs`, and effect-based `gobwas/glob` write-rejection E2E assertions in `e2e/tests/repo-governance.spec.ts`).
- **Docs cleanup:** Resolved key-isolation contradictions between sections 1–2 and section 4 of `docs/cosign-signing.md` and scrubbed downstream private identifiers.

## Amended: Observability, Annotations & Links

**Observability.** At 2026-12-29 18:22 UTC the retained failed Jobs included one bootstrap and three scheduled Jobs. Retention limits this point sample to objects still present at inspection. Compare the applied revision and successful completion after the next apply. A missing series cannot establish convergence. [Source panels 14–15](../runbooks/grafana/foundry-observability-dashboard.json) distinguish failures from readiness. Check [FoundryRepoReconcileFailed, FoundryReconcilerNotReady and FoundryReconcilerMetricsAbsent](../runbooks/grafana/foundry-reconciler-alerts.yaml) independently.

**Product metrics.** No apply fact exists. A [Forgejo Action run](../runbooks/duckdb/evals/30_ops.sql) alone cannot prove an apply. Preserve the repository, immutable revision and UTC apply receipt before computing a recovery interval.

Annotations — `event:reconciler-apply` is pending. No verified activation receipt or comparison window exists. The repository below is a placeholder. See the [receipt and link contract](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection).

<!-- foundry-annotation {"repo":"example/project","event":"reconciler-apply","receipt":"pending","outcome":"pending","time":"pending","verified":false,"text":"Reconciler apply"} -->

```promql
# measure=failed-jobs datasource=prometheus panel=foundry-changelog/7
max by(namespace,job_name)(kube_job_failed{namespace="foundry",condition="true",job_name=~"foundry-repo-reconcile(-scheduled-[0-9]+)?"}) > 0
```
