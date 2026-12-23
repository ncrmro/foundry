# USC-0006: Daily Database → DuckDB Parquet Sync on RustFS

To give Foundry's analytical layer (eval scorecards, release velocity, Actions failure trends) zero-overhead SQL access to operational Forgejo data without querying the live database:

- **Script:** [examples/daily-duckdb-sync/sync.mjs](../../examples/daily-duckdb-sync/sync.mjs) (`pnpm sync:duckdb`)
- **Kubernetes CronJob:** [examples/daily-duckdb-sync/daily-sync-cronjob.yaml](../../examples/daily-duckdb-sync/daily-sync-cronjob.yaml) (`0 4 * * *`, `concurrencyPolicy: Forbid`, `backoffLimit: 0`, PSA `restricted`)
- **How it works:**
  1. Ensures the `foundry-lake` bucket exists on RustFS (`scripts/s3-assets.mjs`).
  2. Attaches either a local SQLite snapshot (`FORGEJO__database__DB_TYPE=sqlite3`) or a read-only Postgres connection (`DATABASE_URL=postgres://...`) directly inside DuckDB (`:memory:`).
  3. Exports `repository`, `issue`, `action_run`, and `release` into date-partitioned Parquet files at `s3://foundry-lake/forgejo/dt=YYYY-MM-DD/<table>.parquet` via DuckDB `httpfs`.
  4. Reads the Parquet partitions back from RustFS to verify exact row counts (verified live in `418 ms` against local Forgejo + RustFS).
- **Consolidation path:** When running a consolidated production stack (**One Postgres + One RustFS**), the exact same Postgres instance serves Forgejo, DuckLake (`ATTACH 'ducklake:postgres:...' (DATA_PATH 's3://foundry-lake/')`), and operational point lookups, while RustFS holds all Parquet partitions, Forgejo assets, HARs, ATIFs, and static HTML pages.
