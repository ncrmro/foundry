# PR Preview & Automated Screenshot Evidence (`USC-0024`)

This self-contained example shows how a repository (such as a wiki, docs site, or static web app) deploys an ephemeral PR preview during its **validate** stage, captures automated Playwright screenshots against the live preview URL, and upserts a single sticky PR comment (`<!-- foundry-preview -->`) with the preview link and embedded screenshots.

## How It Works

1. **`validate` job (`pull_request: [opened, synchronize, reopened]`):**
   * Builds the static site into `dist/` with `BASE_URL=/<owner>/<repo>/pr/<pr_number>/`.
   * Uploads `dist/` to `foundry/pages/<owner>/<repo>/pr/<pr_number>/` via `scripts/s3-assets.mjs` (or Foundry's reusable `pages-publish.yaml`).
   * Runs a lightweight Playwright capture against the live preview URL, saving PNGs to `dist-screenshots/` and uploading them to `foundry/pages/<owner>/<repo>/pr/<pr_number>/screenshots/`.
   * Upserts the sticky PR comment (`<!-- foundry-preview -->`) with the preview URL and embedded screenshot links.
2. **`cleanup` job (`pull_request: [closed]`):**
   * Deletes `foundry/pages/<owner>/<repo>/pr/<pr_number>/` immediately and updates the sticky PR comment.

## Local Verification (Docker Compose + Playwright)

Run the end-to-end test against the local Docker Compose stack (`forgejo` + `rustfs`):

```bash
pnpm --filter @foundry/e2e exec playwright test --project=chromium tests/pr-preview.spec.ts
```

Run the offline `act` smoke test for the canonical `pages-publish.yaml` workflow:

```bash
pnpm act:pages-publish
```
