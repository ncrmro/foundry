# 2026-12-23 — RustFS Storage, HAR/ATIF Benchmarking, DuckDB Lake Sync & ZFS Contract

## Summary

Landed and verified Foundry's end-to-end object storage, evidence compression, analytical lakehouse sync, and multi-model Playwright evaluation pipeline across PRs `#2`, `#5`, `#6`, and `#7`:

- **PR #2 (`feat(evals)`):** Added Playwright-native multi-model evaluation projects for benchmarks B1, B2, and B3 (`pnpm test:e2e:evals`), emitting structured `ATIF-v1.8` trajectories and browser evidence bundles.
- **PR #5 (`feat(examples)`):** Added the daily database → DuckDB → RustFS Parquet sync job (`examples/daily-duckdb-sync/sync.mjs` and `daily-sync-cronjob.yaml`), exporting Forgejo operational tables into date-partitioned Parquet under `s3://foundry-lake/forgejo/dt=YYYY-MM-DD/`.
- **PR #6 (`feat(storage)`):** Parameterized S3 text compression (`ASSET_COMPRESS_TEXT`), Parquet tuning (`PARQUET_COMPRESSION`, `PARQUET_ROW_GROUP_SIZE`), and TLS (`RUSTFS_USE_SSL`), and added a live RustFS + DuckDB `httpfs` artifact benchmark (`scripts/bench-s3-artifacts.mjs`).
- **PR #7 (`fix(e2e)`):** Switched default Playwright HAR recording in `e2e/src/fixtures.ts` to `recordHar: { mode: "minimal", content: "omit" }`, eliminating Base64-embedded response payloads and shrinking HAR artifacts by 78×.

---

## 1. Minimal RustFS Bucket Layout

Foundry standardizes on a single S3-compatible RustFS primitive (`scripts/s3-assets.mjs`) with clear bucket boundaries:

| Bucket | Access Policy | Purpose |
| --- | --- | --- |
| `foundry` | Private | Forgejo global object storage (LFS, attachments, packages, Actions artifacts/logs) |
| `foundry-pages` | Public-read (or OIDC-gated via ingress) | Browser-renderable static HTML reports, Playwright evidence, `ATIF-v1.8` JSON, `network.har`, and Lighthouse JSON/HTML |
| `foundry-lake` | Private | Date-partitioned Apache Parquet snapshots (`forgejo/dt=YYYY-MM-DD/*.parquet`) and DuckLake data files |

---

## 2. Playwright HAR Optimization (`content: "omit"`)

Switching `e2e/src/fixtures.ts` to `recordHar: { path: harPath, mode: "minimal", content: "omit" }` retains full request/response URLs, status codes, headers, and timing breakdowns (including TTFB `timings.wait`) while omitting redundant Base64 static asset bodies:

| Artifact Scope | Before (`content: "embed"`) | After (`mode: "minimal", content: "omit"`) | Reduction |
| --- | ---: | ---: | ---: |
| Single Forgejo `network.har` | `4.7 MB` | `60 KB` | **78× smaller** |
| 16-file text corpus (HAR + ATIF JSON) | `24.0 MB` | `314 KB` | **76× smaller** |
| Full 54-file evidence bundle (text + PNG/WebM/trace.zip) | `30.3 MB` | `4.67 MB` | **84.6% smaller** (93.3% already-compressed media) |

---

## 3. Live RustFS + DuckDB `v1.5.4` `httpfs` Benchmark (`scripts/bench-s3-artifacts.mjs`)

Measured live against local RustFS and DuckDB `v1.5.4` (`httpfs`) across the real 54-file Playwright/ATIF corpus (256 HAR entries + ATIF-v1.8 JSON documents + PNG/WebM/trace media):

| Mode | Upload Time | Wire Size Impact | DuckDB Direct SQL (`httpfs`) | Browser Direct HTML Render | Notes |
| --- | ---: | --- | --- | :---: | --- |
| **`raw_for_zfs`** (`ASSET_COMPRESS_TEXT=none`, **default**) | `480 ms` | Baseline (`0%` app-layer overhead) | **`102 ms`** (plain `read_json_auto(...)`) | Yes | Zero double-compression on ZFS `zstd` datasets; works out of the box with DuckDB `httpfs`; ingress gateway handles on-the-fly HTTP compression for remote browsers |
| **`selective_gzip`** (`ASSET_COMPRESS_TEXT=gzip`) | `469 ms` | `-6.1%` total after `content: "omit"` (`-58.2%` on large un-omitted text) | **`107 ms`** (requires `compression='gzip'`) | Yes (`Content-Encoding: gzip`) | DuckDB `httpfs` does **not** sniff HTTP `Content-Encoding: gzip`, so callers must explicitly pass `compression='gzip'` to `read_json_auto(...)` |
| **`single_tar_gz`** (traditional archive) | — | Single tarball | **Broken** (requires full download + untar) | **No** | Incompatible with direct browser preview and direct S3 SQL |

**Recommendation:** Keep `ASSET_COMPRESS_TEXT=none` (`raw_for_zfs`) as the default on ZFS `zstd` deployments. Let ZFS handle at-rest block compression and let the ingress gateway (Envoy Gateway) apply on-the-fly `zstd`/`brotli`/`gzip` for remote clients.

---

## 4. Daily Database → DuckDB → RustFS Parquet Sync

Verified live in **`418 ms`** via `examples/daily-duckdb-sync/sync.mjs` (`pnpm sync:duckdb`) across all four core Forgejo tables (`action_run`, `issue`, `release`, `repository`):

- **Sources:** Reads either a local SQLite snapshot (`FORGEJO__database__DB_TYPE=sqlite3`) or a read-only Postgres connection (`DATABASE_URL=postgres://...`).
- **Sink:** Writes `s3://foundry-lake/forgejo/dt=YYYY-MM-DD/<table>.parquet` and reads back exact row counts over `httpfs` to verify the snapshot.
- **Tunable parameters:**
  - `PARQUET_COMPRESSION` (default: `zstd`) — Parquet column compression codec.
  - `PARQUET_ROW_GROUP_SIZE` (default: `122880`) — row group size tuned for analytical scans.
  - `RUSTFS_USE_SSL` (default: auto-detected from `https://` endpoint or explicit `true`/`false`) — controls TLS in DuckDB `CREATE SECRET ... TYPE S3`.

---

## 5. Downstream Integration Contract

See [docs/usecases.md](../usecases.md#7-downstream-os--services-integration-contract) for the full downstream OS/storage (ZFS PVC separation), ingress/service (Envoy Gateway compression, OIDC, iframe `frame-ancestors`), and 2-primitive production stack (`One Postgres + One RustFS`) contract, and [docs/runbook.md](../runbook.md#6-direct-rustfs-analytics-with-duckdb-httpfs-har-atif-v18--parquet) for copy-paste DuckDB `httpfs` queries.
