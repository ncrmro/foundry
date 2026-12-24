# 2026-12-23 — Docker Compose RustFS Dev-Loop Decision & Browser PKCE Router Contract

## 1. Keeping RustFS in the Default Docker Compose Dev Loop

We evaluated removing RustFS from the default `compose/compose.yaml` stack (moving it under `profiles: ["s3"]` so Forgejo consolidates Git, SQLite, LFS, Releases, Packages, and Actions artifacts into the single `forgejo_data:/data` volume).

**Decision:** Keep RustFS enabled by default in `compose/compose.yaml` for now:
- Docker Compose in Foundry is a pure local development and E2E verification loop (not a production backup target).
- Keeping the 14 `FORGEJO__storage__*` and `FORGEJO__storage.packages__*` MinIO environment variables in `compose/compose.yaml` explicitly self-documents the exact storage tuning used in production Kubernetes manifests.
- `e2e/tests/pages.spec.ts` and `e2e/tests/duckdb-analytics-smoke.eval.spec.ts` validate `pages/` prefix isolation and DuckDB `httpfs` directly against RustFS during `pnpm test:e2e`.
- If a future 2-container `--profile s3` mode is introduced, `compose/bootstrap.mjs` and Playwright init should gate `pages.spec.ts` and `duckdb-analytics-smoke.eval.spec.ts` on the S3 profile while keeping the `FORGEJO__storage__*` env vars documented in a Compose override/profile block.

## 2. Local 4-Origin Browser PKCE + AI Router Test & Dev Harness (`USC-0019`)

Added [`e2e/src/pkce-router-harness.ts`](../../e2e/src/pkce-router-harness.ts) and [`e2e/tests/browser-pkce-router.spec.ts`](../../e2e/tests/browser-pkce-router.spec.ts) to test [`USC-0019`](../usecases/USC-0019-browser-pkce-local-model-evals.md) deterministically in Chromium without requiring an external IdP, Kubernetes cluster, or paid LLM APIs. Because browsers treat distinct `127.0.0.1` ports as distinct origins, the same zero-dependency harness also serves as a fast local dev loop for browser PKCE + AI Gateway UIs.
