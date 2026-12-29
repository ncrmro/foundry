# Squash-Default Merge Policy & Milestone Fast-Forward Specification (`FR-026`, `SC-013`)

- **Timestamp (UTC):** 2026-12-29T22:28:00Z
- **Scope:** `SPEC.md`

## Summary

- Added **FR-026** to `SPEC.md` requiring enrolled repositories to default to squash merges (`allow_squash_merge: true`, `default_merge_style: "squash"`, `allow_merge_commits: false`) and requiring unattended Foundry merges to always use `squash`.
- Documented the explicit exception path for `milestone/*` and `release/*` integration branches: repositories may opt in to `allow_fast_forward_only_merge: true` (to fast-forward already-squashed milestone commits onto `main` without merge commits) or cherry-pick individual squashed commits via PRs.
- Added **SC-013** requiring read-only audit detection and idempotent reconciler convergence of repository merge settings.

## Observability & Product Metrics

- **Observability:** Reconciler merge-setting drift is reported via `reconcile-repos.mjs --mode audit` (`repo_settings:allow_merge_commits,default_merge_style,...`) and tracked on `foundry-observability-v1`.
- **Product metrics:** N/A
