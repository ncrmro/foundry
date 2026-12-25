# Flux OCI Hardening & Keystone Fleet Defaults

This deep-dive progressively discloses the optional hardening and multi-cluster fleet defaults used by `ks.systems/services` on top of the canonical **Self-Hosted K3s** deployment pattern ([`USC-0016`](../../usecases/USC-0016-k3s-oidc-push-deploy.md)).

## 1. 4-Bucket OCI Taxonomy

Organize published OCI artifacts under four predictable buckets so admission policies and mirrors can scope permissions cleanly:

| Bucket | Contents | Private Foundry Path | Optional Public Mirror |
| --- | --- | --- | --- |
| `flux/` | Rendered Flux OCI manifest bundles (`flux push artifact`) | `oci://git.<domain>/<org>/flux/<repo>` | `oci://ghcr.io/<org>/flux/<repo>` |
| `charts/` | Packaged Helm charts | `oci://git.<domain>/<org>/charts/<chart>` | `oci://ghcr.io/<org>/charts/<chart>` |
| `containers/` | Application container images | `oci://git.<domain>/<org>/containers/<app>` | `oci://ghcr.io/<org>/containers/<app>` |
| `vendor/` | Mirrored third-party images | `oci://git.<domain>/<org>/vendor/<app>` | — |

## 2. Offline Cosign Signing via OpenBao Transit KMS

- **Non-exportable key:** Provision an `ecdsa-p256` key in OpenBao Transit (`transit/keys/foundry-oci-signer`) with `exportable=false` and `allow_plaintext_backup=false`.
- **Repo-bound short-lived JWT role:** Bind each publishing repo to a dedicated Forgejo Actions JWT role (`token_ttl=120s`, `bound_claims.repository="<org>/<repo>"`) with sign-only + public-key-read permissions on `transit/keys/foundry-oci-signer`.
- **Zero external transparency log dependency:** Sign with `--yes --tlog-upload=false --key hashivault://foundry-oci-signer` so air-gapped or private clusters verify offline against `Secret/flux-system:keystone-oci-cosign-pub`.

## 3. Cluster Trust Root & CEL Admission Guardrail

- **Trust root ownership:** `Secret/flux-system:keystone-oci-cosign-pub` is outside CI and unprivileged Flux authority.
  - **Fleet clusters:** Commit `cosign.pub` (or a multi-key overlap bundle `cosign-v1.pub` + `cosign-v2.pub` during rotation) in the privileged platform overlay via `secretGenerator`, and assert it matches `transit/keys/foundry-oci-signer` during OpenBao reconciliation.
  - **Appliances:** Bake the pinned `.pub` bundle into the signed OS image bootstrap manifests so Flux verifies Day-0 updates offline.
- **Admission CEL guardrail:** Enforce on `OCIRepository` resources that `spec.verify.provider == "cosign"` and `spec.verify.secretRef.name == "keystone-oci-cosign-pub"`.

## 4. Release Channels & Outbound Mirroring

- **`nightly`:** `main` (mutable, `cosign copy --force`) + `sha-<12>` (immutable) on every merge to `main`.
- **`rc` / `stable`:** Immutable semver tags (`v0.1.0-rc.N`, `v0.1.x`) promoted after dogfooding and mirrored outbound to GHCR via `cosign copy` using a separate mirror role with zero Transit signing permissions.
