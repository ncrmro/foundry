# USC-0016: Self-Hosted K3s Deployment (Signed Flux OCI Default & OIDC Push)

Deploy Kubernetes workloads to a self-hosted **K3s** cluster from Forgejo Actions with **zero long-lived kubeconfig secrets**.

- **Canonical default — Signed Flux OCI Pull-Deploy:** Forgejo Actions renders Kustomize manifests, pushes an immutable `sha-<12>` + channel (`main` / `v*`) OCI bundle (`flux/<repo>`), and signs it with Cosign via OpenBao Transit KMS. In-cluster Flux (`OCIRepository` + `Kustomization`) verifies the signature offline against `Secret/flux-system:keystone-oci-cosign-pub` and reconciles continuously — **zero `kubectl` credentials in CI**. Consumers like `ks.systems/services` and `ncrmro/data-lake` standardize on this canonical Foundry workflow ([`flux-oci-publish.yaml`](../runbooks/k8s/base/files/flux-oci-publish.yaml)).
- **Lightweight alternative — Forgejo OIDC Push:** For single-node K3s boxes without Flux, apply directly from Actions using a short-lived OIDC JWT verified by K3s `kube-apiserver` ([`k3s-oidc-deploy.yaml`](../runbooks/k8s/base/files/k3s-oidc-deploy.yaml)).

> **Progressive disclosure (Keystone fleet defaults):** For the 4-bucket OCI taxonomy (`flux/`, `charts/`, `containers/`, `vendor/`), OpenBao Transit KMS `--tlog-upload=false` setup, CEL `verify.secretRef` admission guardrails, multi-key rotation, and GHCR outbound mirroring, see [`docs/runbooks/k8s/flux-oci-hardening.md`](../runbooks/k8s/flux-oci-hardening.md).

## When to Choose Signed Flux OCI vs. OIDC Push

| Dimension | Signed Flux OCI Pull (Canonical Default) | Forgejo OIDC Push (No-Controller Alternative) |
| --- | --- | --- |
| **In-cluster controller** | Flux `source-controller` + `kustomize-controller` | None (cluster stays minimal) |
| **CI credentials** | Short-lived OpenBao JWT for Cosign signing; **zero `kubectl` / cluster API access** | Short-lived OIDC JWT to K3s `kube-apiserver`; zero static kubeconfigs |
| **Trust root** | Pinned `Secret/flux-system:keystone-oci-cosign-pub` (offline verification) | K3s `AuthenticationConfiguration` + namespace `RoleBinding` |
| **Drift correction** | Continuous reconciliation | Re-apply on merge or scheduled `workflow_dispatch` |
| **Best fit** | Fleets, appliances, and any K3s cluster running Flux (`ks/services`, `data-lake`) | Single/minimal K3s clusters wanting immediate `kubectl rollout status` in CI |

## Trigger & Flow

1. **Pull Request (Plan / Dry-Run only):** On a PR, the workflow renders manifests (`kubectl kustomize`) and validates them offline. Because the OIDC `sub` claim is `repo:<owner>/<repo>:pull_request` (not `ref:refs/heads/main`), the cluster RBAC **rejects** any write attempt from an unmerged PR.
2. **Human Merge to Protected `main`:** A maintainer reviews and merges the PR to protected `main` (or triggers `workflow_dispatch` on `main`).
3. **Forgejo Mints Short-Lived OIDC Token:** The job sets `enable-openid-connect: true` and requests an OIDC JWT from `$ACTIONS_ID_TOKEN_REQUEST_URL` scoped to audience `k3s-deploy.example.com`.
4. **K3s `kube-apiserver` Verifies JWT Directly:** K3s validates the JWT signature against Forgejo's Actions OIDC issuer (`https://forgejo.example.com/api/actions/.well-known/openid-configuration`) and maps the `sub` claim to Kubernetes user `forgejo-oidc:repo:example-org/example-app:ref:refs/heads/main` (note: repositories enabling Actions on Forgejo 16+ may emit numeric IDs in `sub`; verify the exact claim in a dry-run first).
5. **Namespace-Scoped Apply & Rollout Check:** The workflow runs `kubectl apply --server-side` strictly inside its assigned namespace (`app-prod`), waits for `kubectl rollout status`, and records an `ATIF-v1.8` deployment trace.

```text
PR merged to protected main
  -> Forgejo Actions (id-token: write)
  -> Short-lived OIDC JWT (sub=repo:example-org/example-app:ref:refs/heads/main)
  -> K3s kube-apiserver (verifies Forgejo JWKS)
  -> Namespace-scoped RoleBinding (app-prod only, zero cluster-admin)
  -> kubectl apply --server-side && kubectl rollout status
```

## Smart Security Model (Defense in Depth)

1. **No static credentials:** Never store `KUBECONFIG` or long-lived `ServiceAccount` tokens in Forgejo Secrets. OIDC tokens expire automatically after minutes.
2. **Exact-branch subject pinning:** Bind RBAC to `forgejo-oidc:repo:<owner>/<repo>:ref:refs/heads/main` (never a wildcard org or `pull_request` subject). Pair with Forgejo branch protection on `main` so no agent or contributor can push unreviewed manifests.
3. **Audience isolation:** Require a cluster-specific `aud` (e.g. `k3s-deploy.example.com`) in K3s `AuthenticationConfiguration` so a token minted for one cluster or S3 service cannot be replayed against another.
4. **Namespace-scoped least privilege (no `cluster-admin`):** Grant only the verbs and resources the app needs (`deployments`, `services`, `configmaps`, `ingresses`) inside its single namespace. Explicitly omit `secrets` (manage secrets out-of-band via OpenBao/ESO or SOPS), `pods/exec`, `roles`, and `rolebindings`.
5. **Pod Security Admission (`restricted`):** Enforce `pod-security.kubernetes.io/enforce: restricted` on the target namespace so even a compromised deployment manifest cannot schedule privileged pods or host mounts.
6. **Private API network boundary:** Keep K3s port `6443` on a private LAN or tailnet reachable only by your Forgejo Actions runner—never expose `kube-apiserver` publicly.

## Reference Artifacts

- **Canonical Signed Flux OCI publisher:** [`docs/runbooks/k8s/base/files/flux-oci-publish.yaml`](../runbooks/k8s/base/files/flux-oci-publish.yaml) (symlinked at [`actions/workflows/flux-oci-publish.yaml`](../../actions/workflows/flux-oci-publish.yaml))
- **Flux OCI hardening & Keystone fleet defaults:** [`docs/runbooks/k8s/flux-oci-hardening.md`](../runbooks/k8s/flux-oci-hardening.md)
- **K3s OIDC & RBAC manifests (Push alternative):** [`docs/runbooks/k8s/examples/k3s-oidc-push/`](../runbooks/k8s/examples/k3s-oidc-push/)
  - `auth-config.example.yaml` — Kubernetes `AuthenticationConfiguration` (`v1beta1`) for K3s `--authentication-config`
  - `namespace.yaml` — PSA `restricted` namespace (`app-prod`)
  - `rbac.yaml` — Least-privilege namespace `Role` + `RoleBinding` pinned to `forgejo-oidc:repo:example-org/example-app:ref:refs/heads/main`
- **Canonical LCD workflow:** [`docs/runbooks/k8s/base/files/k3s-oidc-deploy.yaml`](../runbooks/k8s/base/files/k3s-oidc-deploy.yaml) (symlinked at [`actions/workflows/k3s-oidc-deploy.yaml`](../../actions/workflows/k3s-oidc-deploy.yaml), offline smoke via `pnpm act:k3s-oidc-deploy`).

## Operational Value

- **Simple day-2 operations:** Any team with a single K3s box gets auditable, secretless, branch-gated deployments in ~60 lines of YAML—with an easy upgrade path to `ks.systems/services` if they later adopt fleet-wide GitOps.
