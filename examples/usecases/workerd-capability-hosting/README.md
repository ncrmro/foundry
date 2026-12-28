# `workerd` Object-Capability Hosting & Topology Patterns (`USC-0007` · `USC-0024`)

> **Progressive-disclosure reference example** ([`USC-0007` §D](../../../docs/usecases/USC-0007-downstream-os-services-contract.md#d-web-edge--scale-to-zero-hosting-boundaries-workerd-sablier-kueue) · [`USC-0024`](../../../docs/usecases/USC-0024-ephemeral-pr-previews.md)): `workerd` and Envoy Gateway are optional downstream Kubernetes runtimes, not maintained Docker Compose services (`AGENTS.md` §1). Reusable cluster Kustomize bases live in [`ks.systems/services`](https://github.com/keystone-systems/services) (`services/workerd/`).

This self-contained example demonstrates Cloudflare's **object-capability isolation** inside [`workerd`](https://github.com/cloudflare/workerd) and maps how to choose between **consolidated** vs. **per-org** vs. **Kata-isolated** Kubernetes deployments.

## Capability Architecture Inside `workerd.capnp`

Rather than mounting raw S3 credentials and unrestricted network access into every application worker, [`workerd.capnp`](./workerd.capnp) splits responsibilities into three layers connected via zero-copy in-process **Service Bindings**:

```text
Envoy Gateway (TLS + OIDC SecurityPolicy + zstd/br/gzip)
  -> router (platform-router.mjs, globalOutbound = "no-egress")
       ├─ wiki.example.com             -> wiki-app (app-worker.mjs, globalOutbound = "no-egress")
       │                                    └─ env.ASSETS -> s3-jail-wiki (s3-jail.mjs, PREFIX="prod/wiki", private S3 only)
       └─ pr-<N>.preview.example.com   -> preview-app (preview-worker.mjs, globalOutbound = "no-egress")
                                            └─ env.PREVIEW_ASSETS -> s3-jail-preview (s3-jail.mjs, PREFIX="preview", private S3 only)
```

- **Zero raw secrets in app/preview isolates:** `wiki-app` and `preview-app` never receive `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY` in `env`.
- **Zero ambient egress in app/preview isolates:** Both bind `globalOutbound = "no-egress"` (`allow = [], deny = ["public", "private"]`).
- **Prefix-jailed S3 SigV4 service (`s3-jail.mjs`):** Only `s3-jail-wiki` and `s3-jail-preview` hold S3 credentials and private network egress (`allow = ["private"], deny = ["public"]`). They reject path traversal (`..`, `%2e`, `%2f`, `%5c`, `%00`), enforce `GET`/`HEAD` only, pin every request under their configured `PREFIX`, and fail closed (`503`) if credentials are missing.

## Consolidated vs. Isolated Kubernetes Topologies

See [`topology-matrix.json`](./topology-matrix.json) for the machine-readable decision matrix:

- **Consolidate within a trust domain:** Pack all first-party static/Astro SSR sites for one organization into a single `replicas: 2` `workerd-prod` pool (or one cluster-wide `workerd-edge` pool when serving trusted platform proxy code only).
- **Separate prod from preview:** Run a dedicated `workerd-preview` pool with mandatory Envoy Gateway OIDC auth so high-churn PR previews cannot OOM or disrupt production sites.
- **Isolate across organizations or untrusted code:** Put separate organizations in separate PSA `restricted` namespaces (`workerd-<org>`) for hard Kubernetes `NetworkPolicy` and `Secret` boundaries, and place untrusted third-party user workers on `RuntimeClass: kata` ([`docs/runbooks/k8s/overlays/dev-kata/`](../../../docs/runbooks/k8s/overlays/dev-kata/)).

## Contents

| File | Purpose |
| --- | --- |
| [`workerd.capnp`](./workerd.capnp) | Cap'n Proto runtime config wiring `router`, zero-egress app/preview isolates, and prefix-jailed S3 workers |
| [`platform-router.mjs`](./platform-router.mjs) | Host dispatcher (`wiki.example.com`, `pr-<N>.preview.example.com`, `/_workerd/healthz`) |
| [`s3-jail.mjs`](./s3-jail.mjs) | Trusted capability worker: SigV4 signing, prefix jailing, traversal guard, fail-closed `503` |
| [`app-worker.mjs`](./app-worker.mjs) | First-party SSR/site worker consuming only `env.ASSETS` |
| [`preview-worker.mjs`](./preview-worker.mjs) | Ephemeral PR preview worker adding `noindex` / `no-store` and consuming only `env.PREVIEW_ASSETS` |
| [`topology-matrix.json`](./topology-matrix.json) | Structured topology selection matrix (`workerd` vs. Sablier vs. Kueue) |
| [`capability-boundary.test.mjs`](./capability-boundary.test.mjs) | Zero-dependency Node.js tests verifying capability isolation, SigV4 signing, and fail-closed guards |

## Local Verification

Run the deterministic unit tests (zero external dependencies, Node.js >= 22):

```bash
node --test examples/usecases/workerd-capability-hosting/capability-boundary.test.mjs
```

If you have [`workerd`](https://github.com/cloudflare/workerd) installed locally, you can serve the config directly against Foundry's Docker Compose RustFS (`http://127.0.0.1:9000`):

```bash
S3_STATIC_BASE_URL="http://127.0.0.1:9000/foundry/pages/example-org" \
S3_REGION="us-east-1" \
S3_ACCESS_KEY_ID="rustfsadmin" \
S3_SECRET_ACCESS_KEY="rustfsadmin" \
  workerd serve examples/usecases/workerd-capability-hosting/workerd.capnp
```
