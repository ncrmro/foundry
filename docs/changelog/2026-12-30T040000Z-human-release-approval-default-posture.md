# 2026-12-30T04:00:00Z — Default Human Release Approval Posture (FR-027)

## Summary

Codified **human release approval** as the default Foundry posture in `SPEC.md` (`FR-027`, `SC-014`) and `docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml`:

- Ordinary issues and pull requests automatically flow through `@foundry` implementation, `@foundry-review` independent native review, and `@foundry` squash auto-merge once approved and green, unless explicitly opted out.
- Release pull requests (`.release/**`, `cliff.toml`, `release-please--*`, `chore(release):*`, `release/*`) and release tags (`v*`, `*-v*`, `*-rev*`) remain hard-gated on human approval and human merge.
- Hardened the portable `auto-merge` profile with `block_on_official_review_requests: true`, `enable_merge_whitelist: false`, and a `release/*` branch protection rule.

## Observability

- Reconciler convergence and drift for `FR-027` are tracked on `foundry-observability-v1` (panels 14–17: failed jobs, reconciler readiness, and lifecycle events) alongside `FoundryRepoReconcileFailed` in `docs/runbooks/grafana/foundry-reconciler-alerts.yaml`.

## Product metrics

- Product metrics: N/A (spec and portable profile update; existing Kimball macros `factory_squash_policy` and `factory_squash_summary` in `docs/runbooks/duckdb/evals/35_factory.sql` continue to track squash-default compliance).
