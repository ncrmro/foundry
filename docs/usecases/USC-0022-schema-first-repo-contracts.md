# USC-0022: Schema-First Repo Artifacts & UI-Ready Contracts

Standardize machine-checked **JSON Schema (Draft 2020-12)** contracts for cross-repo product, workshop, and Forgejo issue/PR artifacts so agents fill structured JSON instead of brittle Markdown, deterministic CI gates validate requirements in `<100ms`, and future UIs (Foundry Studio, web forms) can render rich editors and views directly from the schema.

## Why Schema-First JSON Over Markdown Scraping

- **Prevents silent cross-SKU requirement drift:** Free-text prose in umbrella PRDs (e.g., *"hot-swap HDD/SSD bays"* in a family PRD) leaks into child hardware/marketing specs that do not require it. Keeping the base schema product-agnostic (`specs` flat key/value map, `requirements[]`, `excluded_claims[]`) lets each product declare its own typed per-SKU parameters without hardcoding one product's fields into Foundry's base schema.
- **Zero-code UI rendering later:** Including `title`, `description`, `enum`, `default`, and `examples` on every schema property allows form/detail UIs to render directly from the JSON Schema without writing per-repo Markdown parsers.
- **Fast deterministic evals & DuckDB joinability:** CI validators, marketing workbench checks, and Foundry ATIF-v1.8 telemetry can reference structured requirement IDs (`FR-1`, `MR-1`) and `excluded_claims` directly instead of ad-hoc regexes.

## Convention

1. **Canonical Schema Registry (`schemas/`):**
   - Domain-scoped schemas live at `schemas/<domain>/<entity>.schema.json`:
     - `schemas/forgejo/issue-form.schema.json` (`.forgejo/ISSUE_TEMPLATE/*.yaml` forms across `research`, `evals`, `product`, `workshop`, `marketing`)
     - `schemas/forgejo/pull-request.schema.json` (structured PR body contract: `goal`, `changes[]`, `verification[]`, `issue_refs[]`, `visual_previews[]`)
     - `schemas/product/prd-requirements.schema.json`
     - `schemas/workshop/project.schema.json`
   - All schemas target JSON Schema **Draft 2020-12**, declare `"$id": "https://foundry.example.com/schemas/<domain>/<entity>.schema.json"`, set `"additionalProperties": false`, and include `"title"` and `"description"` on every property for UI generation.
2. **Agent-Filled JSON Instances:**
   - Agents author and update structured `.json` instances (`prd-requirements.json`, `pull-request.json`, or JSON-compatible `project.yaml`) carrying `"$schema"` and `"schema_version": 1`.
   - Markdown (`prd.md`, `README.md`, Forgejo issue comments) remains the human narrative layer—never the source of truth for hard CI gates.
3. **Init & Drift Distribution via `reconcile-repos.mjs`:**
   - Downstream fleets can extend `config/repos.json` (which ships `knowledge` and `release` profiles by default) with domain profiles (`product`, `workshop`, `marketing`) declaring `file_refs` for their canonical schemas and `.forgejo/ISSUE_TEMPLATE/*.yaml` forms.
   - Start in **`--mode audit`** (read-only drift detection in `repos-audit.yaml`). Note that `reconcile-repos.mjs --mode reconcile` currently writes via Forgejo's Contents API (`POST`/`PUT`) on `defaultBranch`; for protected branches with `apply_to_admins: true`, either whitelist a signed release bot or open a remediation PR (planned extension).

## Storage & Security Boundaries

- **Git/Forgejo is the system of record:** Schemas and agent-filled JSON instances live in versioned Git commits gated by `CODEOWNERS` and `pr-policy-gate.yaml`.
- **Host-agnostic contracts:** Canonical schemas use `foundry.example.com` `$id` URIs and never embed private hostnames, secrets, or personal identifiers.
- **Fail-closed validation:** `pnpm validate:usecases` (`scripts/validate-usecases.mjs`) verifies every `schemas/**/*.schema.json` contract and reference fixture in `<100ms` with zero external dependencies.

## Reference Example

- [`examples/usecases/schema-first-repo-contracts/`](../../examples/usecases/schema-first-repo-contracts/README.md) (`prd-requirements.json` and `pull-request.json` validated against `schemas/product/prd-requirements.schema.json` and `schemas/forgejo/pull-request.schema.json`).
