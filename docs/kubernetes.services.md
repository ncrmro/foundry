# Kubernetes Reference Architecture & `ks.systems/services`

Foundry's primary supported runtime is single-host Docker Compose ([`compose/`](../compose/)). When you outgrow a single host—needing multi-node scheduling, workload priority/preemption, strict network egress boundaries, VM-isolated runners, or fleet-wide GitOps—Foundry ships portable Kubernetes reference manifests and pairs with the upstream **`ks.systems/services`** cluster layer.

- **Upstream GitHub repository:** <https://github.com/keystone-systems/services>
- **Project documentation:** <https://ks.systems/services>

## Reference Runbooks in This Repository

| Path | Contents |
| --- | --- |
| [`docs/runbooks/k8s/base/`](runbooks/k8s/base/) | Host-agnostic Kustomize base: Forgejo `StatefulSet`, `Service`, `ServiceAccount`, repo reconciliation `Job`/`CronJob`, and canonical workflow/config `files/` |
| [`docs/runbooks/k8s/overlays/dev/`](runbooks/k8s/overlays/dev/) | Development Kustomize overlay for local or single-node clusters |
| [`docs/runbooks/k8s/overlays/dev-kata/`](runbooks/k8s/overlays/dev-kata/) | Reference overlay illustrating Kata Containers (`runtimeClassName`) isolation for untrusted CI/agent workloads |
| [`docs/runbooks/k8s/examples/chatops-bridge/`](runbooks/k8s/examples/chatops-bridge/) | Reference Slack/Chatto ChatOps bridge for [`USC-0014`](usecases/USC-0014-chatops-slack-chatto-bots.md) |
| [`docs/runbooks/k8s/examples/k3s-oidc-push/`](runbooks/k8s/examples/k3s-oidc-push/) | Generic K3s OIDC push-to-cluster RBAC & auth config (non-GitOps) for [`USC-0016`](usecases/USC-0016-k3s-oidc-push-deploy.md) |
| [`docs/runbooks/grafana/`](runbooks/grafana/) | Reference Grafana observability dashboard for Foundry CI, runners, and storage |

Validate the Kustomize output locally without a cluster:

```bash
kubectl kustomize docs/runbooks/k8s/overlays/dev
```

> These manifests are reference runbooks, not a turnkey cluster installer. Adapt storage classes, ingress, TLS, and secrets management to your cluster.

## How Foundry Fits Into `ks.systems/services`

[`ks.systems/services`](https://github.com/keystone-systems/services) is the host-agnostic Kubernetes GitOps service layer for Keystone fleets. It organizes Foundry workloads along a three-rung progression from local Compose to production clusters:

| Rung | Environment | Purpose |
| --- | --- | --- |
| **Rung 1 — Local Compose** | This repository (`compose/`) | Fast single-host iteration on Forgejo, RustFS, workflows, and E2E tests with zero Kubernetes overhead |
| **Rung 2 — Workstation Kube + Kueue** | `ks.systems/services` (`services/foundry-kueue/`) | Disposable workstation Kubernetes with Kueue priority/preemption and `NetworkPolicy` egress containment |
| **Rung 3 — Production Fleet Overlays** | Downstream cluster overlays | Fleet-managed K3s clusters with Envoy Gateway edge routing, Spegel P2P image caching, OpenBao + External Secrets Operator, and Kata VM isolation |

### Shared 3-Field Workload Contract

In `ks.systems/services`, every Foundry Kubernetes workload declares three labels so scheduling, preemption, and egress containment stay consistent across clusters:

| Label | Values | Role |
| --- | --- | --- |
| `ks.class` | `interactive` \| `batch` | Maps to Kueue `WorkloadPriorityClass` (`interactive-high` preempts `batch-deferrable`) |
| `ks.boundary` | `local-only` \| `sanitized-external-ok` \| `upstream-ok` | `local-only` enforces zero public internet egress via `NetworkPolicy`; external tiers are gated at the AI Gateway |
| `ks.gpu` | `none` \| `workstation` \| `spark` | Maps 1:1 to Kueue `ResourceFlavor` (`cpu-default`, `gpu-workstation`, `gpu-spark`) |

For the full downstream OS and services integration contract, see [`USC-0007`](usecases/USC-0007-downstream-os-services-contract.md).
