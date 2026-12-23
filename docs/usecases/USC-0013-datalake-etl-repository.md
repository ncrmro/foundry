# USC-0013: Data-Lake ETL Repository on Forgejo & RustFS

A dedicated `data-lake` repository turns Foundry's Forgejo Actions + single-bucket RustFS + DuckDB `httpfs` stack into a Git-versioned, auditable ETL platform—without running Airflow, Spark, or a separate warehouse server.

## 1. Repository Layout & Monotonic Pipeline IDs

Following [`USC-0012`](USC-0012-monotonic-artifact-prefixes.md), each pipeline, dataset contract, or backfill is anchored to a Forgejo issue (`ETL-NNNN`):

```text
data-lake/
├── etl/                 # Extraction & transform jobs (SQL, Node ESM, Python)
├── lake/                # Schema contracts & table definitions (bronze -> silver -> gold)
├── analytics/           # DuckDB views, macros, and recurring report queries
├── derived/             # Lightweight committed summaries / schema snapshots
├── evals/               # Data-quality & reconciliation assertions (row counts, freshness, schema)
└── .forgejo/workflows/  # Scheduled cron & workflow_dispatch ETL pipelines
```

- **Commits & issues:** `feat(ETL-0042): add nightly invoice bronze-to-silver transform (Closes #42)`.
- **Zero-copy heavy data:** Raw payloads and Parquet partitions never enter Git history; only SQL, schema contracts, and small JSON/Parquet fixtures are committed.

## 2. Trigger & Medallion Execution Flow

1. **Scheduled or on-demand trigger:** Forgejo Actions runs on `schedule` (e.g., hourly/nightly) or `workflow_dispatch` (with `dataset`, `date_partition`, or `dry_run` inputs, testable offline via `nektos/act`).
2. **Bronze (Raw / Append-Only):** Extractors land raw API deltas, NDJSON logs, database snapshots (see [`USC-0006`](USC-0006-daily-duckdb-parquet-sync.md)), or uncompressed `ATIF-v1.8` traces under `s3://foundry/lake/bronze/<source>/dt=YYYY-MM-DD/`.
3. **Silver (Normalized & Deduplicated):** DuckDB reads Bronze directly over `httpfs`, enforces typed schemas and deduplication (`QUALIFY row_number() OVER (...) = 1`), and writes Hive-partitioned Parquet (`COPY ... TO 's3://foundry/lake/silver/<entity>/dt=YYYY-MM-DD/part.parquet' (FORMAT PARQUET)`).
4. **Gold (Rollups & Feature Tables):** SQL macros under `analytics/` materialize compact daily/weekly rollups (`s3://foundry/lake/gold/<mart>/`) and emit an `ATIF-v1.8` run summary plus static HTML data-quality report under `pages/<owner>/data-lake/runs/<run_id>/`.
5. **Reconciliation Gate:** Every run executes deterministic `evals/` checks (non-zero row counts, source-vs-sink count parity, schema-drift assertions, freshness SLA) before advancing the `_cursor.json` watermark or publishing a Gold partition.

## 3. Storage & Security Boundaries

- **Single RustFS bucket (`foundry`):**
  - `lake/bronze/`, `lake/silver/`, `lake/gold/` remain **private** (no anonymous read; accessed only by scoped S3 credentials or `httpfs` jobs).
  - `pages/<owner>/data-lake/` holds non-sensitive HTML/JSON health reports and Vega-Lite dashboards, write-scoped via Forgejo Actions OIDC (`sub: repo:<owner>/data-lake:...`).
- **ZFS-friendly formats:** Store raw Bronze JSON/NDJSON uncompressed so ZFS handles disk compression and DuckDB queries files in place; write Silver/Gold as Parquet for columnar predicate pushdown and fast analytical scans.
- **Credential isolation:** Pull-request checks run against committed fixtures or dry-run mocks and never receive production source API keys or write credentials to `lake/silver/` or `lake/gold/`. Only scheduled/protected `main` runs write production partitions.

## 4. Direct DuckDB `httpfs` Query Example

```sql
SELECT
  dt,
  count(*) AS records,
  max(ingested_at) AS latest_ingest
FROM read_parquet('s3://foundry/lake/silver/orders/dt=*/part.parquet', hive_partitioning = true)
GROUP BY dt
ORDER BY dt DESC
LIMIT 14;
```

## 5. Cron Feature Materialization & On-Demand Arbitrary Query DAG

Heavy feature builds and rollups run on a `schedule` (cron) into fast Gold Parquet tables (`s3://foundry/lake/gold/`), while humans and resident agents can dispatch **arbitrary parameterized queries** over those pre-materialized datasets via `workflow_dispatch` (`payload_json`):

1. **Freshness hook (`freshness.check`):** Reads `lake/gold/features/_cursor.json` and compares its timestamp against `max_age_hours` (e.g. `6`). If fresh, skips re-materialization and jumps straight to `query.execute`; if stale, refreshes Silver → Gold first.
2. **Parameterized query execution (`query.execute`):** Accepts a read-only SQL template or named query + parameters (`date_from`, `date_to`, `group_by`, `limit`) via `payload_json`, runs DuckDB over the fast Gold Parquet partitions, and writes bounded JSON/CSV results + an `ATIF-v1.8` trace.

- **Example DAG:** [`examples/atif/etl-parameterized-query.dag.json`](../../examples/atif/etl-parameterized-query.dag.json) (validated by `pnpm validate:atif`).
- **Forgejo SQLite / libSQL Snapshot ETL:** To query live Forgejo operational state (`action_run`, `repository`, `issue`) alongside RustFS ATIF traces without locking Forgejo's database, the scheduled ETL job takes a consistent online snapshot of Forgejo's SQLite/libSQL database (`sqlite3 /data/gitea/forgejo.db ".backup /tmp/forgejo-snap.db"` or K8s PVC/ZFS snapshot), attaches it read-only in DuckDB (`ATTACH '/tmp/forgejo-snap.db' AS fj (TYPE SQLITE, READ_ONLY)`), and writes Hive-partitioned Parquet tables (`action_run`, `repository`, `issue`) to `s3://foundry/lake/silver/forgejo/dt=YYYY-MM-DD/`. See [`examples/usecases/datalake-sqlite-snapshot-etl/`](../../examples/usecases/datalake-sqlite-snapshot-etl/README.md).

## 6. Operational Value

- **Zero extra orchestration infrastructure:** Forgejo Actions replaces dedicated schedulers for small-to-medium batch ETL while keeping every SQL transform, schema change, and backfill behind pull-request review.
- **Reproducible backfills:** Re-running any historical partition is a single `workflow_dispatch` pinned to an exact Git commit SHA and `ETL-NNNN` issue.
- **Unified analytics plane:** Operational data (`lake/silver/`, `lake/gold/`) and agent/CI telemetry (`pages/**/atif*.json`) live in the same RustFS bucket and can be joined in one DuckDB query.
