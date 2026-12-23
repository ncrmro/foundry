# USC-0016: Generic K3s Push-to-Cluster Deployment via Forgejo OIDC (Non-GitOps Model)

Deploy Kubernetes workloads to a generic **K3s** cluster directly from Forgejo Actions using **short-lived OIDC JWTs**—with **zero long-lived kubeconfig secrets** and **zero in-cluster GitOps controllers** (no Flux or ArgoCD required).

## When to Choose OIDC Push vs. Pull-Based GitOps

| Dimension | Pull GitOps (Flux / ArgoCD) | Forgejo OIDC Push (This Pattern) |
| --- | --- | --- |
| **In-cluster controller** | Required (watches Git & reconciles continuously) | None (cluster stays minimal) |
| **Credentials** | Deploy key / Git token stored inside the cluster | Short-lived OIDC JWT minted per job; zero static kubeconfigs |
| **Feedback loop** | Asynchronous controller poll / webhook | Immediate `kubectl apply` + `kubectl rollout status` in the Actions job |
| **Drift correction** | Continuous reconciliation | Re-apply on merge or scheduled `workflow_dispatch` |
| **Best fit** | Multi-cluster fleets with strict drift enforcement | Single/small K3s clusters wanting low ops overhead and tight CI feedback |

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

- **K3s OIDC & RBAC manifests:** [`docs/runbooks/k8s/examples/k3s-oidc-push/`](../runbooks/k8s/examples/k3s-oidc-push/)
  - `auth-config.example.yaml` — Kubernetes `AuthenticationConfiguration` (`v1beta1`) for K3s `--authentication-config`
  - `namespace.yaml` — PSA `restricted` namespace (`app-prod`)
  - `rbac.yaml` — Least-privilege namespace `Role` + `RoleBinding` pinned to `forgejo-oidc:repo:example-org/example-app:ref:refs/heads/main`
- **Canonical LCD workflow:** [`docs/runbooks/k8s/base/files/k3s-oidc-deploy.yaml`](../runbooks/k8s/base/files/k3s-oidc-deploy.yaml) (symlinked at [`actions/workflows/k3s-oidc-deploy.yaml`](../../actions/workflows/k3s-oidc-deploy.yaml), offline smoke via `pnpm act:k3s-oidc-deploy`).

## Operational Value

- **Simple day-2 operations:** Any team with a single K3s box gets auditable, secretless, branch-gated deployments in ~60 lines of YAML—with an easy upgrade path to `ks.systems/services` if they later adopt fleet-wide GitOps.
