# 2026-12-23T03:26:00Z — Anonymized Downstream Fleet Migration Audit (Pre-Cutover Baseline & Post-Foundry Targets)

This changelog records a read-only pre-migration audit of a production Kubernetes fleet prior to cutting over to Foundry's consolidated storage, caching, Envoy edge-compression, and Actions runner architecture, paired with verified local/staging post-migration measurements and the exact post-cutover verification commands (`pnpm bench:baseline`).

All hostnames, cluster names, and domains are anonymized.

---

## 1. Executive Summary: Why Migrate to Foundry's Consolidated Architecture

| Optimization Dimension | Pre-Migration (Audited Fleet) | Post-Migration (Foundry Target / Verified) | Measured / Projected Impact |
| --- | --- | --- | --- |
| **CI Object-Store Pods (RustFS)** | **8 dedicated CI RustFS pods** (4 hot/cold pairs: Forgejo, Pages, OCI mirror, Nix cache — 11 total cluster-wide) | **2 consolidated CI RustFS pods** (1 hot/cold pair, single bucket `foundry` + prefix-scoped ILM) | **−75% CI object-store pods** (`−6` daemons); frees `~600 mCPU` / `~2.3 GiB` RAM requests (`~10 CPU` / `~22 GiB` limits) |
| **Block Storage / ZFS Efficiency** | Fragmented PVCs (`128 GiB + 1 TiB` Forgejo snapshotted; `100 GiB + 500 GiB` OCI mirror `-nosnap`; `100 GiB + 500 GiB` Nix `-nosnap`); `lz4` on `1.00×` binary PVCs | Unified `1M` `zstd` snapshotted pool for durable evidence + `1M` `compression=off` `-nosnap` pool for caches (`5d/7d/14d` ILM) | Eliminates double-compression CPU on OCI/NAR writes (**`6.7×` faster** `zstd-1` vs `gzip-6`), unifies stranded PVC headroom, guarantees immediate ILM block reclamation |
| **Envoy Gateway Edge Compression** | **0** `BackendTrafficPolicy` compression rules cluster-wide; Forgejo HTML (`76,854 B`) sent uncompressed (`content_encoding: none`) across L3 VPNs | Envoy `BackendTrafficPolicy` (`zstd`/`br`/`gzip`) on text MIME types; raw objects in RustFS (`ASSET_COMPRESS_TEXT=none`) | **~70–85% fewer wire bytes** over L3 VPNs + **`1.81×` faster** client uploads (`38.6 ms` vs `69.8 ms`) + **`102 ms`** zero-flag DuckDB `httpfs` queries |
| **Actions Artifacts & HAR Bloat** | Embedded HAR bodies (`4.7 MB`/HAR, `24.0 MB`/suite) zipped into Forgejo private storage | `recordHar: { mode: "minimal", content: "omit" }` + raw `foundry-pages` prefix (`<owner>/<repo>/runs/<id>/`) | **78× smaller HARs** (`4.7 MB → 60 KB`), zero zip/unzip CPU, simultaneous browser/iframe + DuckDB access |
| **Buildx & Nix CI Caching** | `type=gha` broken on Forgejo Actions (Cache v1 sunset vs Twirp v2); runner-local disk cache (`0%` hit rate on ephemeral Kata/K8s pods) | `type=s3` default (`foundry-cache/buildx`, `zstd`, `6.9 ms` presigned GET) + signed Nix S3 store (`16.6 ms` TTFB) + Spegel P2P | Restores cross-runner build caching on ephemeral Kata/K8s pods; **`4.3×` faster** presigned GET (`6.9 ms` vs `29.9 ms` raw) |
| **Agent Eval / Review Cost & Latency** | Frontier models invoked uniformly for routing and single-image visual checks | Tiered routing: `$0` local 4B/8B models for B4 (`1.08 s`) & B5 (`15.9 s`) at `100%` TPR / `0%` FPR; frontier reserved for B6 multi-image panels | **$0 marginal inference cost** on deterministic dispatch & single-image visual gates |

---

## 2. Pre-Migration Audited Baseline (Captured `2026-12-23T03:08:43Z`)

### A. Live Edge, Registry & Cache Probe (`pnpm bench:baseline -- --phase before`)

| Probe | HTTP Status | `Content-Encoding` | Wire Bytes | TTFB | Total | Finding |
| --- | ---: | --- | ---: | ---: | ---: | --- |
| Forgejo HTML (`Accept-Encoding: identity`) | `200` | `none` | `76,854 B` | `45.0 ms` | `61.2 ms` | Baseline uncompressed response |
| Forgejo HTML (`Accept-Encoding: gzip`) | `200` | **`none`** | `76,852 B` | `16.4 ms` | `19.7 ms` | **Gap:** Envoy `BackendTrafficPolicy` compression absent |
| Forgejo HTML (`Accept-Encoding: br`) | `200` | **`none`** | `76,852 B` | `16.6 ms` | `19.4 ms` | **Gap:** Brotli requested, raw HTML returned |
| Forgejo HTML (`Accept-Encoding: zstd`) | `200` | **`none`** | `76,852 B` | `15.9 ms` | `19.9 ms` | **Gap:** Zstd requested, raw HTML returned |
| Forgejo OCI Registry (`/v2/`) | `401` | `none` | `50 B` | `17.1 ms` | `17.2 ms` | Healthy Bearer challenge (`registry/2.0`) |
| Nix Binary Cache (`nix-cache-info`) | `200` | `none` | `51 B` | `16.6 ms` | `16.6 ms` | Healthy RustFS S3-backed Nix store |

### B. Audited Object-Store & PVC Footprint (Pre-Migration)

| Workload Namespace | RustFS Pods | Hot PVC | Cold PVC | Resource Requests / Limits (per pair) |
| --- | ---: | --- | --- | --- |
| Forgejo | 2 (hot + cold) | `128 GiB` (`nvme`, snapshotted) | `1 TiB` (`hdd`, snapshotted) | `200m` / `768Mi` req; `4 CPU` / `6Gi` lim |
| OCI Pull-Through Mirror (`5` upstreams) | 2 (hot + cold) | `100 GiB` (`nvme-nosnap`) | `500 GiB` (`hdd-nosnap`) | `200m` / `768Mi` req; `3 CPU` / `6Gi` lim + `5×` `registry:3` (`250m` / `480Mi` req) |
| Nix Binary Cache | 2 (hot + cold) | `100 GiB` (`nvme-nosnap`) | `500 GiB` (`hdd-nosnap`) | `200m` / `768Mi` req; `3 CPU` / `10Gi` lim |
| Static / Agent Pages | 2 (hot + cold) | `nvme-nosnap` | `hdd-nosnap` | `200m` / `768Mi` req; `4 CPU` / `6Gi` lim |
| **Total CI / Factory RustFS Footprint** | **8 pods** | **> 328 GiB NVMe** | **> 2.0 TiB HDD** | **`~800m` / `~3.1Gi` req; `~14 CPU` / `~28Gi` lim** |

### C. Live ZFS Compression Observations (`268` Datasets Audited)

- Uncompressed text/code/Nix/container datasets on `zstd` (`128K`): **`2.17×–2.37×`** (e.g., Nix store `165 GiB → 86.4 GiB`, `47.6%` saved; container storage `372 GiB → 213 GiB`, `42.7%` saved).
- Pre-compressed binary/model `-nosnap` PVC on `lz4` (`128K`): **`1.00×`** (`79.0 GiB → 78.9 GiB`, `0.1%` saved) — proving binary/OCI/NAR cache datasets waste CPU if ZFS compression is left enabled.

---

## 3. Post-Migration Target Architecture & Verified Benchmarks

1. **Single Consolidated RustFS Hot/Cold Pair (`deploy/k8s/components/rustfs/`):**
   - Consolidates Forgejo, Pages (`pages/<owner>/<repo>/{site,branch,pr,runs}/` + `pages/tmp/<slug>/`), OCI mirror, Buildx `type=s3`, and Nix cache onto one hot/cold pair (`2` pods instead of `8`) with prefix-scoped `s3:GetObject` strictly on `pages/*` and downstream OIDC + Envoy Gateway routing.
2. **Codec & Delivery Split (`pnpm bench:cache` verified):**
   - **Text/HAR/ATIF (`foundry-pages`):** Raw in RustFS (`38.6 ms` PUT, **`1.81×` faster** than client `gzip-6`), ZFS `zstd` at rest, Envoy `BackendTrafficPolicy` `zstd`/`br`/`gzip` on the way out.
   - **OCI Layers & Nix NARs (`cache/buildx`, `cache/nix`, `forgejo/packages`):** Pre-compressed `zstd-1` (`815.7 MB/s` compress, `1,093.4 MB/s` decompress, **`6.7×` faster** total write than `gzip-6`), stored on `1M` `compression=off` `-nosnap` ZFS, served via `SERVE_DIRECT=true` presigned URLs (`6.9 ms` GET vs `29.9 ms` raw) on direct cluster networks.
3. **Actions Runner Right-Sizing & Cache Hit Rate:**
   - Replace broken `type=gha` with `type=s3` (`foundry-cache/buildx`, `compression=zstd`), combine with Spegel P2P (`containerd` v4 explicit `zfs` snapshotter) and `recordHar: { mode: "minimal", content: "omit" }`.

---

## 4. Post-Cutover Verification Protocol (Recording the "After" Snapshot)

Immediately after applying the Foundry overlay to the downstream cluster, capture the paired post-migration delta:

```bash
# 1. Compare live HTTP compression, OCI /v2/, Nix cache TTFB, and ZFS datasets against the saved pre-migration JSON
pnpm bench:baseline -- --phase after \
  --http-url https://forgejo.foundry.example.internal/explore/repos \
  --oci-url  https://forgejo.foundry.example.internal/v2/ \
  --nix-url  https://s3.foundry.example.internal/foundry-cache/nix/nix-cache-info \
  --include-zfs \
  --out .local/migration-after.json \
  --compare .local/migration-before.json

# 2. Verify 7-day pre/post Forgejo Actions success rate, wait time, and run duration in DuckDB
duckdb :memory: <<'SQL'
.read docs/runbooks/duckdb/evals/00_init.sql
.read docs/runbooks/duckdb/evals/30_ops.sql
SELECT * FROM repo_action_runs('2026-12-23');
SQL

# 3. Verify Foundry Pages anonymous render, 403 bucket-list denial, and iframe embedding
PAGES_BASE_URL=https://pages.foundry.example.internal \
  pnpm --filter @foundry/e2e exec playwright test --project=chromium tests/pages.spec.ts

# 4. Port legacy zipped/gzipped run assets by UNCOMPRESSING first to measure ZFS block ratios
pnpm assets:port -- --owner org --repo app --run-id legacy-001 \
  --src ./legacy-artifacts/ --zfs-dataset rpool/rustfs-data
```

### Standardized Grafana Dashboard & Declarative Repo Cleanup
- **Dashboard:** Import [`deploy/k8s/dashboards/foundry-observability-dashboard.json`](../../deploy/k8s/dashboards/foundry-observability-dashboard.json) (`uid: foundry-observability-v1`) to continuously track real `ubuntu-slim` / Kata working-set RAM & CPU vs. requests, NVMe TBW (`node_disk_written_bytes_total`), Envoy edge compression (`envoy_http_compressor_total_{uncompressed,compressed}_bytes`), Spegel peer hits, and AI Gateway token economics.
- **Declarative repo management:** Use `scripts/reconcile-repos.mjs` + `repos-audit.yaml` going forward to enforce managed workflows, branch protection, and `CODEOWNERS` while retiring ad-hoc legacy workflows.

Append the resulting `### Migration Delta (before → after)` table, `pnpm assets:port` ZFS ratio diff, and `repo_action_runs` query to a follow-up changelog entry once the cluster cutover completes.
