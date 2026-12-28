# Sablier Scale-to-Zero Full-Container PR Previews (`USC-0024` · `USC-0007`)

> **Progressive-disclosure reference example** ([`USC-0024`](../../../docs/usecases/USC-0024-ephemeral-pr-previews.md) · [`USC-0007` §D](../../../docs/usecases/USC-0007-downstream-os-services-contract.md#d-web-edge--scale-to-zero-hosting-boundaries-workerd-sablier-kueue)): Sablier and Envoy Gateway are optional downstream Kubernetes integrations, not maintained Docker Compose services (`AGENTS.md` §1).

Use this pattern when a PR preview or internal web UI **cannot** run inside a [`workerd`](../workerd-capability-hosting/README.md) V8 isolate—for example, Python/FastAPI, Go/Rust backends, native Node.js addons, or database-coupled apps—and you want clean **`0 ↔ 1` HTTP scale-to-zero without KEDA** or Prometheus metrics-adapter lag.

## When to Pick Sablier vs. `workerd` vs. Kueue

| Need | Use | Why |
| --- | --- | --- |
| **Static site, Astro SSR, or Worker PR preview** | [`workerd-capability-hosting/`](../workerd-capability-hosting/README.md) | `< 5 ms` isolate startup in one warm pool; zero per-PR K8s `Deployment` churn. |
| **Full-container dynamic PR preview or idle HTTP UI** | **This pattern (Sablier + Envoy Gateway)** | Wakes `replicas: 0 → 1` on first HTTP hit, holds or displays a waiting page until Ready, and scales back to `0` after `sessionDuration`—no KEDA required. |
| **Interactive resident agent or GPU/batch queue** | **Kueue** ([`USC-0021`](../../../docs/usecases/USC-0021-presence-aware-kueue-chatto-triage.md)) | Needs real cluster resource quotas and priority preemption (`interactive-high` preempting `batch-deferrable` / `cron-low`). HTTP-triggered interactive deployments may optionally pair Sablier wake with Kueue `deployment` admission, while NATS/chat-driven agents stay on event scalers. |

## Trigger & Flow

1. **PR Opened / Updated:** [`workflow.yaml`](./workflow.yaml) builds and pushes a digest-pinned preview image, applies [`sablier-route-contract.yaml`](./sablier-route-contract.yaml) with **`replicas: 0`** into an isolated PSA `restricted` preview namespace via Forgejo OIDC push ([`USC-0016`](../../../docs/usecases/USC-0016-k3s-oidc-push-deploy.md)), sends a warm-up HTTP probe so Sablier wakes the pod `0 → 1`, captures Playwright screenshots ([`pr-preview-screenshots`](../pr-preview-screenshots/README.md)), and upserts the sticky PR comment (`<!-- foundry-preview -->`).
2. **Idle Period:** After `sessionDuration` (`10m` by default) with no HTTP requests, Sablier scales the preview `Deployment` back to `0`.
3. **PR Closed:** The cleanup job deletes the ephemeral `Deployment`, `Service`, and `HTTPRoute`, removes the screenshot prefix from RustFS, and updates the sticky PR comment to *"Preview Environment Cleaned Up"*.

## Security Boundaries

- **Mandatory OIDC edge auth:** Private preview `HTTPRoute`s must be protected by an Envoy Gateway `SecurityPolicy` (OIDC) and non-indexable headers (`X-Robots-Tag: noindex, nofollow`).
- **PSA `restricted` + `NetworkPolicy`:** Every preview pod runs non-root with `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, and `capabilities.drop: ["ALL"]`, with no production secrets or cluster-admin privileges.
- **Same-repo PR gate:** Never grant registry push or OIDC cluster deploy permissions to untrusted fork PRs (`github.event.pull_request.head.repo.full_name == github.repository`).

## Contents

| File | Purpose |
| --- | --- |
| [`sablier-route-contract.yaml`](./sablier-route-contract.yaml) | Host-agnostic K8s template (`replicas: 0` PSA `restricted` `Deployment`, `Service`, Envoy Gateway `HTTPRoute`, OIDC `SecurityPolicy`, and Sablier `sessionDuration` annotations) |
| [`workflow.yaml`](./workflow.yaml) | Portable PR preview workflow combining digest-pinned build, OIDC deploy (`USC-0016`), Sablier wake + Playwright screenshots (`USC-0024`), and PR-close cleanup |
