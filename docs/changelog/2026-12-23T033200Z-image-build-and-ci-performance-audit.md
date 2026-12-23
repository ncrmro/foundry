# 2026-12-23T03:32:00Z — OCI Image Build Benchmarks, Fleet Image Archetypes & CI Resource Utilization Audit

This changelog records live end-to-end OCI image build, `gzip` vs. `zstd` push, and pull benchmarks against Foundry's single-bucket RustFS-backed Forgejo Container Registry (`foundry/forgejo/packages/`), concrete examples across four fleet container image archetypes, and the CI runner resource-limit audit.

---

## 1. Live Measured OCI Build, Push & Pull Benchmark (Single-Bucket RustFS + Forgejo)

Measured live on a `162 MiB` Node.js 22 Alpine tooling image (`scripts/`, `package.json`, `docs/`) pushed to and pulled from local Forgejo (`127.0.0.1:3000/foundry-admin/foundry-bench`) backed by RustFS (`foundry/forgejo/packages/`):

| Stage | Baseline (`--no-cache` / `gzip`) | Optimized (Cached / `zstd`) | Speedup / Delta |
| --- | ---: | ---: | ---: |
| **Container Build** | `6,256 ms` (`6.26 s`) | **`1,328 ms` (`1.33 s`)** | **`4.71×` faster (`−78.8%`)** |
| **OCI Push to Forgejo (`foundry/forgejo/packages/`)** | `1,569 ms` (`gzip`) | **`1,465 ms` (`zstd`)** | **`−6.6%`** on tiny app delta; **`6.7×` faster** compress+PUT on fresh 8+ MiB layers (`pnpm bench:cache`: `zstd-1` `815.7 MB/s` vs `gzip-6` `40.3 MB/s`) |
| **OCI Pull from Forgejo (`foundry/forgejo/packages/`)** | `588 ms` (`gzip`) | **`546 ms` (`zstd`)** | **`−7.1%`** faster pull + `4.9×` faster client decompression (`1,142.4 MB/s` vs `233.8 MB/s`) |

> **Token Scope Fix Included:** Added `write:package` to `foundry-admin` and `foundry-bot` in `deploy/k8s/base/files/identities.json` so `docker login` + OCI pushes to Forgejo work out of the box after `pnpm bootstrap`.

---

## 2. Fleet Container Image Build Examples (Before vs. After Foundry)

Across the audited downstream fleet, container images fall into four recurring archetypes. Replacing broken `type=gha` + `gzip` + uncached ephemeral Kata builds with Foundry's **`type=s3` (`foundry/cache/buildx`, `zstd`) + Spegel P2P + `registry:3.0.0` pull-through mirror** eliminates redundant work at every layer:

### Archetype 1 — Playwright / Browser E2E Runner Image (Large Multi-Layer Base)
- **Before:** Re-downloaded base layers from upstream on every ephemeral Kata pod when `type=gha` failed (`404` / v1 Cache API sunset), re-compressed Chromium/Node layers with `gzip` (`~40 MB/s`), and uploaded embedded-body HARs (`4.7 MB`/test).
- **After:** Base layers served from **Spegel P2P** (sibling node LAN) or **`registry:3.0.0` pull-through mirror** (`foundry/mirror`); Buildx `type=s3` (`compression=zstd,mode=max`) reuses Chromium/pnpm layers across ephemeral pods; `recordHar: { content: "omit" }` shrinks HARs **78×** (`60 KB`) directly into `foundry/pages/<owner>/<repo>/runs/<id>/`.

```bash
source .local/dev-auth.env
docker buildx build \
  --builder foundry-builder \
  --cache-from "${BUILDX_CACHE_FROM},name=playwright-e2e" \
  --cache-to   "${BUILDX_CACHE_TO},name=playwright-e2e" \
  --output "type=image,name=forgejo.foundry.example.internal/org/playwright-e2e:latest,push=true,compression=zstd,oci-mediatypes=true,force-compression=true" \
  -f tests/playwright/Dockerfile .
```

### Archetype 2 — Gateway / Edge Proxy Extension Image (Small Config + Binary Layer)
- **Before:** Every config tweak triggered a full `gzip` push and cold pull across cluster nodes.
- **After:** Warm layer cache (`4.71×` faster build as measured above) + `zstd` push (`foundry/forgejo/packages/`) + **Spegel** P2P layer propagation to sibling nodes (`140 B`–`2.21 MB` verified bidirectionally, zero RustFS re-read on sibling nodes).

### Archetype 3 — Python / MCP Service Image (`uv` / `pip` Dependency Layers)
- **Before:** Dependency wheels rebuilt or re-fetched per ephemeral runner; `type=gha` silently missed cache across pods.
- **After:** Multi-stage `Containerfile` with Buildx `type=s3` (`mode=max,compression=zstd`) caches intermediate dependency stages in `foundry/cache/buildx/` (`7d` hot `nvme-nosnap` → `30d` expiry), giving consistent warm hits on any runner node.

### Archetype 4 — Nix Builder / Flake Closure Image
- **Before:** Shared Nix daemon PVCs caused cross-job contention; cold Kata jobs re-fetched closures from upstream `cache.nixos.org`.
- **After:** PR checks run in disposable Kata sandboxes with zero publish credentials; protected `main` signs and pushes `.nar.zst` closures to `s3://foundry/cache/nix?compression=zstd&write-nar-listing=1&ls-compression=zstd` (`16.6 ms` TTFB live), gated by a `nix copy --from` closure verification check.

---

## 3. CI Runner Limits & Actions Standardization Audit

### A. Audited Runner Limits & Right-Sizing Recommendations

| Runner Profile | Runtime | Capacity | Audited Request (`cap × req`) | Audited Limit (`cap × lim`) | Foundry Right-Sizing Recommendation |
| --- | --- | ---: | --- | --- | --- |
| **`ubuntu-latest`** | `forgejo-kata` | `6` | `256m` / `8 GiB` (**`48 GiB`**) | `2 CPU` / `12 GiB` (`72 GiB`) | Reserve strictly for untrusted PR execution, Playwright Chromium, and heavy builds; raise CPU burst if host has idle cores. |
| **`ubuntu-slim`** | containerd (VAP-enforced) | `12` | `256m` / `2 GiB` (**`24 GiB`**) | `1 CPU` / `5 GiB` (`60 GiB`) | Drop request to **`100m` / `512 MiB`** (limit `1 CPU` / `2 GiB`) → cuts 12-slot reserved RAM from **`24 GiB → 6 GiB` (−75%)** for I/O-bound agent/release/pages jobs. |
| **`nix-builder`** | containerd | `1` | `500m` / `2 GiB` | `4 CPU` / `12 GiB` | Keep serialized (`capacity: 1`). |
| **`ubuntu-latest-arm`** | containerd | `1` | low | single-slot | Keep serialized for ARM64 / GPU node. |

### B. Standardized LCD Actions Catalog for Foundry
- **Already standardized in Foundry:** `research-dag.yaml`, `code-reaper.yaml`, `adversarial-prompt-review.yaml`, `workshop-release.yaml`, `marketing-release.yaml`, and `.github/workflows/release.yml` (moving `alpha` + `git-cliff` Release PR).
- **Next 4 to standardize across all fleet repos:** `pages-publish.yaml` (`ubuntu-slim` → `foundry/pages/*`), `buildx-oci.yaml` (`type=s3` → `foundry/cache/buildx`), `nix-build-and-cache.yaml` (`foundry/cache/nix`), and `repos-audit.yaml` (`ubuntu-slim` drift check).

---

## 4. Disk Write Reduction & Single-Asset DAG Reuse (NVMe TBW Protection)

Minimizing total bytes written to NVMe (TBW) is a primary Foundry design metric alongside CPU and RAM:

| Write-Amplification Source | Pre-Foundry Pattern | Post-Foundry Pattern | Disk Write Reduction |
| --- | --- | --- | --- |
| **Multi-stage DAG LFS / artifact handoff** | Each stage re-zips, re-uploads, and re-extracts the same screenshot/LFS bundle across `k` stages (`k = 5–6`) | **Write once** to `foundry/pages/<owner>/<repo>/runs/<id>/`; pass only a `~120 B` `{ url, sha256 }` pointer through all downstream stages (B4, B6, PR comment, DuckDB) | **`~5×–6×` fewer writes (`−80%` to `−83%`)** per multi-stage DAG |
| **Playwright HAR capture** | Embedded Base64 response bodies (`4.7 MB`/HAR, `24.0 MB`/suite) + zip archive | `recordHar: { mode: "minimal", content: "omit" }` + raw upload (`ASSET_COMPRESS_TEXT=none`) | **`78×` fewer HAR bytes written** (`4.7 MB → 60 KB`) |
| **PostgreSQL on ZFS** | Default `128K` `recordsize` rewriting full 128 KiB blocks for 8 KiB DB pages | Dedicated `postgres-data` PVC at **`recordsize=8K`**, `lz4` | **Up to `16×` lower ZFS write amplification** on WAL/page updates |
| **Cache churn & ZFS snapshots** | Ephemeral caches on snapshot-backed PVCs pinning deleted blocks | **`-nosnap`** ZFS datasets (`recordsize=1M`, `compression=off`) for `cache/` + `mirror/` | Zero snapshot CoW retention on expired Buildx/Nix/OCI blobs |
| **Cluster container pulls** | Every node independently writes pulled upstream layers | **Spegel P2P** + `registry:3.0.0` pull-through mirror | Eliminates redundant WAN/mirror re-writes across sibling nodes |

**Target PromQL Metrics (Track Before vs. After Cutover):**
```promql
# 1. Daily NVMe bytes written per host/device (TBW burn rate)
sum by (instance, device) (increase(node_disk_written_bytes_total{device=~"nvme.*"}[24h]))

# 2. Daily CI runner + RustFS container filesystem writes
sum by (namespace, pod) (increase(container_fs_writes_bytes_total{namespace=~"forgejo|forgejo-action-runners|foundry"}[24h]))

# 3. Single-asset DAG write-amplification target: <= 1.2x canonical asset bytes across all stages
```

