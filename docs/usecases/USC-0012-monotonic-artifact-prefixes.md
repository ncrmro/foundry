# USC-0012: Issue-Anchored Monotonic Artifact Prefixes & Cross-Repo Lineage

Foundry repositories can publish uniquely addressable, cross-referenced artifacts without an external ID service by anchoring typed uppercase prefixes (`<PREFIX>-NNNN`) directly to each repository's native Forgejo issue/PR counter.

## 1. Core Mechanism: Native Issue/PR Sequence as a Zero-Coordination Allocator

Forgejo assigns a single, strictly monotonic integer (`#1`, `#2`, `#3`, …) to every issue and pull request created in a repository. By opening an issue first and zero-padding its number to four digits (`NNNN`), any repository obtains a collision-free, human-readable identifier that:

- **Never requires a central counter or lockfile:** Parallel contributors and automated workflows cannot collide because Forgejo allocates the integer atomically on issue creation.
- **Supports multiple artifact types inside one repository:** A repository may define several typed prefixes that all draw from the same issue/PR sequence. For example, in `workshop`, issue `#42` allocates `WCT-0042` (a purchased COTS component) and issue `#43` allocates `WSA-0043` (a mechanical assembly) — both stay strictly monotonic, distinct by type, and never collide or get renumbered.
- **Creates globally unique cross-repo URIs:** Pairing the repository path with the typed ID (`<owner>/<repo>/<PREFIX>-NNNN`) maps 1:1 across Git paths, Forgejo Releases, static preview URLs, and DuckDB analytics queries.

## 2. Reference Multi-Repository Prefix Convention

Downstream organizations can adopt or extend the following reference layout across functional repositories:

| Repository | Prefix(es) | Artifact Scope | Primary Published Outputs |
| --- | --- | --- | --- |
| `foundry` | `USC-NNNN` | Platform use-case specifications | `docs/usecases/USC-NNNN-<slug>.md`, release image BOMs |
| `research` | `RQ-NNNN` | Investigation questions & evidence | `questions/RQ-NNNN-<slug>/`, static review briefs |
| `wiki` | `WK-NNNN` | Durable knowledge & ontology snapshots | Cross-repo index, immutable snapshot manifests |
| `product` | `PRD-NNNN` | Product specifications & requirements | `prds/PRD-NNNN-<slug>/`, pinned upstream `sources.yaml` |
| `workshop` | `WSA-NNNN`, `WCT-NNNN` | Assemblies (`WSA-`) & COTS parts (`WCT-`) | CAD sources, Git LFS binaries (`.step`, `.stl`, renders), immutable Releases |
| `marketing` | `MKT-NNNN` | Campaigns, launches & creative variants | Campaign manifests, multi-variant static previews |
| `website` | `WEB-NNNN` | Public site builds & visual baselines | Static site bundles, HAR/Lighthouse & visual diff artifacts |
| `evals` | `EV-NNNN` (`.A`–`.Z`) | Evaluation suites & sub-cases | `ATIF-v1.8` trajectories, `eval-dag-v1` manifests, `conclusion.json` |

> **Sub-case & version suffixes:** When one tracked item fans out into sub-cases or revisions, append a deterministic suffix rather than allocating a new root ID — e.g. `EV-0042.A`–`EV-0042.Z` for evaluation sub-cases, or `WSA-0043-v1.0.0` for immutable tagged releases.

## 3. Storage, Publishing & Security Boundaries

Each artifact class maps onto Foundry's single-bucket RustFS layout (`foundry`) with strict per-repository write isolation:

1. **Git Source & Lineage Pinning:**
   - Store human-authored specs and manifests under `<dir>/<PREFIX>-NNNN-<slug>/`.
   - When a downstream repository (`product`, `marketing`, `website`) consumes an upstream artifact (`workshop` `WSA-0043` or `WCT-0042`), pin the exact upstream `(repo, tag, 40-char commit SHA, manifest SHA-256)` rather than copying mutable files.
2. **Heavy Binaries via Git LFS & Forgejo Releases:**
   - Track large CAD models, renders, and media in Git LFS (stored in RustFS `lfs/` with 30-day ILM tiering to cold HDD) and publish immutable Forgejo Release Assets (`releases/download/<PREFIX>-NNNN-vX.Y.Z/<asset>`). Downstream repos reference those immutable release URLs directly, eliminating binary duplication and NVMe write amplification.
3. **Static Previews & Evidence (`pages/`):**
   - Publish per-artifact static previews and run evidence under:
     - `pages/<owner>/<repo>/<PREFIX>-NNNN/` (tracked artifact preview / review page)
     - `pages/<owner>/<repo>/site/` (protected default-branch / tag site)
     - `pages/<owner>/<repo>/runs/<run_id>/` (raw `ATIF-v1.8`, minimal HAR, PNG screenshots)
   - Forgejo Actions OIDC tokens (`sub: repo:<owner>/<repo>:ref:<ref>`) are restricted to writing only under their own `<owner>/<repo>/*` prefix, while protected `/site` publishes require `refs/heads/main`, `refs/heads/master`, or `refs/tags/*`.
4. **Zero-ETL Analytics (`DuckDB httpfs`):**
   - Because `ATIF-v1.8` trajectories and manifests carry `<PREFIX>-NNNN` in their paths and `extra.foundry` metadata and are stored uncompressed on ZFS-backed RustFS, DuckDB `httpfs` queries join cost, latency, and pass rates across repositories (`s3://foundry/pages/**/atif*.json`) with zero decompression or ETL pipelines.

## 4. Operational Value

- **Zero external state:** No database or bot is required to mint IDs — Forgejo's issue/PR counter is the single source of truth.
- **Composable skill & workflow nucleation:** Downstream agent skills and LCD Actions workflows can validate paths, enforce per-repo publish boundaries, and trace lineage from `research` → `wiki` → `product` → `workshop` → `marketing` → `website` using a single uniform regex (`[A-Z][A-Z0-9]{1,7}-[0-9]{4}`).
