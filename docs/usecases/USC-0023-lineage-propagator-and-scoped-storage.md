# USC-0023: Lineage Propagator, Scoped RustFS Indexing & Studio Planning

Unify **historical ATIF-v1.8 lineage**, **live Forgejo Actions execution**, and **projected future work** into one repo-scoped graph (`lineage-graph-v1` + `ATIF-v1.8` stubs) so an operator can start from a product idea (`PRD-NNNN`), project and materialize downstream CAD (`WSA-NNNN`) and marketing (`MKT-NNNN`) issues/branches with arbitrary or schema-checked JSON, kick off jobs on demand, watch them complete in real time, and get fast local-model agent assistance at every step.

## Motivation

- **One entity across time (`projected` → `active` → `historic`):** Keeping planned stubs, running Forgejo jobs, and completed traces on the same `ATIF-v1.8` + `lineage-graph-v1` contract eliminates translation layers and feeds directly into a full cross-repo timeline (Chronograph) when historical sessions, issues, PRs, branches, and releases are backfilled.
- **Narrower scope on a shared `foundry` bucket:** As multiple repositories share the single `foundry` RustFS bucket ([`docs/storage.md`](../storage.md)), broad bucket-wide globs (`s3://foundry/atif/**/*.atif.json`) scan unrelated repositories and blur OIDC write boundaries. Scoping reads and catalogs by `<owner>/<repo>` and `<ARTIFACT-ID>` keeps DuckDB queries fast and preserves least-privilege access.
- **Explicit Forgejo 17.0.2 execution boundaries:** Non-executing repos (`product`, `research` with `hasActions: false`) cannot autonomously trigger downstream workflows, `FORGEJO_TOKEN` cannot cross repos or open PRs, and release workflows are `workflow_dispatch`-only. Validating the graph before materialization catches impossible transitions before any runner starts.

## Trigger & Flow

### 1. Narrower RustFS Prefix Contract (Shared `foundry` Bucket)

Scope all lineage reads, plan stubs, and compacted catalogs inside the existing single `foundry` bucket using repo- and artifact-scoped prefixes aligned with [`USC-0012`](USC-0012-monotonic-artifact-prefixes.md) and [`docs/storage.md`](../storage.md):

| Scope | RustFS Prefix (`s3://foundry/...`) | Visibility & Write Boundary | Purpose |
| --- | --- | --- | --- |
| **Per-artifact previews & traces** | `pages/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json` | Public-readable under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | Artifact-anchored ATIF traces, CAD/media previews, and verified manifests (`PRD-0027`, `WSA-0043`, `MKT-0031`). |
| **Per-run / wave evidence** | `pages/<owner>/<repo>/runs/<run_id>/*.atif.json` | Public-readable under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | Ephemeral CI/eval run outputs (`14d` NVMe → cold HDD). |
| **Projected plans & ATIF stubs** | `studio/plans/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json` | Private (`studio/*` denied anonymous `GetObject`) | Mutable `projected` `ATIF-v1.8` stubs and `lineage-graph-v1` drafts prior to dispatch. |
| **Per-repo Parquet lineage index** | `studio/catalog/<owner>/<repo>/index.parquet` | Private (`studio/*`) | Daily compacted index (1 row per `session_id` + causal edges) so DuckDB attaches only selected repos and unions them with today's hot `*.atif.json` tail. |

### 2. Two-Phase Propagator UX (2D Swimlanes + Live Preview)

Studio renders a **2D swimlane canvas** (`product`, `workshop`, `marketing`, `evals` rows; topologically derived wave columns left → right, with optional 3D strata toggle) backed by a single-source static validator:

1. **Anchor on the Product Idea (`product`, `hasActions: false`):**
   - Start from an existing `PRD-NNNN` issue or draft one. Outbound edges explicitly record `executor: "human"` or `executor: "supervisor"` (never `workflow_run` on a non-executing repo).
2. **Project Downstream CAD & Marketing Nodes (`projected`):**
   - Add child nodes (`workshop` `WSA-NNNN`, `marketing` `MKT-NNNN`, optional `evals` `EV-NNNN`) with `depends_on` edges and bounded `spawns_iteration` (`iteration + 1`) vs. post-release `spawns_revision` semantics.
   - **Schema-first + Arbitrary JSON inspector:** Edit each node via [`USC-0022`](USC-0022-schema-first-repo-contracts.md) Draft 2020-12 schemas (`schemas/{forgejo,product,workshop}/*.schema.json`) or switch to raw JSON to define arbitrary `dispatch.inputs`, CAD parameters, or `extra.foundry` metadata.
   - **Pre-flight static validation:** Live validation enforces Forgejo LCD invariants (`IMPOSSIBLE_WORKFLOW_EXECUTOR`, `FORGEJO_TOKEN_NO_CROSS_REPO`, `NON_EXECUTING_REPO_COMPUTE`, `UNSUPPORTED_WORKFLOW_TRIGGER`, `NO_SELF_APPROVAL`, `NON_MONOTONIC_ITERATION`, `INVALID_MANIFEST_SHA256`, `RUNNER_RIGHT_SIZING`).
3. **Phase A — Materialize Issues, Branches & Stubs (Zero Compute):**
   - After the root product issue exists, **Materialize** creates downstream Forgejo issues (minting monotonic `WSA-NNNN` / `MKT-NNNN` IDs), creates their feature branches (`feat/WSA-NNNN-...`, `feat/MKT-NNNN-...`) with initial JSON configs, and writes `projected` `ATIF-v1.8` stubs (`steps: []`, `extra.foundry.status: "projected"`) under `studio/plans/<owner>/<repo>/<ID>/`.
4. **Phase B — Kick Off on Demand & Watch in Real Time:**
   - Clicking **Kick Off** dispatches the node's `workflow_dispatch` workflow on Forgejo, passing the pre-minted `session_id` and JSON payload.
   - Studio streams Forgejo Actions run state and scoped RustFS updates, transitioning each node live: `projected` (dashed) → `active` (pulsing + job/step link) → `historic` (pass/fail + real 64-hex `manifest_sha256`).
   - Completed `workshop` nodes surface their `pages/<owner>/<repo>/<ARTIFACT-ID>/` visual/CAD preview inline and propagate their verified `manifest_sha256` into downstream `marketing` `consumed_artifacts` inputs before dispatch.

### 3. Fast Local-Model Agent Assistance

A fast fine-tuned local model (e.g., `model-a` via the AI gateway) assists at every step using a narrow, schema-validated JSON-patch toolset over the active graph:

- **Draft:** Given a `PRD-NNNN` summary, propose downstream `workshop` + `marketing` nodes, branch names, and initial JSON inputs.
- **Repair:** On any red validator rule, emit a minimal patch (e.g., switching `FORGEJO_TOKEN` to `foundry-bot`, assigning an independent reviewer, or right-sizing a lightweight job to `ubuntu-slim`).
- **Iterate:** On a failed run, propose a monotonic `spawns_iteration` (`iteration + 1`) child node with targeted JSON parameter changes for human approval before re-dispatch.

### 4. Bridge to Full Historical Timeline (Chronograph)

Every node and stub carries the same bi-temporal join keys (`session_id`, `parent_session_id`, `issue_ref`, `pr_number`, `branch`, `commit_sha`, `release_tag`, `produced_artifacts[].sha256`, `consumed_artifacts[].sha256`, `state`). DuckDB `WITH RECURSIVE` queries over `studio/catalog/<owner>/<repo>/index.parquet` + live `*.atif.json` filter evals by any upstream/downstream ancestor today and absorb backfilled Forgejo history later without schema migration.

## Phased Rollout Plan

1. **Phase 1 — Scoped RustFS Prefix Contract & DuckDB Macros (tracked issue):**
   - Update [`docs/storage.md`](../storage.md) and [`docs/runbooks/duckdb/evals/`](../runbooks/duckdb/evals/) (`40_workflows.sql`, `45_atif_lineage.sql`, `20_evals.sql`) to default to repo/artifact-scoped globs (`pages/<owner>/<repo>/...`, `studio/plans/<owner>/<repo>/...`, `studio/catalog/<owner>/<repo>/index.parquet`) with a deterministic `pnpm sql:check` gate.
2. **Phase 2 — Studio Lineage Route & Static Validator:**
   - Embed the single-source `lineage-graph-v1` validator and 2D swimlane view as a dedicated Astro route in Studio, wired to the repo-scoped DuckDB v2 background worker and `USC-0022` schema/raw-JSON inspector.
3. **Phase 3 — Materialize & Live Dispatch API:**
   - Add Forgejo issue/branch materialization (`POST /api/plan/materialize`), explicit `workflow_dispatch` kickoff (`POST /api/plan/dispatch`), and SSE run-status streaming (`GET /api/plan/stream`) with inline artifact previews and SHA-256 handoff.
4. **Phase 4 — Fast Local Planner Agent & Backfill:**
   - Wire the narrow JSON-patch local model assistant (with its own `EV-NNNN` regression suite) and schedule per-repo Parquet catalog compaction for full historical Chronograph queries.

## Storage & Security Boundaries

- **Single bucket, strict visibility split:** Public previews remain under `foundry/pages/<owner>/<repo>/*` (never store secrets, tokens, or draft private plans there). Mutable `projected` plans and Parquet catalogs live under `foundry/studio/*`, which is denied anonymous `s3:GetObject`.
- **Per-repo OIDC & PAT isolation:** CI runners only receive write credentials scoped to `pages/<owner>/<repo>/*`. Cross-repo issue creation, branch creation, and `workflow_dispatch` are executed explicitly by the authenticated `human` or scoped `supervisor` actor—never by `FORGEJO_TOKEN`.
- **Content-addressed handoffs:** Downstream nodes pin upstream release artifacts by verified 64-hex `manifest_sha256` (aligned with [`USC-0018`](USC-0018-product-asset-pointer-release-pin.md)); boolean self-attestation flags are rejected.

## Operational Value

- Turns cross-repo product launches (`product` → `workshop` → `marketing` → `evals`) into one inspectable, pre-validated graph where branches and issues can be prepared upfront and compute is only spent when explicitly kicked off.
- Keeps DuckDB queries fast and isolated on a shared `foundry` bucket while laying the exact data-model foundation for full historical Chronograph backfills.
