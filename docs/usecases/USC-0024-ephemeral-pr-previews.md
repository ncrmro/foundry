# USC-0024: Automatic PR Previews & Visual Evidence

Open a pull request and Foundry posts a link to a live preview of your change. Push another commit and the same sticky comment updates in place. Close or merge the PR and Foundry removes the preview.

Foundry's default static previews run on your existing Forgejo runner and RustFS storage—no separate hosting service or per-preview server is required. For server-rendered or full-container apps on downstream Kubernetes clusters, `USC-0024` extends cleanly across three hosting tiers without forcing KEDA or pod-per-PR sprawl (see [`USC-0007` §D](USC-0007-downstream-os-services-contract.md#d-web-edge--scale-to-zero-hosting-boundaries-workerd-sablier-kueue) for the full runtime topology contract). Optionally, capture Playwright screenshots against the live preview (or run the full [`USC-0028`](USC-0028-website-evidence-audit.md) audit bundle) so reviewers see visual evidence directly in the Forgejo PR thread.

## Preview Hosting Tiers (Choose the Lightest Fit)

| Tier | Workload | Runtime & Scaling | Cold Start / Churn | Reference Example |
| --- | --- | --- | --- | --- |
| **Tier 1 — Static Pages (Core Compose & K8s)** | Docs, Astro SSG, Vite SPA, wikis | `actions/pages-publish` → RustFS `foundry/pages/<owner>/<repo>/pr/<num>/` | Instant (`0` extra pods) | [`examples/usecases/pr-preview-screenshots/`](../../examples/usecases/pr-preview-screenshots/README.md) |
| **Tier 2 — Worker / Astro SSR Previews (Downstream K8s)** | Astro SSR, Worker JS/Wasm apps | Consolidated **`workerd-preview`** V8 isolate pool behind Envoy Gateway + RustFS | `< 5 ms` isolate startup; zero per-PR K8s `Deployment` churn | [`examples/usecases/workerd-capability-hosting/`](../../examples/usecases/workerd-capability-hosting/README.md) |
| **Tier 3 — Full-Container Dynamic Previews (Downstream K8s)** | Python/FastAPI, Go/Rust, native Node, DB/sidecar apps | `replicas: 0` `Deployment` pushed via [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md) + **Sablier** behind Envoy Gateway (`0 ↔ 1`, no KEDA) | `2–10 s` on first HTTP hit; sleeps to `0` after `sessionDuration` | [`examples/usecases/sablier-scale-to-zero-preview/`](../../examples/usecases/sablier-scale-to-zero-preview/README.md) |

## Trigger & Flow

1. **PR Opened / Updated (`pull_request: [opened, synchronize, reopened]`):**
   * **Tier 1 (Static):** The repository builds its static bundle (`dist/`, configured for subpath `/<owner>/<repo>/pr/<num>/`) under a per-PR `concurrency` group so older pushes cannot overwrite newer ones. [`actions/pages-publish`](../../actions/pages-publish/action.yml) uploads `dist/` to `foundry/pages/<owner>/<repo>/pr/<num>/` (via `auth_mode: s3` on local Docker Compose or `auth_mode: oidc-pages` against an OIDC Pages gateway) and outputs the live `url`.
   * **Tier 2 (`workerd-preview`, optional downstream):** CI uploads the preview assets/bundle under the org's preview prefix in RustFS. A consolidated `workerd-preview` pool (separate from `workerd-prod` so preview churn or OOMs never impact production) dispatches `pr-<num>.preview.example.com` to a `no-egress`, zero-secret preview isolate backed by a prefix-jailed S3 Service Binding.
   * **Tier 3 (Sablier scale-to-zero container, optional downstream):** CI builds and pushes a digest-pinned preview image, applies a `replicas: 0` PSA `restricted` `Deployment` + `Service` + `HTTPRoute` via OIDC push ([`USC-0016`](USC-0016-k3s-oidc-push-deploy.md)), and routes traffic through Sablier so the first HTTP request wakes the pod `0 → 1` and idle periods scale it back to `0` without KEDA.
   * **Optional Visual Evidence (Repo-Local, All Tiers):** A small Playwright script ([`capture.mjs`](../../examples/usecases/pr-preview-screenshots/capture.mjs)) loads the live preview `url`, asserts zero console/page errors, captures screenshots, and calls `actions/pages-publish` with `subpath: screenshots` and `screenshot_urls` to upload them and upsert the sticky PR comment (`<!-- foundry-preview -->`) + `foundry/pages` Commit Status.
2. **PR Closed (`pull_request: [closed]`):**
   * **Tier 1 / 2:** `actions/pages-publish` runs with `action: delete`, removing the preview prefix immediately and updating the sticky comment to *"Preview Environment Cleaned Up"*.
   * **Tier 3:** CI deletes the ephemeral PR `Deployment`/`Service`/`HTTPRoute` (and screenshot prefix) and updates the sticky comment.

```text
PR opened / synchronized (serialized per PR via concurrency)
  -> Tier 1: Build dist/ -> actions/pages-publish -> foundry/pages/<owner>/<repo>/pr/<num>/
  -> Tier 2 (SSR/Worker): Upload preview bundle -> workerd-preview (jailed isolate, no-egress, OIDC)
  -> Tier 3 (Full container): Push image -> USC-0016 OIDC apply (replicas: 0) -> Envoy + Sablier wake
  -> [Optional] Playwright capture.mjs -> dist-screenshots/ -> actions/pages-publish (subpath: screenshots)
  -> Commit Status (foundry/pages: "Preview ready") + sticky PR comment (<!-- foundry-preview -->)

PR closed
  -> Remove preview prefix (and Tier 3 ephemeral K8s objects) -> update sticky comment
```

## Storage & Security Boundaries

* **Single-Bucket Isolation:** Preview files and Playwright screenshots live strictly under `foundry/pages/<owner>/<repo>/pr/<num>/`. The bucket policy denies anonymous `s3:ListBucket` and keeps `forgejo/`, `studio/`, `cache/`, and `lake/` private (`HTTP 403`), verified in [`e2e/tests/pages.spec.ts`](../../e2e/tests/pages.spec.ts) and [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Delete Guardrails:** `deletePrefix()` rejects `.` / `..` path traversal, requires a non-empty `ref`, and refuses deleting permanent `site` or broad owner/repo prefixes.
* **Public by Default & Fork PR Safety:** Objects under `foundry/pages/*` are readable without S3 credentials unless gated behind a downstream OIDC `SecurityPolicy`—never write `.env` files or secrets into previews. Do not expose write S3 or cluster-deploy credentials to untrusted fork PRs; gate preview publishing on same-repo branches (`github.event.pull_request.head.repo.full_name == github.repository`).
* **Preview Runtime Isolation (Tier 2 & Tier 3):**
  * Private `workerd-preview` and Sablier preview routes MUST enforce Envoy Gateway OIDC authentication (`SecurityPolicy`) and emit `X-Robots-Tag: noindex, nofollow` + `Cache-Control: no-store`.
  * In Tier 2 (`workerd-preview`), app/preview isolates MUST NOT receive raw S3 credentials and SHOULD bind `globalOutbound = "no-egress"`; only the trusted S3 jail worker holds private RustFS access.
  * In Tier 3 (Sablier), preview workloads MUST run in a PSA `restricted` namespace with per-PR `NetworkPolicy` isolation and a bounded idle `sessionDuration` (for example, `10m`) plus a PR-close cleanup job.
* **Operator Notes (Downstream):** Raw RustFS serves explicit file paths (`.../pr/<num>/index.html`, which `actions/pages-publish` appends automatically when `pages_base_url` is unset). Downstream Envoy Gateway overlays can rewrite trailing `/` to `index.html`, apply on-the-fly `zstd`/`br`/`gzip` compression ([`USC-0007` §B](USC-0007-downstream-os-services-contract.md#b-service--ingress-layer-contract-envoy-gateway--oidc--iframe-embedding)), and add a 14-day ILM rule as a cleanup safety net.

## Reference Artifacts

* **Reusable composite action:** [`actions/pages-publish/action.yml`](../../actions/pages-publish/action.yml) (`auth_mode: s3 | oidc-pages`).
* **Canonical workflow wrapper:** [`docs/runbooks/k8s/base/files/pages-publish.yaml`](../runbooks/k8s/base/files/pages-publish.yaml) (symlinked at [`actions/workflows/pages-publish.yaml`](../../actions/workflows/pages-publish.yaml), offline smoke via `pnpm act:pages-publish`).
* **Tier 1 static preview + screenshot example:** [`examples/usecases/pr-preview-screenshots/`](../../examples/usecases/pr-preview-screenshots/README.md).
* **Tier 2 `workerd` object-capability hosting & preview example:** [`examples/usecases/workerd-capability-hosting/`](../../examples/usecases/workerd-capability-hosting/README.md).
* **Tier 3 Sablier scale-to-zero full-container preview example (no KEDA):** [`examples/usecases/sablier-scale-to-zero-preview/`](../../examples/usecases/sablier-scale-to-zero-preview/README.md).
* **Live Docker Compose + Playwright E2E test:** [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).

## Operational Value

* **Zero-pod static & sub-5 ms Worker previews:** Docs, wikis, Astro SSG/SSR sites, and design systems get fast PR previews without per-PR Kubernetes `Deployment` sprawl.
* **Zero-KEDA scale-to-zero for full-stack previews:** Backend-heavy PR previews wake on demand through Sablier and sleep at `0` replicas when reviewers are away.
* **Self-documenting PRs:** Reviewers inspect both the live preview and automated Playwright screenshots directly inside the Forgejo PR thread across every hosting tier.
