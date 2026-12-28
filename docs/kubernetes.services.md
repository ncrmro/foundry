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

## How Foundry Fits Into **Arbiter** and `ks.systems/services`

Foundry keeps its core repository focused on Compose workflows and portable standards. For multi-node Kubernetes scheduling, presence-aware GPU preemption, Need-to-Know AI egress control, and CI provenance guardrails, Foundry recommends a two-layer split:

1. **Vendor-neutral scheduling & AI arbitration contracts — Arbiter (`ncrmro/arbiter`):** Declarative Kustomize overlays and JSON Schemas (packaged as Kustomize bases ready for Cosign-signed Flux OCI distribution — no custom Helm chart or daemon in `v0.1`; operators self-publish from a clone until an official public artifact is published) defining:
   - 4-tier Kueue `v1beta2` `WorkloadPriorityClass` (`interactive-high: 1000` > `ci-batch: 500` > `batch-deferrable: 100` > `cron-low: 10`) + Kubernetes `PriorityClass` tiers (`arbiter-interactive` > `arbiter-batch`),
   - Two-step workstation Presence Gate (`Node` taint **plus** `ResourceFlavor.spec.nodeTaints` via a dedicated SSA field manager so Kueue spills untolerated jobs immediately rather than stranding Pods in `Pending`),
   - Verified Envoy AI Gateway priority (`X-Arbiter-Traffic-Class`, `X-Vllm-Priority: -10 / 0 / 10 / 20`, monotone downgrade `max(verified, self_reported)`),
   - Need-to-Know `data_boundary` (`local-only` default `< sanitized-external-ok < upstream-ok`) with optional flat-rate `hosted-subscription` spillover and blocked-by-default `upstream-payg` (enforced today via identity/route-prefix RBAC + namespace `NetworkPolicy`; per-request `data_boundary` schema validation is `[target]`),
   - Single-GPU cooperative batch sharing (CPU query embeddings + 1-pod serialized GPU batch queue + VRAM/busy headroom `503 Retry-After` fallback) and native K8s CEL CI admission guardrails.
2. **Keystone cluster implementation — [`ks.systems/services`](https://github.com/keystone-systems/services) (`services/foundry-kueue/`, `services/workerd/`):** Implements those Arbiter contracts as host-agnostic, cluster-scoped Kustomize bases (`kueue-flavors.yaml`, `kueue-priority.yaml`, `kueue-queues.yaml`, and User 1 fleet `alerts/prometheus-rule.yaml`), plus reusable Envoy Gateway + RustFS `workerd` hosting bases (`services/workerd/`), designed for downstream Flux GitOps fleet overlays (fleets may import the base directly or mirror its contracts while migrating legacy queues).

It organizes Foundry workloads along a three-rung progression from local Compose to production clusters:

| Rung | Environment | Purpose |
| --- | --- | --- |
| **Rung 1 — Local Compose** | This repository (`compose/`) | Fast single-host iteration on Forgejo, RustFS, workflows, and E2E tests with zero Kubernetes overhead |
| **Rung 2 — Workstation Kube + Kueue** | `ks.systems/services` (`services/foundry-kueue/`, implementing Arbiter contracts) | Disposable workstation Kubernetes with 4-tier Kueue `v1beta2` priority/preemption, `arbiter-interactive`/`arbiter-batch` pod classes, and `NetworkPolicy` egress containment |
| **Rung 3 — Production Fleet Overlays** | Downstream cluster overlays | Fleet-managed K3s clusters adopting `ks.systems/services` contracts via Flux GitOps with Envoy AI Gateway, Spegel, OpenBao, Grafana/Mimir alerts, and Kata VM isolation |

### Shared 3-Field Workload Contract

In `ks.systems/services`, every Foundry Kubernetes workload declares three labels so scheduling, preemption, and egress containment stay consistent across clusters:

| Label | Values | Role |
| --- | --- | --- |
| `ks.class` | `interactive` \| `batch` | Maps to Kueue `WorkloadPriorityClass` (`interactive-high` preempts `batch-deferrable`) |
| `ks.boundary` | `local-only` \| `sanitized-external-ok` \| `upstream-ok` | `local-only` enforces zero public internet egress via `NetworkPolicy`; external tiers are gated at the AI Gateway |
| `ks.gpu` | `none` \| `workstation` \| `spark` | Maps 1:1 to Kueue `ResourceFlavor` (`cpu-default`, `gpu-workstation`, `gpu-spark`) |

## Web, Edge & Scale-to-Zero Runtime Boundaries (`workerd`, Sablier, Kueue)

Beyond CI runners and batch queues, downstream Kubernetes clusters commonly host Astro SSR sites, documentation wikis, ephemeral PR previews, and infrequently used internal UIs behind Envoy Gateway. Rather than running one Node.js Deployment per site or installing KEDA solely for HTTP wake-on-request, Foundry recommends matching each workload to one of three runtime boundaries (full decision matrix and security model in [`USC-0007` §D](usecases/USC-0007-downstream-os-services-contract.md#d-web-edge--scale-to-zero-hosting-boundaries-workerd-sablier-kueue) and [`USC-0024`](usecases/USC-0024-ephemeral-pr-previews.md)):

| Workload | Recommended Runtime | Consolidation vs. Isolation Boundary | Reference Example |
| --- | --- | --- | --- |
| **Static pages proxy & programmable edge** (auth glue, RustFS SigV4 signing, redirects) | **`workerd`** + Envoy Gateway + RustFS | **Consolidated cluster-wide pool (`replicas: 2+`)** for trusted platform code; sub-5 ms isolate startup, zero per-site pod churn | [`examples/usecases/workerd-capability-hosting/`](../examples/usecases/workerd-capability-hosting/README.md) |
| **First-party Astro SSR sites & Worker PR previews** | **`workerd`** (`workerd-prod` + optional `workerd-preview`) | **Consolidate all sites/previews inside an org's trust boundary** via Cap'n Proto Service Bindings (platform wrapper holds S3/OIDC credentials; app/preview isolates receive jailed bindings and zero raw secrets); **split pods per org namespace** when hard K8s `NetworkPolicy` + `Secret` tenant boundaries are required | [`examples/usecases/workerd-capability-hosting/`](../examples/usecases/workerd-capability-hosting/README.md) |
| **Untrusted third-party Worker code** | **`workerd`** on `RuntimeClass: kata` | Dedicated `workerd-untrusted` pool inside Kata microVMs (`dev-kata`), zero mounted Secrets, out-of-process egress proxy | [`docs/runbooks/k8s/overlays/dev-kata/`](runbooks/k8s/overlays/dev-kata/) |
| **Full-container dynamic PR previews & idle internal HTTP UIs** (Python, native Node, DB-backed) | **Sablier** + Envoy Gateway (`0 ↔ 1`, no KEDA) | Standard PSA `restricted` Deployment scaled `0 → 1` on HTTP hit and back to `0` after `sessionDuration` | [`examples/usecases/sablier-scale-to-zero-preview/`](../examples/usecases/sablier-scale-to-zero-preview/README.md) |
| **Interactive resident agents, CI runners, batch/GPU ETL** | **Kueue** (`interactive-high` > `ci-batch` > `batch-deferrable` > `cron-low`) | Pod resource requests + Kueue preemption (`ks.class` / `ks.boundary` / `ks.gpu`); HTTP-triggered interactive deployments may optionally pair Sablier wake with Kueue admission | [`USC-0021`](usecases/USC-0021-presence-aware-kueue-chatto-triage.md) |

For the full downstream OS and services integration contract, see [`USC-0007`](usecases/USC-0007-downstream-os-services-contract.md).
