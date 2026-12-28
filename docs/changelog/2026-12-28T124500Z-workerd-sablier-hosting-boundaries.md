# 2026-12-28 — Consolidate `workerd` & Sablier Hosting Boundaries into `USC-0007` and `USC-0024`

## Context

Foundry already documents downstream OS & services integration boundaries in `USC-0007` and ephemeral PR previews in `USC-0024` (with website audit bundles in `USC-0028`, OIDC push deploys in `USC-0016`, and Kueue preemption in `USC-0021`), while `docs/kubernetes.services.md` covers cluster-layer composition with Arbiter and `ks.systems/services`. What was missing was concrete guidance and copy-and-adapt examples for:

1. Cloudflare's object-capability `workerd` architecture (`workerd.capnp` trusted platform/jail worker + zero-secret, `no-egress` app/preview isolates via Service Bindings) vs. Kubernetes Pod/Namespace/Kata boundaries—including when to consolidate into a shared HA `workerd` pool vs. isolate per organization.
2. When to use `workerd` V8 isolates (static/edge proxy, Astro SSR, high-churn Worker PR previews) vs. **Sablier** (HTTP `0 ↔ 1` scale-to-zero without KEDA for full-container dynamic previews and idle UIs) vs. **Kueue** (resource-governed resident agents and batch/GPU jobs).

## Decisions & Trade-offs

- **Consolidated into existing `USC-0007` and `USC-0024` instead of minting a new `USC-NNNN` ID:**
  - `USC-0007` §D now owns the downstream web, edge, and scale-to-zero hosting boundary contract (`workerd` consolidated vs. per-org vs. Kata, Sablier, Kueue).
  - `USC-0024` now owns all three PR preview tiers under one canonical use case (Tier 1 static RustFS `pages/*`, Tier 2 `workerd-preview` V8 isolates, Tier 3 Sablier non-KEDA scale-to-zero full-container previews), aligning with `PRD-0075` IR-1.
  - `docs/kubernetes.services.md` mirrors the runtime boundary summary and links `ks.systems/services` `services/workerd/`.
- **Added two self-contained progressive-disclosure examples under `examples/usecases/`:**
  - `workerd-capability-hosting/` (`workerd.capnp`, `platform-router.mjs`, `s3-jail.mjs`, `app-worker.mjs`, `preview-worker.mjs`, `topology-matrix.json`, and zero-dependency `capability-boundary.test.mjs`).
  - `sablier-scale-to-zero-preview/` (`README.md`, host-agnostic `sablier-route-contract.yaml`, and LCD OIDC PR preview `workflow.yaml`).
- **Zero overlap with in-flight storage/release-pointer work (`docs/storage.md`, `ncrmro/foundry#28`)** and **no changes to core Docker Compose or `docs/runbooks/k8s/base/`** per `AGENTS.md` §1.
