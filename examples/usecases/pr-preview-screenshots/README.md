# PR Preview & Automated Screenshot Evidence (`USC-0024`)

This self-contained example shows how a repository deploys an ephemeral static PR preview during its **validate** stage, captures automated Playwright screenshots against the live preview URL with [`capture.mjs`](./capture.mjs), upserts a single bot-authored sticky PR comment (`<!-- foundry-preview -->`), and cleans up automatically on PR close.

## Required Secrets & Variables

| Name | Kind | Purpose |
| --- | --- | --- |
| `RUSTFS_ENDPOINT` | Secret | S3 endpoint reachable from the runner (e.g., `http://foundry-rustfs:9000`) |
| `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` | Secret | S3 credentials authorized for `foundry/pages/*` |
| `FOUNDRY_BOT_TOKEN` | Secret | Forgejo token with `write:repository` + `write:issue` scopes |
| `PAGES_BASE_URL` | Variable | Public or tailnet URL reachable by both the runner and reviewers (e.g., `https://pages.example.com`) |
| `FORGEJO_API_URL` | Variable | Forgejo API base URL (e.g., `https://forgejo.example.com/api/v1`) |

> **Fork PR safety:** Do not expose write S3 credentials to untrusted fork PRs. Gate preview publishing on same-repo branches or maintainer-approved workflows.
>
> **Direct RustFS vs. Gateway URLs:** Raw RustFS does not perform directory-index rewrites, so link to `.../pr/<num>/index.html` unless a downstream Envoy Gateway `HTTPRoute` rewrites trailing `/` to `index.html`.

## Framework Subpath Build Recipes

| Stack | Build Command / Config |
| --- | --- |
| **Astro (static)** | `pnpm astro build --base "$BASE_PATH"` (set `trailingSlash: "always"` if linking directory URLs) |
| **Vite / SPA** | `pnpm vite build --base "$BASE_PATH"` |
| **Markdown Wiki / Docs** | Render only allowlisted public Markdown pages into `dist/` (never include private notes or secrets) |
| **Astro SSR / Worker Apps** | Serve inside a consolidated `workerd-preview` V8 isolate pool (`< 5 ms` cold start, zero per-PR Deployments; see [`workerd-capability-hosting/`](../workerd-capability-hosting/README.md)), pass its live `PREVIEW_URL` to `capture.mjs`, and upload screenshots to `foundry/pages/*`. |
| **Full-Container Dynamic Apps** | Deploy a `replicas: 0` preview via [`USC-0016`](../../../docs/usecases/USC-0016-k3s-oidc-push-deploy.md) behind Envoy Gateway + **Sablier** (no KEDA; see [`sablier-scale-to-zero-preview/`](../sablier-scale-to-zero-preview/README.md)), wake and pass `PREVIEW_URL` to `capture.mjs`, and upload screenshots to `foundry/pages/*`. |

## Local Verification (Docker Compose + Playwright)

Run the end-to-end test against the local Docker Compose stack (`forgejo` + `rustfs`):

```bash
pnpm --filter @foundry/e2e exec playwright test --project=chromium tests/pr-preview.spec.ts
```

Run the offline `act` smoke test for `pages-publish.yaml`:

```bash
pnpm act:pages-publish
```
