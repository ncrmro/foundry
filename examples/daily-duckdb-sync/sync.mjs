#!/usr/bin/env node
/**
 * Minimal daily database -> DuckDB -> RustFS Parquet sync example.
 *
 * Exports core Forgejo operational tables (`repository`, `issue`, `action_run`,
 * `release`) into date-partitioned Parquet files on RustFS (`s3://foundry-lake/...`)
 * using DuckDB's native `sqlite` (or `postgres`) + `httpfs` extensions, then
 * queries the Parquet files back directly from RustFS to verify the snapshot.
 *
 * Usage:
 *   pnpm sync:duckdb                         # snapshots local Compose Forgejo SQLite DB
 *   DATABASE_URL=postgres://... pnpm sync:duckdb
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBucket } from "../../scripts/s3-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMPOSE_FILE = path.join(REPO_ROOT, "deploy", "compose", "compose.yaml");

const RUSTFS_ENDPOINT = process.env.RUSTFS_ENDPOINT ?? "http://127.0.0.1:9000";
const RUSTFS_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? "foundry";
const RUSTFS_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? "foundry-dev-secret";
const RUSTFS_USE_SSL = (process.env.RUSTFS_USE_SSL ?? "").toLowerCase() === "true" || RUSTFS_ENDPOINT.startsWith("https://");
const LAKE_BUCKET = process.env.RUSTFS_LAKE_BUCKET ?? "foundry-lake";
const PARQUET_COMPRESSION = process.env.PARQUET_COMPRESSION ?? "zstd";
const PARQUET_ROW_GROUP_SIZE = Number.parseInt(process.env.PARQUET_ROW_GROUP_SIZE ?? "122880", 10);
const PARTITION_DT = process.env.SYNC_DATE ?? new Date().toISOString().slice(0, 10);
const TABLES = ["repository", "issue", "action_run", "release"];

function snapshotLocalSqlite(destPath) {
  const buf = execFileSync(
    "docker",
    ["compose", "-f", COMPOSE_FILE, "exec", "-T", "forgejo", "cat", "/data/gitea/forgejo.db"],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  fs.writeFileSync(destPath, buf);
}

async function main() {
  const started = Date.now();
  await ensureBucket({
    endpoint: RUSTFS_ENDPOINT,
    accessKey: RUSTFS_ACCESS_KEY,
    secretKey: RUSTFS_SECRET_KEY,
    bucket: LAKE_BUCKET,
  });

  const pgUrl = process.env.DATABASE_URL ?? "";
  let tmpDir = null;
  let attachSql = "";

  if (pgUrl) {
    attachSql = `INSTALL postgres; LOAD postgres; ATTACH '${pgUrl.replace(/'/g, "''")}' AS src (TYPE postgres, READ_ONLY);`;
  } else {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-duckdb-sync-"));
    const dbFile = process.env.SQLITE_DB_PATH ?? path.join(tmpDir, "forgejo.db");
    if (!process.env.SQLITE_DB_PATH) {
      snapshotLocalSqlite(dbFile);
    }
    attachSql = `INSTALL sqlite; LOAD sqlite; ATTACH '${dbFile.replace(/'/g, "''")}' AS src (TYPE sqlite, READ_ONLY);`;
  }

  const endpointHost = new URL(RUSTFS_ENDPOINT).host;
  const s3Prefix = `s3://${LAKE_BUCKET}/forgejo/dt=${PARTITION_DT}`;

  const sql = [
    "INSTALL httpfs; LOAD httpfs;",
    `CREATE SECRET rustfs (TYPE S3, KEY_ID '${RUSTFS_ACCESS_KEY}', SECRET '${RUSTFS_SECRET_KEY}', ENDPOINT '${endpointHost}', URL_STYLE 'path', USE_SSL ${RUSTFS_USE_SSL ? "true" : "false"});`,
    attachSql,
    ...TABLES.map(
      (t) =>
        `COPY (SELECT * FROM src.${t}) TO '${s3Prefix}/${t}.parquet' (FORMAT PARQUET, COMPRESSION '${PARQUET_COMPRESSION}', ROW_GROUP_SIZE ${PARQUET_ROW_GROUP_SIZE});`
    ),
    "SELECT table_name, row_count FROM (" +
      TABLES.map(
        (t) => `SELECT '${t}' AS table_name, COUNT(*) AS row_count FROM read_parquet('${s3Prefix}/${t}.parquet')`
      ).join(" UNION ALL ") +
      ") ORDER BY table_name;",
  ].join("\n");

  try {
    const out = execFileSync("duckdb", ["-jsonlines", ":memory:"], {
      input: sql,
      encoding: "utf-8",
    }).trim();
    const rows = out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => "table_name" in row);
    console.log(
      JSON.stringify(
        {
          status: "ok",
          source: pgUrl ? "postgres" : "sqlite",
          s3_prefix: s3Prefix,
          duration_ms: Date.now() - started,
          tables: rows,
        },
        null,
        2
      )
    );
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
