# Use Case: Out-of-Band DuckDB Eval & Panel Analytics

DuckDB is a **progressive-disclosure example** (not a maintained core Foundry runtime). Because Foundry stores `ATIF-v1.8` traces and `map-reduce` panel judge conclusions as uncompressed JSON in RustFS, you can attach DuckDB out-of-band at any time to query:

1. **Tokens used** (total prompt + completion tokens by model and benchmark)
2. **Jobs ran** (total runs and verdict breakdown: `APPROVE`, `REQUEST_CHANGES`, `INCOMPLETE`)
3. **Jobs ran by repo** (grouped by `<owner>/<repo>`)
4. **Feature snapshot generation** (materializing a compact Parquet rollup for downstream dashboards or evals)

- **Queries:** [`queries.sql`](queries.sql)
- **DAG manifest:** [`dag.json`](dag.json)
- **Playwright out-of-band smoke test:** [`e2e/tests/duckdb-analytics-smoke.eval.spec.ts`](../../../e2e/tests/duckdb-analytics-smoke.eval.spec.ts)
- **Issue-anchored `EV-NNNN` ablation lift grain + S3 HTML proof:** [`e2e/tests/skill-ablation-models.eval.spec.ts`](../../../e2e/tests/skill-ablation-models.eval.spec.ts) (writes `EV-NNNN/snapshots/EV-NNNN.parquet` at the `(eval_id, wave, model)` grain and publishes `EV-NNNN/index.html` to RustFS).
