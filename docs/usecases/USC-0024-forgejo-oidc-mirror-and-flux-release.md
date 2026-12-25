# USC-0024: Forgejo OIDC Agents, GitHub Mirroring, CODEOWNERS Automerge & Flux Release

Foundry ships a host-agnostic delivery pipeline connecting **Forgejo Actions**, **OpenBao OIDC (`auth/jwt-forgejo`)**, **CODEOWNERS-gated automerge**, **GitHub mirroring**, and **Flux CD** reconciliation.

Each privileged job requires separate administrator opt-in through
`FOUNDRY_AUTOMERGE_ENABLED`, `FOUNDRY_RELEASE_ENABLED` or `FOUNDRY_MIRROR_ENABLED`.
Leave these unset until the corresponding OpenBao role and runner are verified.

## Trigger & End-to-End Flow

1. **PR Validation (`.forgejo/workflows/validate.yaml`):**
   - Runs `pnpm images:check`, `pnpm sql:check`, and `pnpm validate:atif` on every `pull_request` and `push` to `main`.
2. **OpenBao OIDC CODEOWNERS Automerge (`.forgejo/workflows/agents.yml`):**
   - Triggered on `pull_request_review` (current-head approval only) with job-level `enable-openid-connect: true`.
   - Exchanges the job's short-lived Forgejo OIDC JWT at `${OPENBAO_ADDR}/v1/auth/jwt-forgejo/login` (strictly bound to `refs/heads/main` and exact `workflow_ref`) for a non-admin Forgejo token stored in OpenBao, then calls Forgejo's native `merge_when_checks_succeed: true` with `head_commit_id` and `force_merge: false` so server-side branch protection enforces all CODEOWNERS approvals and status checks. Explicitly skips `release/next`.
3. **Human-Gated Semantic Release (`.forgejo/workflows/release.yaml`):**
   - On `main` push, authenticates via OpenBao OIDC (`foundry-release-<org>`, bound strictly to `refs/heads/main` and exact `workflow_ref`) to open/update `release/next` (`chore(main): release vX.Y.Z`) via `git-cliff`.
   - When a human listed in `vars.RELEASE_HUMANS` merges `release/next` (verified against the Forgejo PR API `merge_commit_sha` + `merged_by.login`), idempotently creates the `vX.Y.Z` tag and Forgejo Release.
4. **Upstream GitHub Mirroring (`.forgejo/workflows/mirror-github.yaml`):**
   - On main push or a published Forgejo release verified against a human-merged release PR, mirrors **only** `refs/heads/main` and protected `refs/tags/v*` atomically (`${GITHUB_REF}:${GITHUB_REF}`, preserving annotated tags) to GitHub via OpenBao OIDC (`foundry-github-mirror`, supporting `auth_mode=pat|app`) and publishes the matching GitHub Release so `.github/workflows/release-images-bom.yml` runs automatically.
5. **Flux Automated Deployment:**
   - Downstream cluster repositories consume Foundry via a namespace-scoped Flux `Kustomization` + least-privilege `foundry-reconciler` ServiceAccount (`prune: false`, zero `v1/Secret` or cluster-scoped RBAC), reconciling automatically when pinned updates merge to the cluster config repository's `main` branch.

## Storage & Security Boundaries

- **Short-lived OpenBao OIDC sessions (zero static Forgejo repo secrets):** Workflows never store static Forgejo or GitHub secrets in Forgejo Actions; instead they exchange short-lived OIDC JWTs (`token_ttl: 2m–5m`) at OpenBao `auth/jwt-forgejo`, with underlying tokens held in OpenBao KV v2.
- **Fail-closed claim & tag bounds:** Every `jwt-forgejo` role pins exact `repository`, `ref`, `event_name`, and `workflow_ref` claims; `v*` tags are protected on Forgejo so non-human actors cannot forge release tags.

## Local Verification Gate

```bash
pnpm images:check && pnpm sql:check && pnpm validate:atif && pnpm act:release-bom
```
