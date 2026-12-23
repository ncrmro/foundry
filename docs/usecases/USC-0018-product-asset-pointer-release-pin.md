# USC-0018: Canonical Asset Pointers & Product Release Pin Sync

Keep product PRDs, release checklists, and design-partner bookmarks automatically aligned with the latest approved hardware renders (`workshop`), marketing previews (`marketing`), and calibration reports (`evals`)—without copying binary artifacts across repositories.

## Problem

Design partners and product owners want **one stable URL** that always displays the current approved render, landing page, and evaluation evidence. At the same time, release engineering needs an **immutable cryptographic pin** (`version_tag`, `commit_sha`, `asset_sha256`) recording the exact bytes approved before flipping a pilot to production or live checkout.

## Trigger & Flow

1. **Downstream publish (`workshop`, `marketing`, or `evals`):** When an artifact (`WSA-NNNN`, `MKT-NNNN`, or `EV-NNNN`) is published or tagged (`<ID>-vX.Y.Z`), the repo runs [`examples/usecases/product-asset-pin-sync/workflow.yaml`](../../examples/usecases/product-asset-pin-sync/workflow.yaml) via `workflow_dispatch` (or on tag push).
2. **Emit canonical `latest.json` pointer:** The workflow writes a schema-validated `foundry-asset-pointer-v1` manifest ([`config/asset-pointer.schema.json`](../../config/asset-pointer.schema.json)) at `pages/<owner>/<repo>/<ID>/latest.json`:
   ```json
   {
     "schema_version": "foundry-asset-pointer-v1",
     "artifact_id": "MKT-0045",
     "repo": "org/marketing",
     "version_tag": "MKT-0045-v1.0.0",
     "commit_sha": "af6a01b",
     "asset_url": "https://pages.example.com/org/marketing/MKT-0045/",
     "asset_sha256": "3751194daae4eb7d7f136d098a5aeb2ffb1887f71b44b83b7c552d09a9c52cc3",
     "eval_report_url": "https://pages.example.com/org/evals/EV-0044/",
     "updated_at": "2026-12-23T20:30:00Z"
   }
   ```
3. **Immutable pin-update PR in `product`:** A lightweight `foundry-bot` PR updates the pinned `version_tag` + `asset_sha256` table in `product/releases/<product>/release.md` (linking the stable `pages/.../<ID>/` bookmark for human review), gated by `CODEOWNERS` and `main` branch protection.

## Storage & Security Boundaries

- **Single RustFS bucket (`foundry`):** Pointer manifests live under `pages/<owner>/<repo>/<ID>/latest.json` (read-only public/tailnet preview boundary; never include secrets, tokens, or signed URLs).
- **Scoped OIDC writes:** Each repository's Actions token can write only to its own `pages/<owner>/<repo>/*` prefix. `workshop` cannot overwrite `marketing` or `product` pointers.
- **No binary duplication:** `product` stores only text metadata (`artifact_id`, `version_tag`, `asset_sha256`, and canonical preview URLs); large renders and traces stay in their owning repo's releases and RustFS.
- **Human sign-off on pins:** `foundry-bot` opens a PR against `product` rather than pushing to `main`, preserving `CODEOWNERS` approval before a release pin advances.

## Operational Value

- **Design-partner ergonomics:** Partners bookmark one stable preview URL per `PRD-NNNN` / `REL-NNNN` and never chase stale attachments across chat or PR threads.
- **Audit-grade release provenance:** Every pilot release sheet proves the exact `sha256` of the CAD render, marketing page, and human-calibrated eval approved at cutover.

## Reference Implementation & Verification

- **JSON Schema & Validator:** [`config/asset-pointer.schema.json`](../../config/asset-pointer.schema.json), [`scripts/validate-asset-pointer.mjs`](../../scripts/validate-asset-pointer.mjs) (`pnpm validate:asset-pointer`).
- **Use-Case Example:** [`examples/usecases/product-asset-pin-sync/`](../../examples/usecases/product-asset-pin-sync/README.md).
- **E2E Verification:** Validated and injected into Forgejo by [`e2e/tests/usecase-folders.spec.ts`](../../e2e/tests/usecase-folders.spec.ts).
