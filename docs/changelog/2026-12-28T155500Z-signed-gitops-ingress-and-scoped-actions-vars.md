# Signed GitOps, Forgejo Signing Reconciliation, Ingress Validation & Scoped Actions Variables

- **Date (UTC):** 2026-12-28T15:55:00Z
- **Scope:** `compose/`, `docs/runbooks/k8s/`, `scripts/reconcile-repos.{mjs,test.mjs}`, `e2e/tests/signed-gitops-ingress.spec.ts`, `docs/usecases/USC-0030-signed-gitops-ingress-validation.md`

## Summary

- Wired Forgejo server-side SSH signing (`[repository.signing]` `FORMAT=ssh`, `.pub` `SIGNING_KEY` path, `INITIAL_COMMIT=always`, `CRUD_ACTIONS=always`, `MERGES=always`, `DEFAULT_TRUST_MODEL=collaborator`) with an idempotent Ed25519 key-init container in both `compose/compose.yaml` and `docs/runbooks/k8s/base/statefulset.yaml`.
- Extended `reconcile-repos.mjs` with:
  - Fail-closed `probeUserSshKeys()` and `required_signing_users` verification (`signing_user_key_missing`, `signing_user_key_unverified`, and `signing_user_key_verification_unknown` when `verified` is omitted by the API).
  - Declarative `organizations.<org>` and `users.<username>` Actions variables reconciliation (`actions_variables` and `delete_actions_variables`) alongside repository scope in both `--mode audit` and `--mode reconcile`, supporting `AGENT_RUNNER`, `CI_RUNNER`, `AI_GATEWAY_MODEL`, and `SOFTWARE_FACTORY_ENABLED`.
  - Portable `signed-gitops` profile in `docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml`.
- Added Playwright E2E test `e2e/tests/signed-gitops-ingress.spec.ts` validating HTTP/Web ingress, Git HTTPS & Git SSH transport, root & Actions OIDC + RS256 JWKS, `/api/v1/signing-key.ssh`, `ssh-keygen -Y sign`/`verify` ownership proofs, SSHSIG signed commits & tags, server-signed PR merges (`commit.verification.verified == true`), live webhook `HMAC-SHA256` (`X-Forgejo-Signature`), OCI `/v2/` bearer auth, package SHA-256 digests, and org/user/repo Actions variables reconciliation.
- Authored `USC-0030` (`docs/usecases/USC-0030-signed-gitops-ingress-validation.md`) and canonical LCD workflow `docs/runbooks/k8s/base/files/signed-gitops-verify.yaml` (offline self-tests + live signing/OIDC/advertised-JWKS/optional-commit probes).

## Verification

- `pnpm images:check` (14 pinned refs, 0 floating tags), `pnpm workflows:check`, `pnpm validate:usecases`, `pnpm test:actions` (85/85), `pnpm typecheck`, `pnpm act:signed-gitops-verify` (`ATIF-v1.8`), `kubectl kustomize docs/runbooks/k8s/overlays/dev` — all PASS.
- Full `pnpm test:e2e` (`playwright test --project=chromium` against live Docker Compose after `./compose/bootstrap.mjs`) — **13 passed (1.4m)**.

