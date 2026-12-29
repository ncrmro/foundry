# Reconciler Forgejo 17 `cannot commit` 403 PR Fallback

- **Timestamp (UTC):** 2026-12-29T22:19:00Z
- **Scope:** `docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs`, `scripts/reconcile-repos.test.mjs`

## Summary

- Extended `isProtectedPathError` to match Forgejo 17's HTTP 403 `"user cannot commit to repo"` response when `enable_push: false` blocks direct API file updates on protected `main`, allowing `CODEOWNERS` reconciliation to automatically fall back to a single idempotent PR (`chore/foundry-reconcile-codeowners`).

## Observability & Product Metrics

- **Observability:** N/A (reconciler error-handling refinement)
- **Product metrics:** N/A
