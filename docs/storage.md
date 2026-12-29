# Foundry Storage, Caching & Compression Architecture

Foundry converges durable state, CI evidence, container images, build caches, and analytical tables onto **libSQL/SQLite** (application state) and **one RustFS server** with a **single `foundry` bucket** (plus an optional `foundry-mirror` bucket for the OCI pull-through mirror), tuned across three layers:

1. **OS / ZFS Storage Layer** (block `recordsize`, at-rest compression, and `-nosnap` separation)
2. **Object Store Layer** (prefix-isolated layout inside the single `foundry` bucket + hot/cold ILM lifecycle rules)
3. **Edge / Transport Layer** (Envoy Gateway `zstd`/`br`/`gzip` negotiation vs. presigned `SERVE_DIRECT` streaming)

> Upstream Foundry manifests (`docs/runbooks/k8s/base/`) remain strictly OS- and platform-agnostic (`storageClassName`, ingress hostnames, and OIDC issuers are left unset and patched only in downstream Kustomize overlays). All empirical measurements below are drawn from local Foundry benchmarks (`pnpm bench:cache`, `scripts/bench-s3-artifacts.mjs`) and anonymized production cluster observations.

---

## 1. Consolidated Storage Topology

### A. Application & Catalog State (`libSQL` / `SQLite`)

Foundry uses **libSQL / SQLite** for Forgejo application state and lightweight local catalogs, paired with **DuckDB `httpfs`** querying Parquet/JSON directly in RustFS.

> **Out of scope:** PostgreSQL and PostgreSQL-backed DuckLake catalogs are **not** officially supported by Foundry. Downstream Compose or cluster overlays may optionally configure PostgreSQL for their own workloads, but upstream Foundry assumes libSQL/SQLite + RustFS only.

### B. One RustFS Instance — Single `foundry` Bucket (+ Optional `foundry-mirror`)

All Forgejo assets, previews, caches, analytical tables, and Studio plans live as **prefixes inside the single `foundry` bucket** (see Section 2.5 for the full `pages/*` and `studio/*` prefix contract). The optional OCI pull-through registry mirror (`foundry-mirror`) is the only exception.

| Bucket / Prefix | Workload | Visibility | Retention / Lifecycle | Delivery Path |
| --- | --- | --- | --- | --- |
| `foundry/forgejo/` | Forgejo global object storage (LFS, attachments, archives, OCI packages under `forgejo/packages/`) | Private | Durable (snapshot-backed NVMe → `14d` cold HDD) | Proxied via Forgejo / Envoy |
| `foundry/pages/<owner>/<repo>/...` | Playwright evidence, HTML reports, HAR (`content: "omit"`), ATIF-v1.8 JSON, screenshots, artifact previews | Public under `pages/*` (OIDC-scoped writes per repo) | Durable (`site/`, `<ARTIFACT-ID>/`) or `14d` (`branch/`, `pr/`, `runs/`) | **Raw in RustFS + Envoy edge compression** (`SERVE_DIRECT=false`) |
| `foundry/studio/...` | Private Studio `plans/` (`projected` ATIF stubs) and per-repo Parquet `catalog/` indexes | **Private** (`studio/*` denied anonymous `GetObject`) | Mutable `plans/`; daily compacted `catalog/` | Direct DuckDB `httpfs` / Studio API |
| `foundry/lake/` | Date-partitioned Parquet (`dt=YYYY-MM-DD`) and ETL snapshots | Private | Durable (`30d` NVMe → cold HDD) | Direct DuckDB `httpfs` (`read_parquet`) |
| `foundry/cache/` | Ephemeral CI caches: `buildx/` (`type=s3` default) and `nix/` (signed Nix S3 binary cache) | Private | Ephemeral (`7d`–`14d` hot, `30d`–`90d` expiry) | Direct S3 (`use_path_style=true`, `compression=zstd`) |
| `foundry-mirror` *(optional)* | Multi-upstream OCI pull-through mirror (`registry:3.0.0`: `docker.io`, `ghcr.io`, `quay.io`, `gcr.io`, `registry.k8s.io`) | Private | Ephemeral (`5d` hot, `120d` expiry, `-nosnap`) | `REGISTRY_STORAGE_REDIRECT_DISABLE=true` (`proxy.ttl: 0`) |

> **RustFS `1.0.7` ILM Warmup Rule (Production Finding):** Always warm up a cold tier target with a single retried `PUT`/`DELETE` object and execute `rc ilm tier add` *before* `rc quota set` so RustFS does not return a one-time `503 SlowDown` to `rustfs-hot`'s non-retrying tier probe.

---

## 2. ZFS Dataset Separation & Measured Compression Ratios

Match each PVC's ZFS `recordsize`, compression algorithm, and snapshot policy to its I/O profile. **Never put ephemeral caches on snapshot-backed datasets** — periodic ZFS snapshots pin deleted/expired blocks and defeat ILM reclamation.

### A. Recommended ZFS StorageClass Matrix

| Logical PVC | ZFS `recordsize` | Media Tier | Snapshot Policy | ZFS Compression | Rationale |
| --- | ---: | --- | --- | --- | --- |
| `forgejo-data` | `128K` | NVMe | Snapshotted | `zstd` | Git packfiles, libSQL/SQLite state, small attachments. |
| `rustfs-data` (durable) | `1M` | NVMe | Snapshotted | `zstd` | Single `foundry` bucket (`forgejo/`, `pages/`, `studio/`, `lake/`); transparent at-rest compression for raw JSON/HAR/HTML. |
| `rustfs-hot-cache` | `1M` | NVMe | **`-nosnap`** | `off` (or `lz4` early-abort) | Optional `foundry-mirror` and ephemeral pre-compressed `zstd` OCI/NAR blobs. |
| `rustfs-cold-cache` | `1M` | HDD | **`-nosnap`** | `off` (or `lz4` early-abort) | Cold archival target for ILM-transitioned OCI/Buildx/Nix blobs. |

### B. Live Anonymized ZFS Observations (Production NVMe Pool)

Real `zfs list -o compression,recordsize,compressratio,used,logicalused` measurements from an active Linux workstation/cluster NVMe pool:

| Workload Dataset | ZFS Codec | `recordsize` | Observed Ratio | Logical → Physical | Storage Saved |
| --- | --- | ---: | ---: | ---: | ---: |
| Nix store (`/nix`) | `zstd` | `128K` | **`2.22×`** | `165 GiB → 86.4 GiB` | `78.6 GiB` (`47.6%`) |
| Rootless container storage | `zstd` | `128K` | **`2.17×–2.36×`** | `372 GiB → 213 GiB` | `159 GiB` (`42.7%`) |
| Containerd ZFS snapshots | `lz4` | `128K` | **`1.96×`** | `62.6 GiB → 35.5 GiB` | `27.1 GiB` (`43.3%`) |
| Developer build/eval cache | `zstd` | `128K` | **`2.37×`** | `83.6 GiB → 40.6 GiB` | `43.0 GiB` (`51.4%`) |
| Pre-compressed binary / model `-nosnap` PVC | `lz4` | `128K` | **`1.00×`** | `79.0 GiB → 78.9 GiB` | `0.1 GiB` (`0.1%`) |

**Takeaway:** Uncompressed text, code, Nix stores, and unpacked container rootfses achieve **`2.0×–2.4×`** transparent savings on ZFS `zstd`, whereas pre-compressed binary/OCI/model PVCs achieve **`1.00×`** — confirming that `foundry-mirror` and ephemeral cache datasets should use **`1M` records + `compression=off` (or `lz4` early-abort) on `-nosnap` datasets**.

### C. OpenZFS `2.4+` Fast Dedup Guidance
- **Leave `dedup=off` on `foundry-mirror`, cache datasets, and `forgejo-data`:** OCI layers and Nix NARs are already SHA-256 content-addressed at the application layer (and compressed `zstd` streams shift block boundaries on tiny edits, yielding `~1.00×–1.05×`), while random database writes thrash the DDT.
- **Only optional candidate:** Durable `rustfs-data` if storing repeated uncompressed evidence bundles (`1.50×–1.67×` simulated at `1M`/`128K` on repeated Playwright outputs) with `feature@fast_dedup` and a bounded `dedup_table_quota` — though canonical SHA-256 asset pointers and incremental Parquet achieve higher deduplication with zero DDT RAM overhead.

---

### D. Cross-repository artifact reuse

[Git LFS and RustFS transfer tests](runbooks/cross-repository-artifact-reuse.md) cover renames, one-byte edits and recovery after deleting the first repository. Forgejo reused an accessible LFS object across private repositories. The separate RustFS prototype used per-file SHA-256 keys and versioned manifests.

## 2.5. Single-Bucket `foundry` + Scoped `pages/*` & Private `studio/*` Prefix Contract

Foundry defaults to **one RustFS bucket (`foundry`)** with **no zipping and no app-layer text compression (`ASSET_COMPRESS_TEXT=none`)** in favor of ZFS `zstd` at rest and Envoy Gateway `zstd`/`br`/`gzip` on the wire. Instead of maintaining a separate `foundry-pages` bucket or standalone Pages RustFS instance, the Pages ingress (`HTTPRoute` + downstream OIDC/SSO `SecurityPolicy` + `BackendTrafficPolicy` compression) rewrites `https://pages.foundry.example.internal/<path>` directly to `rustfs:9000/foundry/pages/<path>`.

The bucket policy grants anonymous `s3:GetObject` **strictly on `arn:aws:s3:::foundry/pages/*`** — denying anonymous `s3:ListBucket` and keeping `studio/*` (plans and Parquet catalogs), `forgejo/`, `forgejo/packages/`, `cache/`, and `lake/` completely private (verified live in [e2e/tests/pages.spec.ts](../e2e/tests/pages.spec.ts)).

To avoid scanning unrelated repositories across a shared `foundry` bucket (no bucket-wide `s3://foundry/atif/**/*.atif.json` globs), all ATIF-v1.8 traces, projected plans, and compacted Parquet catalogs are scoped by `<owner>/<repo>` and monotonic `<ARTIFACT-ID>` ([`USC-0012`](usecases/USC-0012-monotonic-artifact-prefixes.md), [`USC-0023`](usecases/USC-0023-lineage-propagator-and-scoped-storage.md)):

| Prefix in Single Bucket `foundry` | Visibility & Write Boundary | CLI / Helper (`scripts/s3-assets.mjs`) | Envoy + OIDC Pages URL / Purpose | ILM / Retention |
| --- | --- | --- | --- | --- |
| `pages/<owner>/<repo>/site/` | Public under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | `--owner <o> --repo <r> --kind site <dir>` | `https://pages.foundry.example.internal/<o>/<r>/site/` | Durable (main / release publish) |
| `pages/<owner>/<repo>/branch/<name>/` | Public under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | `--owner <o> --repo <r> --kind branch --ref <name> <dir>` | `https://pages.foundry.example.internal/<o>/<r>/branch/<name>/` | Ephemeral (`14d` ILM expiry) |
| `pages/<owner>/<repo>/pr/<num>/` | Public under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | `--owner <o> --repo <r> --kind pr --ref <num> <dir>` | `https://pages.foundry.example.internal/<o>/<r>/pr/<num>/` | Ephemeral (`14d` ILM expiry or PR close) |
| `pages/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json` | Public under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | `--owner <o> --repo <r> --kind artifact --ref <ARTIFACT-ID> <dir>` | `https://pages.foundry.example.internal/<o>/<r>/<ARTIFACT-ID>/` — artifact-anchored ATIF traces, previews, and verified manifests (e.g. `PRD-0027`, `WSA-0043`, `MKT-0031`) | Durable (updated in place per artifact ID) |
| `pages/<owner>/<repo>/runs/<run_id>/*.atif.json` | Public under `pages/*`; OIDC-scoped to `pages/<owner>/<repo>/*` | `--owner <o> --repo <r> --kind runs --ref <id> <dir>` | `https://pages.foundry.example.internal/<o>/<r>/runs/<id>/` — ephemeral CI/eval run evidence | Evidence (`14d` NVMe → cold HDD) |
| `pages/tmp/<slug>/` | Public under `pages/*` | `--kind tmp --ref <slug> <dir>` | `https://pages.foundry.example.internal/tmp/<slug>/` | Quick scratch/demo space (`7d` ILM expiry, outside any repo/PR) |
| `studio/plans/<owner>/<repo>/<ARTIFACT-ID>/*.atif.json` | **Private** (`studio/*` denied anonymous `s3:GetObject`) | `resolveStudioPlanPrefix({ owner, repo, artifactId })` | Mutable `projected` `ATIF-v1.8` stubs (`steps: []`) and `lineage-graph-v1` drafts prior to `workflow_dispatch` | Mutable until materialized/dispatched |
| `studio/catalog/<owner>/<repo>/index.parquet` | **Private** (`studio/*` denied anonymous `s3:GetObject`) | `resolveStudioCatalogKey({ owner, repo })` | Per-repo compacted Parquet lineage index (1 row per `session_id` + causal edges) queried via DuckDB `httpfs` | Compacted daily; unioned with hot `*.atif.json` tail |

> **DuckDB Scoped Query Rule:** Never hardcode bucket-wide `s3://foundry/atif/**/*.atif.json` scans. Use the repo- and artifact-scoped macro helpers in [`docs/runbooks/duckdb/evals/45_atif_lineage.sql`](runbooks/duckdb/evals/45_atif_lineage.sql) (`atif_repo_glob`, `atif_artifact_glob`, `atif_runs_glob`, `atif_plan_glob`, `atif_catalog_path`) so DuckDB attaches only the selected `<owner>/<repo>` prefixes.

---

## Release identity and evidence

For [USC-0028](usecases/USC-0028-website-evidence-audit.md), use the same source commit across Astro static output, Cloudflare Workers and self-hosted workerd. Publish a public `/.well-known/release.json` containing the source SHA, build time and release ID. Keep credentials, raw traces and internal endpoints private.

| Target | Candidate | Verify after promotion |
| --- | --- | --- |
| Cloudflare | Record the version ID from `wrangler versions upload`. Probe the preview using `Cloudflare-Workers-Version-Overrides`. | After `wrangler versions deploy`, compare an unpinned response and `CF_VERSION_METADATA.id` with the recorded version. Check `DEPLOY_COMMIT_SHA` and `DEPLOYED_AT` against the release manifest. |
| Static S3 or workerd | Write immutable `releases/<sha>/` objects and `release.json` beneath the existing site prefix. Verify object digests before changing `current.json`. | Replace the pointer conditionally against its prior version. Check the public manifest. For workerd also compare `/_workerd/healthz` and collect `/_workerd/metrics`. Roll back by conditionally restoring the last verified pointer. |

Write uncompressed objects under the private RustFS prefix
`s3://foundry/studio/<owner>/<repo>/<release-id>/evidence/<stage>/<run-id>/<attempt>/`.
Use the release ID from the manifest, stage `ci`, `preview` or `release`, and positive decimal workflow run and attempt numbers. Use one path segment per identifier. Reject empty segments, separators and traversal. Never overwrite an earlier attempt or copy raw evidence to public `pages/`.

- `evidence-bundle.json` must validate against the [Draft 2020-12 schema](../schemas/web-evidence-bundle.schema.json). For this storage profile require `release.releaseId` and `release.workflowRunId` even though the portable schema allows omission. Match these fields, `repository` and `stage` to the prefix. Emit this file last, only when all required observations are available.
- `artifacts/` contains the files for that attempt. Use relative paths such as `artifacts/smoke.har`, `artifacts/screenshots/home.png`, `artifacts/video.webm`, `artifacts/coverage.json`, `artifacts/lighthouse.json`, `artifacts/surface.json`, `artifacts/provenance.intoto.jsonl` and `artifacts/atif.json`.
- Always retain `attempt.json`, including on failure. Its required keys are `verdict` (string, one of `pass`, `fail` or `incomplete`), `artifacts` (array of objects with required `path` and `mediaType` strings, nonnegative integer `bytes` and 64 lowercase hex `sha256`) and `skipped` (array of objects with nonempty string `check` and `reason`). Empty arrays are valid. A skipped required check prevents a pass. Never invent a measurement to satisfy the schema.

1. CI records build checks and provenance for the immutable output.
2. Preview records route checks, redacted HAR, screenshots, video, coverage and Lighthouse results where configured.
3. Release records deployed identity, surface metrics, the provenance verification result and the [ATIF receipt](../examples/atif/website-audit.atif.json). Retain each attempt separately.

## 3. Compression & Delivery Path Evaluation (Measured Data)

### A. Live Local RustFS Benchmark (`pnpm bench:cache`)

Measured via [scripts/bench-cache-compression.mjs](../scripts/bench-cache-compression.mjs) against local RustFS (`127.0.0.1:9000`, `foundry-cache` bucket), including SigV4 presigned URL GET verification (`SERVE_DIRECT=true` simulation):

| Workload | Codec | Wire Ratio | Compress | Decompress | RustFS PUT | Total Write (Compress + PUT) | Presigned GET (`HTTP 200`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | **`raw`** *(ZFS at rest)* | `1.00×` | `0.0 ms` | `0.0 ms` | `38.6 ms` | **`38.6 ms`** (**`1.81×` faster** than `gzip-6`) | `15.2 ms` (`Content-Encoding: none`) |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `gzip-6` | `3.34×` | `55.2 ms` (`37.5 MB/s`) | `10.6 ms` (`196.1 MB/s`) | `14.6 ms` | `69.8 ms` | `4.6 ms` |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `zstd-1` | `41.89×` | `10.0 ms` (`206.2 MB/s`) | `3.8 ms` (`544.0 MB/s`) | `7.6 ms` | `17.6 ms` | `1.5 ms` |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `zstd-3` | `63.07×` | `6.3 ms` (`328.6 MB/s`) | `5.0 ms` (`416.0 MB/s`) | `8.2 ms` | `14.5 ms` | `1.2 ms` |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `raw` | `1.00×` | `0.0 ms` | `0.0 ms` | `63.2 ms` | `63.2 ms` | `29.9 ms` |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `gzip-6` | `1.96×` | `189.4 ms` (`40.3 MB/s`) | `32.6 ms` (`233.8 MB/s`) | `47.0 ms` | `236.4 ms` | `11.0 ms` |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-1`** | **`3.25×`** | **`9.4 ms` (`815.7 MB/s`)** | **`7.0 ms` (`1,093.4 MB/s`)** | **`25.7 ms`** | **`35.1 ms`** (**`6.7×` faster** than `gzip-6`) | **`6.9 ms`** (**`4.3×` faster** than `raw`) |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-3`** | **`3.28×`** | **`14.9 ms` (`513.1 MB/s`)** | **`6.7 ms` (`1,142.4 MB/s`)** | **`25.9 ms`** | **`40.8 ms`** (**`5.8×` faster** than `gzip-6`) | **`7.2 ms`** (**`4.2×` faster** than `raw`) |

### B. Playwright HAR Size Reduction & DuckDB `httpfs` Queryability (`scripts/bench-s3-artifacts.mjs`)

- Switching Playwright `recordHar` from embedded bodies to `{ mode: "minimal", content: "omit" }` shrunk a single Forgejo `network.har` **78×** (`4.7 MB → 60 KB`) and a full multi-test text corpus **76×** (`24.0 MB → 314 KB`).
- Storing text artifacts raw (`ASSET_COMPRESS_TEXT=none`) lets DuckDB `v1.5.4` `httpfs` query `s3://foundry-pages/.../*.har` and `*.atif.json` with **zero compression flags** in **`102 ms`**, while pre-gzipping breaks plain `read_json_auto(...)` unless `compression='gzip'` is passed on every query.

### C. Envoy Gateway Edge Compression Probe (Live Production Finding)

A live `curl` probe against an Envoy-fronted Forgejo HTML page (`76,854 B`) across `Accept-Encoding: identity`, `gzip`, `br`, and `zstd` revealed:

| `Accept-Encoding` | HTTP Status | `Content-Encoding` | Wire Bytes | TTFB | Total |
| --- | ---: | --- | ---: | ---: | ---: |
| `identity` | `200` | *(none)* | `76,854 B` | `32.5 ms` | `37.7 ms` |
| `gzip` | `200` | *(none)* | `76,852 B` | `17.8 ms` | `20.9 ms` |
| `br` | `200` | *(none)* | `76,852 B` | `18.4 ms` | `21.7 ms` |
| `zstd` | `200` | *(none)* | `76,852 B` | `16.8 ms` | `19.8 ms` |

**Critical Operational Finding:** Envoy Gateway does **not** compress HTTP responses by default — without an explicit `BackendTrafficPolicy` `compression` filter on the Forgejo and `foundry-pages` `HTTPRoute`s, HTML/JSON/HAR traffic crosses WireGuard/Headscale L3 VPNs completely uncompressed. Downstream overlays **MUST** attach a `BackendTrafficPolicy` enabling `zstd`, `brotli`, and `gzip` for text MIME types (`text/*`, `application/json`, `application/javascript`, `image/svg+xml`) while skipping already-compressed binary MIME types (`application/octet-stream`, `application/zstd`, `image/png`, `video/webm`).

### D. Path Negotiation Decision Matrix

| Object Class | In-Bucket Format | ZFS Dataset | Envoy / Presigned Path |
| --- | --- | --- | --- |
| **Forgejo Artifacts, HAR, ATIF, HTML** (`foundry-pages`) | **Raw** (`ASSET_COMPRESS_TEXT=none`) | `1M`, `zstd`, snapshotted | **`SERVE_DIRECT=false`** → Envoy Gateway `BackendTrafficPolicy` negotiates `zstd`/`br`/`gzip` on the way out; DuckDB reads raw directly. |
| **OCI Images & Buildx `type=s3` Cache** (`foundry-registry`, `foundry-cache/buildx`) | **Pre-compressed `zstd`** (`compression=zstd,oci-mediatypes=true,force-compression=true`) | `1M`, `off`, **`-nosnap`** | **`SERVE_DIRECT=true`** on direct cluster networks (`6.9–7.2 ms` presigned RustFS stream, zero Forgejo/Envoy CPU); `false` when RustFS is private behind Envoy. |
| **Nix Binary Cache** (`foundry-cache/nix`) | **Pre-compressed `.nar.zst`** (`compression=zstd&write-nar-listing=1&ls-compression=zstd`) | `1M`, `off`, **`-nosnap`** | Direct HTTPS/S3 GET (`nix-cache-info` verified live at `15.6 ms` TTFB, `HTTP/2 200`); Envoy skips re-compressing `application/octet-stream`. |

---

## 4. Consolidated OCI Distribution & Buildx `type=s3` Default

### A. 3-Layer OCI Stack (Zero Storage Sprawl)
1. **Node-to-Node P2P (Spegel DaemonSet):** Shares warm container layers between sibling Kubernetes nodes over cluster LAN/VPN with zero RustFS traffic.
   - *Containerd `2.4.1` regression rule:* Configure `snapshotter = "zfs"`, retained compressed content, and registry mirror paths under the v4 `io.containerd.cri.v1.images` table (legacy v2 CRI tables can silently fall back to `overlayfs`).
2. **Pull-Through Mirror (`registry:3.0.0` → `foundry-mirror`):** Proxies `docker.io`, `ghcr.io`, `quay.io`, `gcr.io`, and `registry.k8s.io` into RustFS (`5d` hot → `120d` cold expiry). Locally enabled via `docker compose -f compose/compose.yaml --profile mirror up -d`.
3. **First-Party Registry (Forgejo OCI → `foundry-registry`):** Isolates org packages and release images from Git/LFS (`foundry`).

### B. Why `type=gha` Breaks on Forgejo Actions & Why `type=s3` Is the Default
- **v1 sunset vs. Twirp v2 mismatch:** BuildKit `>= v0.20` / Buildx `>= v0.21` (`docker/build-push-action@v6+`) require GitHub's Cache Service v2 (`ACTIONS_RESULTS_URL` + Twirp SAS). Forgejo's runner cache server implements legacy v1 (`ACTIONS_CACHE_URL`) and stores blobs on runner-local disk (`0%` hit rate across ephemeral K8s runner pods).
- **Foundry default:** `compose/bootstrap.mjs` exports `BUILDX_CACHE_DRIVER=s3`, `BUILDX_CACHE_FROM`, and `BUILDX_CACHE_TO` targeting `foundry/cache/buildx` (`use_path_style=true,mode=max,compression=uncompressed` — zero client compression CPU on LAN/cluster writes, letting ZFS `zstd` compress transparently on RustFS; opt into `compression=zstd` only for WAN builders). Use `type=registry` (`foundry/forgejo/packages/`) only when a job cannot hold S3 credentials and must authenticate solely via `FORGEJO_TOKEN`. Both require `driver: docker-container` or `kubernetes`.

---

## 5. Nix Binary Cache & Attic Evolution (Anonymized Fleet Eval)

Multi-week operational evaluation comparing host peer caches (`:5000`), shared-daemon PVCs, Attic, and direct RustFS S3 binary caching:

1. **Direct RustFS S3 (`Tier 0`) is the simplest reliable baseline:** Replacing peer caches and shared-daemon Nix PVCs (retired due to cross-job store contention) with a signed RustFS bucket (`100 GiB` `nvme-nosnap` hot → `14d` ILM cold, anonymous object-read only, no bucket listing) eliminated daemon maintenance while serving all fleet hosts.
2. **Strict CI credential boundary:** Disposable Kata/microVM PR jobs run with private scratch stores and never receive signing keys or S3 write tokens; only protected `main` publish jobs sign and push closures.
3. **Real closure verification gate:** Reaching `/nix-cache-info` (`HTTP 200`) does not prove cache readiness — verify by running `nix copy --from` on a real published closure into a fresh local store trusting *only* the committed cache public key.
4. **Attic (`Tier 1`, Same 2 Primitives):** Layer Attic on Foundry's existing PostgreSQL (`attic` DB) + RustFS (`foundry-cache` bucket) only when you need content-defined NAR chunk deduplication across high-churn flake rebuilds, automatic LRU GC, or scoped JWT push tokens for untrusted CI jobs.

---

## 6. Reproducing These Benchmarks

```bash
# 1. Start local RustFS + Forgejo and export BUILDX_CACHE_* + bucket vars
pnpm bootstrap

# 2. Benchmark raw vs gzip-6 vs zstd-1 vs zstd-3 + SigV4 presigned GET on RustFS
pnpm bench:cache

# 3. Benchmark Playwright HAR/ATIF upload modes + DuckDB httpfs query latency
node scripts/bench-s3-artifacts.mjs

# 4. Probe Envoy edge compression on any deployed HTTPRoute
for enc in identity gzip br zstd; do
  curl -sS -o /dev/null -H "Accept-Encoding: $enc" \
    -w "enc=$enc http=%{http_code} ce=%header{content-encoding} bytes=%{size_download} total=%{time_total}s\n" \
    "https://forgejo.foundry.example.internal/explore/repos"
done
```

---

## 7. Before / After Downstream Migration Measurement Protocol

When cutting a downstream cluster overlay over to Foundry's RustFS buckets, Envoy Gateway `BackendTrafficPolicy` compression, Buildx `type=s3` cache, and `-nosnap` ZFS datasets, capture a paired JSON snapshot **immediately before** and **immediately after** rollout using [scripts/measure-migration-baseline.mjs](../scripts/measure-migration-baseline.mjs) (`pnpm bench:baseline`):

```bash
# 1. BEFORE rollout (saves .local/baseline-before.json)
pnpm bench:baseline -- --phase before \
  --http-url https://forgejo.foundry.example.internal/explore/repos \
  --oci-url  https://forgejo.foundry.example.internal/v2/ \
  --nix-url  https://s3.foundry.example.internal/foundry-cache/nix/nix-cache-info \
  --include-zfs \
  --out .local/baseline-before.json

# 2. AFTER rollout (saves .local/baseline-after.json and prints the Markdown delta table)
pnpm bench:baseline -- --phase after \
  --http-url https://forgejo.foundry.example.internal/explore/repos \
  --oci-url  https://forgejo.foundry.example.internal/v2/ \
  --nix-url  https://s3.foundry.example.internal/foundry-cache/nix/nix-cache-info \
  --include-zfs \
  --out .local/baseline-after.json \
  --compare .local/baseline-before.json
```

Pair the `pnpm bench:baseline` delta table with a 7-day before/after `repo_action_runs(...)` DuckDB query ([docs/runbooks/duckdb/evals/30_ops.sql](runbooks/duckdb/evals/30_ops.sql)) to verify:
1. **Wire bytes & `Content-Encoding`:** Forgejo/`foundry-pages` HTML/HAR responses drop from uncompressed (`content_encoding: none`) to `zstd`/`br` (`~70–85%` fewer bytes over L3 VPNs).
2. **CI build duration (`avg_run_s`, `p95_run_s`):** Buildx `type=s3` + Nix S3 cache hits reduce median CI job duration without `type=gha` v1/v2 failures.
3. **ZFS reclamation:** `-nosnap` cache datasets release space immediately after ILM expiry instead of pinning deleted blocks in snapshots.
4. **Disk writes / NVMe TBW:** Track `sum by (instance, device) (increase(node_disk_written_bytes_total{device=~"nvme.*"}[24h]))` and `container_fs_writes_bytes_total` before/after switching multi-stage DAGs to Foundry's single-asset `{ url, sha256 }` pointer chain (eliminating `k×` per-stage LFS/artifact re-writes), `recordHar: { content: "omit" }` (`78×` fewer HAR bytes), and `8K` `postgres-data` ZFS `recordsize`.
5. **Porting legacy zipped/gzipped run assets:** Use `pnpm assets:port -- --owner <o> --repo <r> --run-id <id> --src <dir> --zfs-dataset <ds>` ([scripts/port-run-assets.mjs](../scripts/port-run-assets.mjs)) to uncompress legacy `.zip`/`.gz`/`.tar.gz` artifacts first, upload them raw to `foundry/pages/<o>/<r>/runs/<id>/`, and record before/after ZFS block `compressratio` & `used` bytes.
6. **Standardized Grafana Dashboard:** Import [docs/runbooks/grafana/foundry-observability-dashboard.json](../docs/runbooks/grafana/foundry-observability-dashboard.json) (`foundry-observability-v1`) to track runner RAM/CPU right-sizing, NVMe TBW, Envoy compression filter bytes, Spegel hit rate, and AI Gateway economics in one view.

