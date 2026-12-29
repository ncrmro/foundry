# Team-Driven CODEOWNERS and Bot Permission Reconciliation

- **Timestamp (UTC):** 2026-12-29T22:16:00Z
- **Scope:** `docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs`, `scripts/reconcile-repos.test.mjs`

## Summary

Extended the declarative Foundry repository reconciler (`reconcile-repos.mjs`) to manage CODEOWNERS teams and `@foundry` / `@foundry-review` bot permissions from a single top-level `teams:` catalog with minimal churn:

- **Logical `teams:` catalog + layered repo references (`teams:`, `codeowners:`):** Declare team members, default permissions (`read`, `write`, `admin`), and CODEOWNERS expansion mode (`auto`, `team`, `members`) once and reference them across profiles and repositories.
- **Automatic Organization vs Personal-User projection (`probeOwnerKind`):**
  - For Forgejo Organization owners (`GET /orgs/{owner}` returns `200`), creates/updates native Forgejo org teams, adds missing members, attaches enrolled repositories, and emits `@<org>/<team>` entries in `CODEOWNERS`.
  - For personal user owners (`GET /orgs/{owner}` returns `404`), projects team permissions to direct per-repo collaborator grants (skipping the personal owner account itself and leaving unrelated collaborators untouched) and expands team CODEOWNERS entries to `@<member>`.
- **Least-churn `CODEOWNERS` management (`reconcileCodeownersContent`):** Uses a bounded `# BEGIN FOUNDRY MANAGED CODEOWNERS` / `# END FOUNDRY MANAGED CODEOWNERS` section placed before preserved repo-specific path rules (preserving Forgejo's last-match-wins specificity), folds duplicate managed patterns to converge in one pass, automatically falls back to a single idempotent PR (`chore/foundry-reconcile-codeowners`) when `CODEOWNERS` is branch-protected, and issues zero writes on subsequent runs.
- **Targeted CLI filtering (`--repos`):** Allows scoping dry-run audits and pilot rollouts to specific repositories (`--repos owner/repo1,owner/repo2`).

## Verification

- `node --test scripts/reconcile-repos.test.mjs` (40/40 passing, including org-team creation, personal-owner collaborator projection, protected `CODEOWNERS` PR fallback, and second-pass zero-churn idempotency).

## Observability & Product Metrics

- **Observability:** Reconciler CronJob/Job execution and drift signals are monitored via the Foundry Observability dashboard (`foundry-observability-v1`, [dashboards/foundry-observability.json](../../dashboards/foundry-observability.json)) and `reconcile-repos.mjs` structured summary logs (`drift=`, `warnings=`, `actions=`).
- **Product metrics:** N/A
