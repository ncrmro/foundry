# Self-Contained Composable Use Cases

Each folder below is a **self-contained customer use case** with its own `README.md`, runnable workflow `workflow.yaml` (where applicable), and example payloads/configs side-by-side. All folders are discovered and validated automatically by `pnpm validate:usecases` ([`scripts/validate-usecases.mjs`](../../scripts/validate-usecases.mjs)), while live Forgejo governance, workflow catalogs, and release postures are verified by [`e2e/tests/repo-governance.spec.ts`](../../e2e/tests/repo-governance.spec.ts).

## Use-Case Patterns

| Use Case Folder | Pattern | What `map` / Pipeline Covers | Output / Gate |
| --- | --- | --- | --- |
| [`deep-research/`](deep-research/README.md) | Classify → scan → brief → PR | Evidence dimensions for one research question | Structured `findings.md` PR + `ATIF-v1.8` |
| [`persona-panel-review/`](persona-panel-review/README.md) | `map-reduce` (`use_case: persona-review`) | Contrasting personas (`skeptical-buyer`, `design-critic`, `principal-engineer`) | Fail-closed `conclusion.json` (`APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE`) |
| [`persona-generator/`](persona-generator/README.md) | Issue-anchored persona synthesis | Generates full bio-grounded persona sets from a research question | Validated `foundry-persona-set-v1` JSON (`blind_node_stripped: true`) |
| [`research-paper-panel/`](research-paper-panel/README.md) | 2-wave panel critique | Wave 1 title-only vs. Wave 2 full-paper reactions + HN/Reddit framing | `social-reactions.json` + `faq.md` |
| [`cots-multi-harness-eval/`](cots-multi-harness-eval/README.md) | `map-reduce` (`use_case: cots-research`) | Multiple harnesses × models implementing the same COTS part (`WCT-0042`) | Per-cell geometry checks + `ATIF-v1.8` traces in RustFS |
| [`cots-eval-to-panel-gate/`](cots-eval-to-panel-gate/README.md) | Chained Eval → `workflow_call` Panel Review | Stage 1: multi-harness COTS eval → Stage 2: automated persona panel review | Single automated eval-to-panel promotion verdict |
| [`product-asset-pin-sync/`](product-asset-pin-sync/README.md) | Cross-Repo Forgejo Release Asset Pins | Pins upstream `workshop` / `marketing` release assets in `sources.yaml` | Immutable `/releases/download/<tag>/<file>` + 64-hex `sha256` |
| [`duckdb-eval-analytics/`](duckdb-eval-analytics/README.md) | Out-of-band DuckDB over RustFS | Reads uncompressed `ATIF-v1.8` & panel verdicts from S3 | Tokens used, jobs ran, jobs by repo, and Parquet feature snapshot |
| [`datalake-sqlite-snapshot-etl/`](datalake-sqlite-snapshot-etl/README.md) | Scheduled Forgejo SQLite/libSQL Snapshot ETL | Safe read-only backup of `forgejo.db` → Silver Parquet | Operational `action_run` / `repository` Parquet joinable with ATIF |
| [`eval-tool-surface-matrix/`](eval-tool-surface-matrix/README.md) | Monotonic `EV-NNNN` Tool-Surface Eval Matrix | `mcp` × `tea` × `fj` CLI × `baseline`/`with-skill` × models | Validated `foundry-eval-request-v1` + `ATIF-v1.8` DuckDB comparison |
| [`chatto-kueue-triage/`](chatto-kueue-triage/README.md) | Presence-Aware Kueue Preemption & Fast Chatto Triage | Declarative admin Chatto bot + Kueue priorities + triage skill ablation | Sub-2s chat ack + Forgejo `@foundry-bot` issue delegation (negative-control tested) |
| [`schema-first-repo-contracts/`](schema-first-repo-contracts/README.md) | Schema-First Repo Contracts (`USC-0022`) | Agent-filled `prd-requirements.json` & `pull-request.json` conforming to Draft 2020-12 schemas | Validated against `schemas/{product,workshop,forgejo}/*.schema.json` in `<100ms` |
| [`n2k-air-quality-enclosure/`](n2k-air-quality-enclosure/README.md) | Need-to-Know (N2K) Adversarial Review DAG (`USC-0025`) | Blind 3D-printed enclosure + reusable COTS Noctua NF-A4x20 5V PWM fan + local Stage 3 re-hydration | 0-leak `n2k-preflight` + deterministic clearance/airflow check + `ATIF-v1.8` |
| [`reviewed-data-payload-promotion/`](reviewed-data-payload-promotion/README.md) | Split-Privilege Batch ETL & Reviewed Payload Promotion (`USC-0029`) | Job 1 private DuckLake/RustFS slice + recursive N2K/allowlist gate → Job 2 lake-blind atomic CAS pointer promotion | Rejects unapproved health/GPS/merchant-PII fields; retains last-good pointer on failure |
