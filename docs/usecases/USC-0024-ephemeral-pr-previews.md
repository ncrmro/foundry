# USC-0024: Ephemeral PR Previews & Automated Visual Evidence

Deploy an ephemeral static preview environment during a pull request's **validate stage**, capture automated visual evidence (Playwright screenshots) against the live preview URL, upsert a single bot-authored sticky PR comment (`<!-- foundry-preview -->`) with the preview link and embedded screenshots, and clean up the preview automatically when the PR closes.

## Trigger & Flow

1. **PR Opened / Updated (`pull_request: [opened, synchronize, reopened]`):**
   * The repository's validate stage builds its static bundle (e.g., `dist/` configured for subpath `/<owner>/<repo>/pr/<num>/`) under a per-PR `concurrency` group so older pushes cannot overwrite newer ones.
   * The workflow uploads raw, uncompressed files to `foundry/pages/<owner>/<repo>/pr/<num>/` in RustFS via [`scripts/s3-assets.mjs`](../../scripts/s3-assets.mjs).
   * **Visual Evidence Capture (Repo-Local):** A Playwright script loads the live preview URL, asserts zero console/page errors, captures screenshots of key routes, and uploads them to `foundry/pages/<owner>/<repo>/pr/<num>/screenshots/`.
   * **PR Feedback:** [`scripts/pr-preview-feedback.mjs`](../../scripts/pr-preview-feedback.mjs) posts the `foundry/pages` Commit Status on `pull_request.head.sha` and upserts a single sticky PR comment (`<!-- foundry-preview -->`) authored by the bot account. Subsequent pushes update the same comment in place.
2. **PR Closed (`pull_request: [closed]`):**
   * The cleanup job runs `node scripts/s3-assets.mjs delete --owner <o> --repo <r> --kind pr --ref <num>` to remove preview objects immediately and updates the sticky comment to *"Preview Environment Cleaned Up"*.
   * Downstream RustFS deployments should also configure an ILM expiry rule (e.g., 14 days on `pr/` or tagged preview objects) as a safety net for missed close events.

```text
PR opened / synchronized (serialized per PR via concurrency)
  -> Validate stage builds static site (dist/)
  -> Upload raw files -> foundry/pages/<owner>/<repo>/pr/<num>/
  -> Playwright visits live preview URL -> captures screenshots -> uploads to .../screenshots/
  -> pr-preview-feedback.mjs -> Commit Status (foundry/pages) + sticky PR comment (<!-- foundry-preview -->)

PR closed
  -> s3-assets.mjs delete (ephemeral prefixes only) + pr-preview-feedback.mjs (action=delete)
```

## Storage & Security Boundaries

* **Single-Bucket Isolation:** Preview files live strictly under `foundry/pages/<owner>/<repo>/pr/<num>/`. The bucket policy denies anonymous `s3:ListBucket` and keeps `forgejo/`, `studio/`, `cache/`, and `lake/` private (`HTTP 403`), verified in [`e2e/tests/pages.spec.ts`](../../e2e/tests/pages.spec.ts) and [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Delete Guardrails:** `deletePrefix()` rejects `.` / `..` path traversal, requires a positive numeric PR number for `kind=pr`, and refuses deleting permanent `site` or broad owner/repo prefixes.
* **Directory-Index URLs:** Direct RustFS `GetObject` URLs require an explicit file path (e.g., `.../pr/<num>/index.html`). Downstream Envoy Gateway overlays can rewrite trailing-slash directory URLs (`.../pr/<num>/`) to `index.html` and enforce OIDC/SSO or Tailscale-only visibility.
* **No Secrets & Fork PR Safety:** Never write `.env` files or secrets into `pages/*`. Do not expose write S3 credentials to untrusted fork PR builds; run untrusted PR code in isolated runners (`forgejo-kata`) and gate preview publishing on trusted branches or maintainer approval.
* **Dynamic / SSR Apps:** Workloads requiring a running server rather than static files are out of scope for `foundry/pages/*`; deploy them downstream using a dedicated `previews` Kubernetes namespace with PSA `restricted`, `ResourceQuota`, `LimitRange`, `NetworkPolicy`, and a TTL reaper `CronJob` (extending [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md)).

## Reference Artifacts & Action Template Guidance

* **Canonical workflow:** [`docs/runbooks/k8s/base/files/pages-publish.yaml`](../runbooks/k8s/base/files/pages-publish.yaml) (symlinked at [`actions/workflows/pages-publish.yaml`](../../actions/workflows/pages-publish.yaml), offline smoke via `pnpm act:pages-publish`).
* **Shared feedback helper:** [`scripts/pr-preview-feedback.mjs`](../../scripts/pr-preview-feedback.mjs).
* **Self-contained PR preview + screenshot example:** [`examples/usecases/pr-preview-screenshots/`](../../examples/usecases/pr-preview-screenshots/README.md).
* **Live Docker Compose + Playwright E2E test:** [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Why screenshot capture stays repo-local:** Publishing/deleting `foundry/pages/*`, posting Commit Status, and reconciling the sticky PR comment are universal across repos and belong in Foundry's helpers. *What* to screenshot (routes, viewports, auth/seed state, visual assertions) is repo-specific—keeping capture as a small repo-local Playwright script (`capture.mjs`) avoids overfitting a brittle screenshot wrapper or maintaining extra browser images.

## Operational Value

* **Zero-pod static previews:** Docs, wikis, design systems, and static web apps get ephemeral PR preview URLs with zero Kubernetes pod overhead.
* **Self-documenting PRs:** Reviewers inspect both the live preview and automated Playwright screenshots directly inside the Forgejo PR thread, backed by uncompressed RustFS evidence.
