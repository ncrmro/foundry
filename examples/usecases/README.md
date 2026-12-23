# Self-Contained Composable Use Cases

Each folder below is a **self-contained use case** with its own `README.md`, runnable workflow `workflow.yaml`, JSON payload (`payload.json`), and `eval-dag-v1` manifest (`dag.json`) side-by-side. Playwright injects these folders directly into a local Forgejo test repository ([`e2e/tests/usecase-folders.spec.ts`](../../e2e/tests/usecase-folders.spec.ts)) to keep a clean boundary between Foundry's minimal core and each domain use case.

## Comparing the Four Patterns

| Use Case Folder | Pattern | What `map` Fans Out Over | Output / Gate |
| --- | --- | --- | --- |
| [`deep-research/`](deep-research/README.md) | Classify → scan → brief → PR | Evidence dimensions for one research question | Structured `findings.md` PR + `ATIF-v1.8` |
| [`persona-panel-review/`](persona-panel-review/README.md) | `map-reduce` (`use_case: persona-review`) | Contrasting personas (`skeptical-buyer`, `design-critic`, `principal-engineer`) | Fail-closed `conclusion.json` (`APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE`) |
| [`cots-multi-harness-eval/`](cots-multi-harness-eval/README.md) | `map-reduce` (`use_case: cots-research`) | Multiple harnesses × models implementing the same COTS part (`WCT-0042`) | Per-cell geometry checks + `ATIF-v1.8` traces in RustFS |
| [`cots-eval-to-panel-gate/`](cots-eval-to-panel-gate/README.md) | Chained Eval → `workflow_call` Panel Review | Stage 1: multi-harness COTS eval → Stage 2: automated persona panel review of the COTS outputs | Single automated eval-to-panel promotion verdict |
| [`duckdb-eval-analytics/`](duckdb-eval-analytics/README.md) | Out-of-band DuckDB over RustFS | Reads uncompressed `ATIF-v1.8` & panel verdicts from S3 | Tokens used, jobs ran, jobs by repo, and Parquet feature snapshot |
| [`datalake-sqlite-snapshot-etl/`](datalake-sqlite-snapshot-etl/README.md) | Scheduled Forgejo SQLite/libSQL Snapshot ETL | Safe read-only backup of `forgejo.db` → Silver Parquet | Operational `action_run` / `repository` Parquet joinable with ATIF |
