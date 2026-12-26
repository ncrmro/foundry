# Simplify Agentic Job Contracts, Reference `act` Templates & Release-Channel Pinning

- **Date (UTC):** 2026-12-26T12:45:00Z
- **Scope:** `actions/agent-cell`, `actions/map-reduce/{plan,reduce}`, `.forgejo/workflows/{agent,map-reduce,persona-review}.yaml`, `schemas/`, `docs/runbooks/k8s/base/files/`, `scripts/run-act.sh`, `docs/release-channels.md`, `docs/usecases/USC-0018-product-asset-pointer-release-pin.md`

## Summary

1. **Removed dead `x-keystone-priority` header:** `actions/agent-cell/index.mjs` no longer emits `x-keystone-priority` in generated Pi `models.json` headers. Spark/DGX inference priority is derived server-side at the AI Gateway from verified Forgejo OIDC claims (`event_name`, `workflow_ref`). Existing `workflow_call` callers passing `priority_class` remain non-breaking via a deprecated no-op input.
2. **Strict JSON-schema agentic job contracts (fail-safe `needs_review`):**
   - Added canonical Draft 2020-12 schemas [`schemas/agent-cell-output.schema.json`](../../schemas/agent-cell-output.schema.json) and [`schemas/map-reduce-conclusion.schema.json`](../../schemas/map-reduce-conclusion.schema.json) plus zero-dependency validator [`scripts/validate-agent-schemas.mjs`](../../scripts/validate-agent-schemas.mjs).
   - Removed the regex approval fallback (`/\bREJECT\b/i.test(...) ? "REJECT" : "APPROVE"`) from `parseCellJudgment`. Unstructured prose or JSON lacking an explicit valid `verdict` (`approve | reject | needs_review | error`) now defaults fail-safe to `needs_review` (`schema_valid: false`), never auto-`approve`.
   - Kept ATIF-v1.8 interop 100% non-breaking while emitting typed `cell-*.output.json`, supporting native Pi `agent-session` (`JSONL`+`HTML`) passthrough discovery, capping matrix concurrency via `max_parallel` (default `4`), uploading `conclusion.json` via pinned Forgejo `upload-artifact`, and exposing `conclusion_artifact_name`, `conclusion_sha256`, `complete`, `live`, and `data_boundary` as write-credential-free `workflow_call` outputs.
3. **`nektos/act`-verified zero-bespoke-code reference templates:**
   - [`persona-review-panel.yaml`](../runbooks/k8s/base/files/persona-review-panel.yaml) (`pnpm act:persona-review-panel`): image, repo doc, or raw text persona review panel.
   - [`adversarial-research-eval.yaml`](../runbooks/k8s/base/files/adversarial-research-eval.yaml) (`pnpm act:adversarial-research-eval`): 3-stage deep research → adversarial review → adversarial implementation eval DAG.
   - [`pr-schema-multi-harness.yaml`](../runbooks/k8s/base/files/pr-schema-multi-harness.yaml) (`pnpm act:pr-schema-multi-harness`): read-only multi-harness (`pi` + `codex-subscription`) evaluation producing validated `conclusion.json` and `pull-request.json` with a fail-closed PR submission gate.
4. **Release-channel & immutable pinning docs:** Added [`docs/release-channels.md`](../release-channels.md) and cross-linked it from [`USC-0018`](../usecases/USC-0018-product-asset-pointer-release-pin.md) and [`README.md`](../../README.md).
