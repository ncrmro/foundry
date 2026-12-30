# Route Organization Human-Maintainer CODEOWNERS to Built-In `@<org>/Owners` Team

- **Timestamp (UTC):** 2026-12-30T04:16:00Z
- **Scope:** `docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs`, `scripts/reconcile-repos.test.mjs`, `SPEC.md`, `docs/runbooks/k8s/reconciler/examples/90-repos.spec.yaml`

## Summary

- Protected Forgejo's built-in `Owners` organization team (`permission: "owner"`, `includes_all_repositories: true`) in `reconcileRepo()` so referencing `forgejo_team: Owners` for `CODEOWNERS` resolution can never create, PATCH, prune, or redundantly attach repositories to `Owners` (emits a non-mutating `skipped_builtin_owners_team:<org>/Owners` warning if accidentally listed in `teams:`).
- Updated `SPEC.md` (`FR-027`, `SC-014`) and `docs/runbooks/k8s/reconciler/examples/90-repos.spec.yaml` so human-maintained `CODEOWNERS` rules (release metadata and policy/workflow/agent guidance files) resolve to `@<org>/Owners` on organization repositories and `@<maintainer>` on personal user repositories.
- Added unit and mock-Forgejo reconciliation tests in `scripts/reconcile-repos.test.mjs` proving `@<org>/Owners` expansion on orgs, `@<member>` fallback on user namespaces, and zero API mutations against Forgejo's built-in `Owners` team.

## Observability & Product Metrics

- **Observability:** N/A (reconciler script + spec contract; tracked via existing `foundry-repo-reconcile` Job logs).
- **Product metrics:** N/A
