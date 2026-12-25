# USC-0024: Automatic PR Previews & Visual Evidence

Open a pull request and Foundry posts a link to a live copy of your static site. Push another commit and the same comment updates in place. Close or merge the PR and Foundry removes the preview.

Previews run on your existing Forgejo runner and RustFS storage—no separate hosting service or per-preview server is required. Optionally, capture Playwright screenshots against the live preview so reviewers see visual changes directly in the Forgejo PR thread.

## Trigger & Flow

1. **PR Opened / Updated (`pull_request: [opened, synchronize, reopened]`):**
   * The repository builds its static bundle (`dist/`, configured for subpath `/<owner>/<repo>/pr/<num>/`) under a per-PR `concurrency` group so older pushes cannot overwrite newer ones.
   * [`actions/pages-publish`](../../actions/pages-publish/action.yml) uploads `dist/` to `foundry/pages/<owner>/<repo>/pr/<num>/` (via `auth_mode: s3` on local Docker Compose or `auth_mode: oidc-pages` against an OIDC Pages gateway) and outputs the live `url`.
   * **Optional Visual Evidence (Repo-Local):** A small Playwright script ([`capture.mjs`](../../examples/usecases/pr-preview-screenshots/capture.mjs)) loads the live preview `url`, asserts zero console/page errors, captures screenshots, and calls `actions/pages-publish` with `subpath: screenshots` and `screenshot_urls` to upload them and upsert the sticky PR comment (`<!-- foundry-preview -->`) + `foundry/pages` Commit Status.
2. **PR Closed (`pull_request: [closed]`):**
   * `actions/pages-publish` runs with `action: delete`, removing the preview prefix immediately and updating the sticky comment to *"Preview Environment Cleaned Up"*.

```text
PR opened / synchronized (serialized per PR via concurrency)
  -> Build static site (dist/)
  -> actions/pages-publish -> foundry/pages/<owner>/<repo>/pr/<num>/ (outputs url)
  -> [Optional] Playwright capture.mjs -> dist-screenshots/ -> actions/pages-publish (subpath: screenshots)
  -> Commit Status (foundry/pages: "Preview ready") + sticky PR comment (<!-- foundry-preview -->)

PR closed
  -> actions/pages-publish (action: delete) -> removes preview & updates sticky comment
```

## Storage & Security Boundaries

* **Single-Bucket Isolation:** Preview files live strictly under `foundry/pages/<owner>/<repo>/pr/<num>/`. The bucket policy denies anonymous `s3:ListBucket` and keeps `forgejo/`, `studio/`, `cache/`, and `lake/` private (`HTTP 403`), verified in [`e2e/tests/pages.spec.ts`](../../e2e/tests/pages.spec.ts) and [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Delete Guardrails:** `deletePrefix()` rejects `.` / `..` path traversal, requires a non-empty `ref`, and refuses deleting permanent `site` or broad owner/repo prefixes.
* **Public by Default & Fork PR Safety:** Objects under `foundry/pages/*` are readable without S3 credentials—never write `.env` files or secrets into previews. Do not expose write S3 credentials to untrusted fork PRs; gate preview publishing on same-repo branches (`github.event.pull_request.head.repo.full_name == github.repository`).
* **Operator Notes (Downstream):** Raw RustFS serves explicit file paths (`.../pr/<num>/index.html`, which `actions/pages-publish` appends automatically when `pages_base_url` is unset). Downstream gateways can rewrite trailing `/` to `index.html`, enforce OIDC/SSO or tailnet-only visibility, and add a 14-day ILM rule as a cleanup safety net. Dynamic/SSR apps that require a running server are out of scope for static pages—deploy them downstream via [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md).

## Reference Artifacts

* **Reusable composite action:** [`actions/pages-publish/action.yml`](../../actions/pages-publish/action.yml) (`auth_mode: s3 | oidc-pages`).
* **Canonical workflow wrapper:** [`docs/runbooks/k8s/base/files/pages-publish.yaml`](../runbooks/k8s/base/files/pages-publish.yaml) (symlinked at [`actions/workflows/pages-publish.yaml`](../../actions/workflows/pages-publish.yaml), offline smoke via `pnpm act:pages-publish`).
* **Self-contained PR preview + screenshot example:** [`examples/usecases/pr-preview-screenshots/`](../../examples/usecases/pr-preview-screenshots/README.md).
* **Live Docker Compose + Playwright E2E test:** [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).

## Operational Value

* **Zero-pod static previews:** Docs, wikis, design systems, and static web apps get free PR preview URLs with zero extra hosting services or Kubernetes pods.
* **Self-documenting PRs:** Reviewers inspect both the live preview and automated Playwright screenshots directly inside the Forgejo PR thread.
