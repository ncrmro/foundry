# 2026-12-30: Validate and enforce `enable_approvals_whitelist` and `ignore_stale_approvals` on `main`

- Added `validateBranchProtectionSpec()` to `docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs` so boolean, integer, string, and string-array branch protection fields (including `enable_approvals_whitelist` and `ignore_stale_approvals`) are type-checked during spec load.
- Explicitly declared `enable_approvals_whitelist: false` and `ignore_stale_approvals: false` in Layer 0 `docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml` under `profiles.auto-merge.branch_protection` so undrafted PRs automatically trigger `@foundry-review` and squash auto-merge via `@foundry` without approvals-whitelist or stale-approval drift.
- Added unit tests in `scripts/reconcile-repos.test.mjs` covering validation rejection and two-pass convergence (`reconcile` → `in_sync`).

## Observability

- Reconciler drift and convergence remain tracked under the canonical `foundry-observability-v1` Grafana dashboard (`https://grafana.ncrmro.com/d/foundry-observability-v1`) via `foundry-repo-reconcile` job status and drift counters.

## Product metrics

- Product metrics: N/A
