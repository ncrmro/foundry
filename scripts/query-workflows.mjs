#!/usr/bin/env node
/**
 * Query Foundry ATIF-v1.8 & eval-dag-v1 JSON workflows via DuckDB and DuckLake.
 *
 * Works over:
 *   - Built-in example workflows (`examples/atif/*.{atif,dag}.json`)
 *   - Playwright E2E evidence bundles (`e2e/evidence/**\/*{atif,dag}*.json`)
 *   - Optional DuckLake catalog materialization (`--ducklake <dir>`) writing
 *     time-travel Parquet tables readable by both server-side DuckDB and browser DuckDB-WASM.
 *
 * Usage:
 *   pnpm query:workflows
 *   pnpm query:workflows -- --sql "SELECT * FROM workflow_dags('examples/atif/*.dag.json');"
 *   pnpm query:workflows -- --ducklake /tmp/foundry-lake
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SQL_FILE = path.join(REPO_ROOT, "docs/runbooks/duckdb/evals/40_workflows.sql");

function parseArgs(argv) {
  const args = {
    atifGlob: path.join(REPO_ROOT, "examples/atif/*.atif.json"),
    dagGlob: path.join(REPO_ROOT, "examples/atif/*.dag.json"),
    ducklakeDir: null,
    sql: null,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--atif" && argv[i + 1]) args.atifGlob = argv[++i];
    else if (argv[i] === "--dag" && argv[i + 1]) args.dagGlob = argv[++i];
    else if (argv[i] === "--ducklake" && argv[i + 1]) args.ducklakeDir = path.resolve(argv[++i]);
    else if (argv[i] === "--sql" && argv[i + 1]) args.sql = argv[++i];
  }
  return args;
}

function runDuckDB(sql) {
  return execFileSync("duckdb", ["-dark-mode", "-jsonlines", ":memory:"], {
    input: sql,
    encoding: "utf-8",
    cwd: REPO_ROOT,
  }).trim();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const statements = [`.read ${SQL_FILE}`];

  if (opts.ducklakeDir) {
    fs.mkdirSync(opts.ducklakeDir, { recursive: true });
    const catalogPath = path.join(opts.ducklakeDir, "foundry.ducklake");
    const dataPath = path.join(opts.ducklakeDir, "data");
    fs.mkdirSync(dataPath, { recursive: true });
    statements.push(
      "LOAD ducklake;",
      `ATTACH 'ducklake:${catalogPath}' AS lake (DATA_PATH '${dataPath}');`,
      `CREATE OR REPLACE TABLE lake.workflow_ledger AS SELECT * FROM workflow_ledger('${opts.atifGlob}');`,
      `CREATE OR REPLACE TABLE lake.workflow_steps AS SELECT * FROM workflow_steps('${opts.atifGlob}');`,
      `CREATE OR REPLACE TABLE lake.workflow_stages AS SELECT * FROM workflow_dags('${opts.dagGlob}');`
    );
  }

  if (opts.sql) {
    statements.push(opts.sql);
  } else if (opts.ducklakeDir) {
    statements.push(
      "SELECT 'workflow_ledger' AS table_name, COUNT(*) AS rows FROM lake.workflow_ledger UNION ALL " +
        "SELECT 'workflow_steps', COUNT(*) FROM lake.workflow_steps UNION ALL " +
        "SELECT 'workflow_stages', COUNT(*) FROM lake.workflow_stages;",
      "SELECT snapshot_id, snapshot_time FROM ducklake_snapshots('lake') ORDER BY snapshot_id DESC LIMIT 3;"
    );
  } else {
    statements.push(
      `SELECT * FROM workflow_ledger('${opts.atifGlob}');`,
      `SELECT eval_id, issue, COUNT(*) AS stages FROM workflow_dags('${opts.dagGlob}') GROUP BY 1, 2 ORDER BY 1;`
    );
  }

  const out = runDuckDB(statements.join("\n"));
  const rows = out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });

  console.log(
    JSON.stringify(
      {
        status: "ok",
        ducklake: opts.ducklakeDir || null,
        atif_glob: opts.atifGlob,
        dag_glob: opts.dagGlob,
        rows,
      },
      null,
      2
    )
  );
}

main();
