# USC-0030: Cryptographically Signed GitOps, Forgejo Signing Reconciliation & Ingress/Protocol Validation

Enforce end-to-end cryptographic provenance across Git transport, Forgejo server-signed merges, declarative repository reconciliation, Actions OIDC identity, webhook HMAC-SHA256 authenticity, and OCI/package digests—verifiable locally on Docker Compose before rolling out to Kubernetes clusters.

## Trigger & Flow

1. **Instance SSH Signing Bootstrap (`compose/` & `docs/runbooks/k8s/base/`):**
   - Before Forgejo starts, an idempotent init step (`forgejo-signing-init` in `compose/compose.yaml` or `init-signing-key` in `docs/runbooks/k8s/base/statefulset.yaml`) generates a dedicated Ed25519 SSH signing keypair (`signing_key` / `signing_key.pub`) inside the Forgejo data volume if absent.
   - Forgejo loads `[repository.signing]` via environment variables:
     - `FORGEJO__repository_0X2E_signing__FORMAT=ssh`
     - `FORGEJO__repository_0X2E_signing__SIGNING_KEY=<path>/signing_key.pub` (**must** point to the `.pub` file; Forgejo resolves the sibling private key automatically)
     - `FORGEJO__repository_0X2E_signing__INITIAL_COMMIT=always`
     - `FORGEJO__repository_0X2E_signing__CRUD_ACTIONS=always`
     - `FORGEJO__repository_0X2E_signing__MERGES=always` (avoids unsigned self-merges / unapproved merges being rejected when `require_signed_commits: true`)
     - `FORGEJO__repository_0X2E_signing__DEFAULT_TRUST_MODEL=collaborator`
   - Forgejo exposes its instance public signing key at `GET /api/v1/signing-key.ssh` and automatically signs initial commits, web/API `/contents` edits, and PR merges.
2. **Declarative Signing & Governance Reconciliation (`reconcile-repos.mjs`):**
   - The `signed-gitops` profile in [`docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml`](../runbooks/k8s/reconciler/examples/00-profiles.spec.yaml) declaratively reconciles:
     - `branch_protection.require_signed_commits: true` (preflight-guarded by `probeServerSigningKeys()` against `/api/v1/signing-key.{gpg,ssh}`)
     - `gobwas/glob`-safe `**` `protected_file_patterns` covering `CODEOWNERS`, workflow directories (`.forgejo/`, `.gitea/`, `.github/`), `sources.yaml`, and `releases/**`
     - `actions_variables` and `delete_actions_variables` at **organization** (`organizations.<org>`), **user** (`users.<username>`), and **repository** scopes (`AGENT_RUNNER`, `CI_RUNNER`, `AI_GATEWAY_MODEL`, `SOFTWARE_FACTORY_ENABLED`, `FOUNDRY_SIGNING_FORMAT`, etc.) in both `--mode audit` dry-run and `--mode reconcile`
     - `required_signing_users` audited fail-closed via `probeUserSshKeys()` against `/api/v1/users/{username}/keys` (`signing_user_key_missing`, `signing_user_key_unverified`, and `signing_user_key_verification_unknown` when the API omits `verified`)
3. **Transport, Identity & Provenance Verification (`signed-gitops-verify.yaml` & Playwright E2E):**
   - **Ingress & Git transports:** Validates HTTP/Web UI, Git HTTPS, and Git SSH (`ssh://git@<host>:<port>/<owner>/<repo>.git`).
   - **OIDC & JWKS:** Validates `/.well-known/openid-configuration`, `/api/actions/.well-known/openid-configuration`, and `/api/actions/.well-known/keys` (RS256 RSA JWKS) for zero-secret downstream KMS/cluster auth (cross-linked with [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md)).
   - **SSHSIG Commits, Tags & Server-Signed Merges:** Validates `ssh-keygen -Y sign` / `-Y verify` key ownership proof, user/bot `SSHSIG` signed commits (`git commit -S`) and signed tags (`git tag -s`), and Forgejo server-signed PR merges (`commit.verification.verified == true`).
   - **Webhook & Package Integrity:** Validates webhook `HMAC-SHA256` signatures (`X-Forgejo-Signature`), OCI `/v2/` bearer token authentication, and SHA-256 digest-verified package/artifact retrieval (cross-linked with [`USC-0011`](USC-0011-retag-image-bom-attestation.md)).

```text
User / Bot (Ed25519 or FIDO2 sk-ssh-ed25519)
  -> SSHSIG commit (-S) & tag (-s) pushed over Git SSH / HTTPS
  -> Independent reviewer approves PR on protected main (require_signed_commits=true)
  -> Forgejo merges & signs merge commit with instance SSH key (/api/v1/signing-key.ssh)
  -> Forgejo Actions mints OIDC JWT (/api/actions/.well-known/keys RS256 JWKS)
  -> Downstream KMS/cluster signs OCI digests (--tlog-upload=false, USC-0011) & deploys (USC-0016)
```

## Storage & Security Boundaries

- **Key custody:** Instance SSH private keys stay strictly inside Forgejo's persistent volume (`0600`, owned by UID `1000`); only the public key is served at `/api/v1/signing-key.ssh`. Never commit private keys or publish them under RustFS `pages/`.
- **Private transparency log isolation:** Downstream KMS-backed OCI signing (`cosign sign/attest --tlog-upload=false`, see [`USC-0011`](USC-0011-retag-image-bom-attestation.md)) MUST disable public transparency logs so private repository names and internal hostnames never leak.
- **Webhook allowlist boundary:** Local Docker Compose enables `FORGEJO__webhook__ALLOWED_HOST_LIST=loopback,private,host.docker.internal` for hermetic E2E verification; production overlays MUST restrict `ALLOWED_HOST_LIST` to explicit internal webhook receivers.
- **Uncompressed evidence:** Verification runs emit plain `ATIF-v1.8` JSON traces (no gzip/zstd wrapping) so DuckDB `httpfs` and CI gates can inspect them directly.

## Reference Artifacts

- **Docker Compose & K8s signing config:** [`compose/compose.yaml`](../../compose/compose.yaml), [`docs/runbooks/k8s/base/statefulset.yaml`](../runbooks/k8s/base/statefulset.yaml)
- **Reconciler profile & unit tests:** [`docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml`](../runbooks/k8s/reconciler/examples/00-profiles.spec.yaml), [`scripts/reconcile-repos.mjs`](../../scripts/reconcile-repos.mjs), [`scripts/reconcile-repos.test.mjs`](../../scripts/reconcile-repos.test.mjs)
- **End-to-end Compose test:** [`e2e/tests/signed-gitops-ingress.spec.ts`](../../e2e/tests/signed-gitops-ingress.spec.ts)
- **Canonical LCD workflow:** [`docs/runbooks/k8s/base/files/signed-gitops-verify.yaml`](../runbooks/k8s/base/files/signed-gitops-verify.yaml) (symlinked at [`actions/workflows/signed-gitops-verify.yaml`](../../actions/workflows/signed-gitops-verify.yaml), offline smoke via `pnpm act:signed-gitops-verify`)
- **Cross-linked contracts:** [`USC-0011`](USC-0011-retag-image-bom-attestation.md) (retag-only OCI BOM & private KMS attestation), [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md) (Forgejo OIDC push-to-cluster deployment)

## Operational Value

- **Zero-surprise production rollouts:** Every cryptographic primitive—SSH signing, `require_signed_commits` preflight, OIDC JWKS, webhook HMAC, and package digests—is exercised deterministically against a real Forgejo 17 instance in Docker Compose before touching production clusters.
- **Portable foundation for hardware-backed GitOps:** Downstream platforms (such as `ks.systems/services`) layer hardware-backed FIDO2/YubiKey (`sk-ssh-ed25519@openssh.com`), OpenBao Transit KMS, and mobile Secure Enclave approvals directly on top of this portable Forgejo contract.
