# Use Case: Data-Lake SQLite / libSQL Snapshot ETL

Shows how a real deployed Foundry instance snapshots Forgejo's SQLite/libSQL database (`forgejo.db`) on a schedule without locking live Git/Actions traffic, exports core operational tables (`action_run`, `repository`, `issue`) to Parquet in RustFS (`s3://foundry/lake/silver/forgejo/`), and joins them with RustFS `ATIF-v1.8` traces in DuckDB.

- **Workflow:** [`workflow.yaml`](workflow.yaml)
- **DuckDB snapshot SQL:** [`snapshot.sql`](snapshot.sql)
- **DAG manifest:** [`dag.json`](dag.json)

## Safe Online Snapshot Pattern (Zero Write Locks)

1. **Snapshot:** Use `sqlite3 /data/gitea/forgejo.db ".backup /tmp/forgejo-snap.db"` (or a ZFS/CSI read-only volume snapshot on Kubernetes) so Forgejo never blocks on long analytical scans.
2. **Export to Silver Parquet:** Attach `/tmp/forgejo-snap.db` read-only in DuckDB (`TYPE SQLITE, READ_ONLY`) and `COPY` `action_run`, `repository`, and `issue` to `s3://foundry/lake/silver/forgejo/dt=YYYY-MM-DD/`.
3. **Join with ATIF:** Query `jobs ran by repo`, `tokens used`, and `panel verdicts` across both operational DB history and RustFS ATIF JSON artifacts in one SQL query (see [`../duckdb-eval-analytics/`](../duckdb-eval-analytics/README.md)).
