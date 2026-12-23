-- snapshot.sql: Read-only export of a Forgejo SQLite/libSQL snapshot to Parquet
-- Expects:
--   - 00_init.sql loaded (RustFS S3 secret)
--   - SQLite extension available (`INSTALL sqlite; LOAD sqlite;`)
--   - Snapshot file at /tmp/forgejo-snap.db

INSTALL sqlite;
LOAD sqlite;

ATTACH '/tmp/forgejo-snap.db' AS fj (TYPE SQLITE, READ_ONLY);

COPY (
  SELECT
    r.id,
    r.repo_id,
    repo.owner_name || '/' || repo.name AS repo_slug,
    r.title,
    r.workflow_id,
    r.status,
    r.started,
    r.stopped
  FROM fj.action_run r
  JOIN fj.repository repo ON repo.id = r.repo_id
) TO 's3://foundry/lake/silver/forgejo/action_run.parquet' (FORMAT PARQUET);

COPY (
  SELECT id, owner_name, name, is_private, num_issues, num_pulls
  FROM fj.repository
) TO 's3://foundry/lake/silver/forgejo/repository.parquet' (FORMAT PARQUET);
