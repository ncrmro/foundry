# Runbook: Multi-Org Release, Forgejo OIDC & Flux Deployment Contract

This runbook unifies Foundry's **release pipeline**, **OpenBao Forgejo OIDC federation**, and **Flux multi-org Kubernetes deployment** into a single least-privilege contract across self-hosted Forgejo orgs (for example `ks.systems`, `ncrmro`, `artera`, `eonmun`).

It complements `docs/runbooks/openbao-github-integration.md` (Forgejo → OpenBao → GitHub mirroring) and [docs/action-platforms.md](../action-platforms.md) (split-privilege LCD workflow rules).

---

## 1. End-to-End Architecture

```text
Reviewed PR merged to main
  └─► Release Proposal job (top-level job, OIDC → OpenBao foundry-release-<org>)
        ├─► Normal commit: git-cliff opens/updates `release/next` PR (`chore(main): release vX.Y.Z`)
        └─► Human-merged `chore(main): release vX.Y.Z`: tags `vX.Y.Z` + publishes release notes
              ├─► Tier-0 (public upstream, e.g. ks.systems/*):
              │     mirror-github.yaml (OIDC → OpenBao foundry-github-mirror)
              │       └─► GitHub Actions (.github/workflows/ + release-images-bom.yaml)
              │             └─► Digest-pinned ghcr.io OCI + SLSA/cosign provenance
              │                   └─► Cluster config PR bumps @sha256 digest → Flux reconciles
              └─► Tier-1 (org apps, e.g. ncrmro/*, artera/*, eonmun/*):
                    buildx-oci + `flux push artifact` (OIDC → OpenBao foundry-release-<org>)
                      └─► Forgejo OCI Registry (RustFS-backed)
                            └─► Tenant Flux OCIRepository + Kustomization
                                  (impersonates namespace-scoped `<org>-<app>-reconciler` SA)
```

### Core Security Invariants

1. **Zero `kubectl apply` workload RBAC for external repo CI:** Application repositories never hold Kubernetes credentials that can mutate `Deployment`, `StatefulSet`, `Secret`, `RBAC`, or `NetworkPolicy` objects directly.
2. **Zero static per-repo release or registry tokens in Forgejo:** Workflows on protected refs (`main`, `v*`) exchange a short-lived Forgejo OIDC JWT at OpenBao (`auth/jwt-forgejo`) for org-scoped credentials (`token_ttl: 2m`, `token_max_ttl: 5m`).
3. **Strict split-privilege jobs (`RQ-0100`):** Untrusted build/test/eval jobs hold zero forge, OpenBao, or Kubernetes credentials. Only the deterministic top-level release/publisher job enables OIDC (`enable-openid-connect: true`).
4. **Human-in-the-loop semantic releases:** Automated workflows may update the `release/next` branch/PR (`git-cliff`) and moving `alpha` prerelease, but only a human merge of `chore(main): release vX.Y.Z` mints a `v*` tag and triggers production promotion.

---

## 2. Unified OIDC Claim & Org Mapping Contract

Forgejo Actions OIDC JWTs are consumed in two places: **OpenBao** (for forge/registry/mirror secrets) and optionally **Kubernetes** (only for read/reconcile-trigger status checks). Both MUST enforce the same org + protected-ref boundary:

| Concern | Contract |
| :--- | :--- |
| **Issuer** | `https://<forgejo-host>/api/actions` |
| **Allowed refs for privileged roles** | `refs/heads/main` and `refs/tags/v*` only (`refs/pull/*` and feature branches MUST fail closed) |
| **Token lifetime** | JWT max `<= 3600s`; OpenBao session `token_ttl=2m`, `token_max_ttl=5m` |
| **Audience separation** | Distinct audience per trust boundary — never combine audiences in one token:<br>• `openbao-foundry-release-<org>` (org release, Forgejo bot, RustFS/OCI push)<br>• `openbao-foundry-mirror` (Tier-0 GitHub mirroring)<br>• `kubernetes-<cluster>-flux-trigger` (optional read + reconcile-patch only) |
| **Org claim check** | Verify live Forgejo JWT claims on the target instance before binding roles: bind `repository_owner` when emitted, or glob `repository: ["<org>/*"]` (matching Kubernetes `claims.repository.split('/')[0]`) so OpenBao and Kubernetes agree byte-for-byte on org ownership. |
| **`workflow_call` constraint** | Per [docs/action-platforms.md](../action-platforms.md), Forgejo only issues OIDC ID tokens to caller-declared jobs with `runs-on` + `enable-openid-connect: true` — **not** inside multi-job reusable `workflow_call` targets. Always perform the OIDC exchange in the top-level publisher/release job. |

---

## 3. OpenBao Org Roles (Replacing Static Repo Secrets)

Replace static `secrets.RELEASE_TOKEN`, `secrets.FOUNDRY_BOT_TOKEN`, and `secrets.RUSTFS_*` repo secrets with org-scoped OpenBao KV v2 paths and JWT roles:

### KV v2 Secret Layout

```text
secret/data/platform/foundry-github          # Tier-0 GitHub mirror PAT/App + webhook_secret
secret/data/foundry/<org>/release            # Per-org release bot token + OCI push + RustFS cache creds
```

### Per-Org OpenBao Policy & JWT Role

```hcl
# Policy: foundry-release-<org>
path "secret/data/foundry/<org>/release" {
  capabilities = ["read"]
}
```

```bash
bao write auth/jwt-forgejo/role/foundry-release-<org> \
  role_type="jwt" \
  user_claim="sub" \
  bound_audiences="openbao-foundry-release-<org>" \
  bound_claims_type="glob" \
  bound_claims='{"repository":["<org>/*"],"ref":["refs/heads/main","refs/tags/v*"]}' \
  token_policies="foundry-release-<org>" \
  token_ttl="2m" \
  token_max_ttl="5m"
```

> **Why glob `repository: ["<org>/*"]`:** It works uniformly across Forgejo versions regardless of whether `repository_owner` is populated as a separate claim, and matches the `claims.repository.split('/')[0]` convention used in Kubernetes `AuthenticationConfiguration`.

---

## 4. Release Workflow Alignment (`release.yml` + `release-images-bom.yaml` + `buildx-oci.yaml`)

1. **Release proposal & tagging (`.github/workflows/release.yml` / `.forgejo/workflows/release.yaml`):**
   - On `push` to `main`:
     - If commit subject matches `^chore\(main\): release v[0-9]+\.[0-9]+\.[0-9]+`, tag `vX.Y.Z` and create the release.
     - Otherwise, run `git-cliff --bumped-version` and open/update the `release/next` PR using the org's `foundry-bot` token fetched from OpenBao (never built-in `FORGEJO_TOKEN`, which maps to virtual actor `id: -2` and cannot open PRs or trigger downstream workflows).
2. **Tier-0 Image BOM & GHCR Retag (`actions/workflows/release-images-bom.yaml`):**
   - Verifies all manifests under `deploy/` and `examples/` are pinned by `@sha256:` digest (`node scripts/images-bom.mjs --check`).
   - Emits `foundry-images-bom.json` + `.sha256`, mirrors under `ghcr.io/<owner>/foundry/<registry>/<repo>`, and attaches provenance attestations.
   - **Forgejo `ACT=true` hygiene:** Do **not** gate dry-run mode on `[ "${ACT:-}" = "true" ]` alone when running on live Forgejo runners (`forgejo-runner` is derived from `nektos/act` and sets `ACT=true` in production jobs). Gate local dry-runs on an explicit `ACT_OUT_DIR` or `inputs.dry_run == 'true'`.
3. **Tier-1 OCI Image & Manifest Artifact Push (`buildx-oci.yaml` + `flux push artifact`):**
   - Build zstd OCI image layers with RustFS `type=s3` cache (`compression=uncompressed` for local ZFS-backed RustFS; `zstd` for WAN).
   - Tag by immutable release version (`vX.Y.Z`) and commit SHA (`sha-<short>`), never mutable `latest` alone.
   - For Tier-1 apps deployed directly from their own repo, push the rendered Kustomize/manifest bundle as an OCI artifact (`flux push artifact oci://<registry>/<org>/<app>:vX.Y.Z --path=./deploy --source=... --revision=...`).

---

## 5. Flux Multi-Org Isolation & Role Mapping

The platform cluster config repository (e.g. `ncrmro/ks-config`) remains the **single authority** for org onboarding, namespace boundaries, and reconciler RBAC.

### Platform-Owned Resources (Admin-Applied Once per Tenant App)

For each `<org>/<app>`, the cluster config repo defines:

1. **Tenant `Namespace`** with Pod Security Admission (`enforce: restricted`), `ResourceQuota`, and default-deny `NetworkPolicy`.
2. **Namespace-scoped reconciler identity (`<org>-<app>-reconciler`):**
   - `ServiceAccount` in the tenant namespace (or `flux-system` for core cluster apps).
   - Namespace-scoped `Role` + `RoleBinding` granting only the exact workload/routing kinds that app needs (`deployments`, `services`, `configmaps`, `httproutes`, `networkpolicies`) plus read-only `apps/replicasets` and `v1/pods` for Flux `wait: true` health checks.
   - **Explicit denials:** zero `v1/Secret` access, zero RBAC/VAP/CRD/Namespace/PV/PVC writes, zero `delete` verb when `spec.prune: false` (mandatory on stateful apps).
3. **Controller & Admission Guardrails:**
   - Run `kustomize-controller` and `helm-controller` with `--no-cross-namespace-refs=true` once tenant Flux CRs live in tenant namespaces.
   - Enforce a `ValidatingAdmissionPolicy` (`failurePolicy: Fail`) requiring:
     - `spec.url` matches an exact allowlisted `<org>/<repo>` URL (or OCI prefix) on `branch: main` / semver `v*`.
     - `spec.serviceAccountName` is explicitly set (`!= 'kustomize-controller'`) and matches `<name>-reconciler`.
     - Inline `spec.patches`, `spec.images`, `spec.postBuild`, `spec.components`, `spec.targetNamespace`, and `spec.kubeConfig` are forbidden.
     - `spec.prune: true` is forbidden on stateful workloads.

### Connecting External Repo Actions to Flux (3 Supported Tiers)

| Mode | Mechanism | K8s OIDC Required? | When to Use |
| :--- | :--- | :--- | :--- |
| **1. Pure Pull (Default)** | Repo pushes `vX.Y.Z` OCI artifact (`flux push artifact`) or `main` commit; Flux polls `OCIRepository`/`GitRepository` or receives a Forgejo webhook via `notification-controller` `Receiver`. | **No** | Default for all Tier-1 org apps (`ncrmro/*`, `artera/*`, `eonmun/*`). |
| **2. Scoped OIDC Reconcile Trigger** | Repo Action authenticates with `aud: kubernetes-<cluster>-flux-trigger`. Its OIDC group (`oidc:forgejo:repo:<org>/<repo>:...` or `oidc:forgejo:flux-trigger:owner:<org>`) is bound only to `get, list, watch` + `patch` on its single named `Kustomization`/`OCIRepository` (backed by a CEL VAP allowing only `reconcile.fluxcd.io/requestedAt` annotation updates). | **Minimal** (no workload write RBAC) | When CI must synchronously trigger and wait for Flux rollout health (`flux reconcile --wait`). |
| **3. Digest-Bump PR to Cluster Repo** | Repo publishes attested Tier-0 OCI artifact to `ghcr.io` (`@sha256:...`); PR updates the pinned digest in `ks-config`; Flux only watches `ks-config` `main`. | **No** | Mandatory for Tier-0 platform components (`ks.systems/*`, `envoy-gateway`, `openbao`, `kanidm`). |

---

## 6. Verification Checklist

Before onboarding a new org or repo to automated release + Flux deployment:

- [ ] **OpenBao OIDC fail-closed check:** Confirm a `pull_request` or feature-branch workflow fails `POST /v1/auth/jwt-forgejo/login`, while `refs/heads/main` and `refs/tags/v*` succeed with `ttl <= 5m`.
- [ ] **No static release secrets:** Confirm the repo has zero static `RELEASE_TOKEN`, `FOUNDRY_BOT_TOKEN`, or `kubeconfig` secrets configured in Forgejo.
- [ ] **Digest pinning:** Confirm `node scripts/images-bom.mjs --check` passes for Tier-0 images and `flux push artifact` publishes immutable tags (`vX.Y.Z` / `sha-<short>`) for Tier-1 apps.
- [ ] **Flux isolation check:** Confirm `<org>-<app>-reconciler` cannot read `v1/Secret`, cannot mutate resources outside its namespace, and that inline `spec.patches` / cross-org `spec.url` mutations are denied by the `ValidatingAdmissionPolicy`.
- [ ] **Dry-run parity:** Confirm `ACT_OUT_DIR` (not `ACT=true`) controls local `nektos/act` dry-runs so live Forgejo runners never silently skip release steps.
