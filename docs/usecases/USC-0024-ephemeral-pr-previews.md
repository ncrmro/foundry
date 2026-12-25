# USC-0024: Ephemeral PR Previews & Automated Visual Evidence

Deploy an ephemeral preview environment during a pull request's **validate stage**, automatically capture visual evidence (such as Playwright screenshots) against the live preview URL, post a single sticky PR comment (`<!-- foundry-preview -->`) with the preview link and embedded screenshots, and clean up the preview automatically when the PR closes.

## Trigger & Flow

1. **PR Opened / Updated (`pull_request: [opened, synchronize, reopened]`):**
   * The repository's validate stage builds its static bundle (e.g., `dist/`, `docs/`, or Astro/Vite output with `BASE_URL=/<owner>/<repo>/pr/<num>/`).
   * The workflow invokes Foundry's reusable [`pages-publish.yaml`](../runbooks/k8s/base/files/pages-publish.yaml) (`kind: pr`, `ref: <pr_number>`) to upload uncompressed files to `foundry/pages/<owner>/<repo>/pr/<num>/` in RustFS.
   * **Visual Evidence Capture (Optional):** A Playwright step loads the live preview URL, asserts zero console/page errors, captures screenshots of key routes/states, and uploads them to `foundry/pages/<owner>/<repo>/pr/<num>/screenshots/`.
   * **PR Feedback:** Foundry sets the `foundry/pages` Commit Status and upserts a single sticky PR comment (`<!-- foundry-preview -->`) containing the preview URL, commit SHA, retention policy, and embedded screenshot Markdown links. Subsequent pushes update the same comment in place.
2. **PR Closed (`pull_request: [closed]`):**
   * The workflow invokes `pages-publish.yaml` with `action: delete`, calling `node scripts/s3-assets.mjs delete --owner <o> --repo <r> --kind pr --ref <num>` to remove preview objects immediately and update the sticky comment to *"Preview Environment Cleaned Up"*.
   * Even if a close event is missed, RustFS's 14-day ILM lifecycle rule on `pages/*/*/pr/*` prevents storage drift.

```text
PR opened / synchronized
  -> Validate stage builds static site (dist/)
  -> pages-publish.yaml uploads raw files -> foundry/pages/<owner>/<repo>/pr/<num>/
  -> Playwright visits live preview URL -> captures screenshots -> uploads to .../screenshots/
  -> Commit Status (foundry/pages) + sticky PR comment (<!-- foundry-preview -->)

PR closed
  -> pages-publish.yaml (action=delete) -> deletes prefix & updates sticky comment
```

## Storage & Security Boundaries

* **Single-Bucket Isolation:** Preview files live strictly under `foundry/pages/<owner>/<repo>/pr/<num>/`. The bucket policy denies anonymous `s3:ListBucket` and keeps `forgejo/`, `studio/`, `cache/`, and `lake/` private (`HTTP 403`), verified in [`e2e/tests/pages.spec.ts`](../../e2e/tests/pages.spec.ts) and [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Public vs. Private Visibility:** RustFS `pages/*` is anonymous-readable internally; downstream Envoy Gateway `SecurityPolicy` (OIDC/SSO) or Tailscale/Headscale listeners control whether previews are private/tailnet-only or public.
* **No Secrets in Previews:** Never write `.env` files, tokens, or private configuration into `pages/*`.
* **Runner Isolation:** Untrusted/forked PR builds run on `ubuntu-latest` (`forgejo-kata` microVM) without static root S3 keys; prefer Forgejo Actions OIDC (`oidc-pages`) scoped to `pages/<owner>/<repo>/pr/<num>/*`.
* **Dynamic / SSR Apps:** For workloads that require a running server rather than static files, pair this flow with a dedicated `previews` Kubernetes namespace enforcing `pod-security.kubernetes.io/enforce: restricted`, `ResourceQuota`, `LimitRange`, `NetworkPolicy`, and a TTL reaper `CronJob` (extending [`USC-0016`](USC-0016-k3s-oidc-push-deploy.md)).

## Reference Artifacts & Action Template Guidance

* **Canonical reusable workflow:** [`docs/runbooks/k8s/base/files/pages-publish.yaml`](../runbooks/k8s/base/files/pages-publish.yaml) (symlinked at [`actions/workflows/pages-publish.yaml`](../../actions/workflows/pages-publish.yaml), offline smoke via `pnpm act:pages-publish`).
* **Self-contained PR preview + screenshot example:** [`examples/usecases/pr-preview-screenshots/`](../../examples/usecases/pr-preview-screenshots/README.md).
* **Live Docker Compose + Playwright E2E test:** [`e2e/tests/pr-preview.spec.ts`](../../e2e/tests/pr-preview.spec.ts).
* **Why screenshots stay a documented example instead of a monolithic action:** Publishing and cleaning up `foundry/pages/*` + upserting the sticky PR comment is universal across every repo, so it belongs in `pages-publish.yaml`. By contrast, *what* to screenshot (routes, viewports, auth/seed state, animations) is highly repo-specific—keeping capture as a small repo-local Playwright step that passes `screenshot_urls` into `pages-publish.yaml` avoids overfitting a brittle screenshot wrapper.

## Operational Value

* **Zero-pod, instant static previews:** Docs, wikis, design systems, and static web apps get free PR preview URLs in under a second with zero Kubernetes pod overhead.
* **Self-documenting PRs:** Reviewers inspect both the live preview and automated before/after screenshots directly inside the Forgejo PR thread, backed by durable, uncompressed RustFS evidence.
