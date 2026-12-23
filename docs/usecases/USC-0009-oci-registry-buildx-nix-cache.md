# USC-0009: OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS

Foundry reuses the exact same **RustFS** object store for OCI container images, Docker Buildx layer caches, and Nix binary caches — avoiding standalone cache daemons while eliminating the `type=gha` breakage common on self-hosted Forgejo runners.

### A. Consolidated 3-Layer OCI Stack (Spegel + Pull-Through Mirror + Forgejo Registry)

Rather than running disconnected image caches, Foundry consolidates OCI distribution into three complementary layers over **one RustFS hot/cold pair**:

1. **Layer 1 — Node-to-Node P2P Cache (Spegel DaemonSet):** Shares already-pulled image layers directly between sibling Kubernetes nodes over cluster LAN/VPN with zero RustFS I/O.
   - *Empirical containerd 2.4.1 note:* When running containerd with ZFS snapshotters + Spegel, configure `snapshotter = "zfs"`, retained compressed content, and registry mirror paths explicitly under the v4 `io.containerd.cri.v1.images` plugin table (legacy v2 CRI tables can silently fall back to `overlayfs` on upgrade). Verified bidirectionally in a 2-node anonymized study (`140 B`–`2.21 MB` layers, SHA-256 matched, peer-request counter `1 → 6` on fresh pod pulls).
2. **Layer 2 — Multi-Upstream Pull-Through Mirror (`registry:3.0.0` → `foundry-mirror`):** One shared `config.yml` (`storage.redirect.disable: true`, `proxy.ttl: 0`) + per-container env overrides proxying all 5 major upstreams (`docker.io :5000`, `ghcr.io :5001`, `quay.io :5002`, `gcr.io :5003`, `registry.k8s.io :5004`) into RustFS. Locally enabled via `docker compose -f deploy/compose/compose.yaml --profile mirror up -d`.
3. **Layer 3 — First-Party Forgejo OCI Registry (`foundry-registry`):** Forgejo `17.0.2` stores first-party images and packages in `FORGEJO__storage.packages__MINIO_BUCKET=foundry-registry`, isolated from Git/LFS (`foundry`) and DuckDB Parquet (`foundry-lake`).

### B. Compression & Presigned-URL Evaluation (ZFS-In + Envoy-Out vs. Pre-Compressed Direct)

Measured live on local RustFS via `pnpm bench:cache` ([scripts/bench-cache-compression.mjs](../../scripts/bench-cache-compression.mjs)):

| Workload | Codec | Wire Ratio | Compress | Decompress | RustFS PUT | Presigned GET (`HTTP 200`) | Recommended Delivery Path |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `raw` | `1.00×` | `0 ms` | `0 ms` | `38.6 ms` | `15.2 ms` (`Content-Encoding: none`) | **Default for `foundry-pages`:** ZFS `zstd` at rest + Envoy Gateway `zstd`/`br`/`gzip` on the way out (`SERVE_DIRECT=false`); keeps DuckDB `read_json_auto(...)` zero-flag. |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `gzip-6` | `3.34×` | `37.5 MB/s` | `196.1 MB/s` | `14.6 ms` | `4.6 ms` | Avoid — breaks zero-flag DuckDB and double-compresses on ZFS. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `raw` | `1.00×` | `0 ms` | `0 ms` | `63.2 ms` | `29.9 ms` | Avoid — 2.4× slower PUT and 4.3× slower GET than `zstd-1` even on localhost. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `gzip-6` | `1.96×` | `40.3 MB/s` | `233.8 MB/s` | `47.0 ms` | `11.0 ms` | Legacy fallback only; 12–20× slower to compress than `zstd`. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-1`** | **`3.25×`** | **`815.7 MB/s`** | **`1,093.4 MB/s`** | **`25.7 ms`** | **`6.9 ms`** | **Default for fast CI Buildx `type=s3` & Nix NAR pushes.** |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-3`** | **`3.28×`** | **`513.1 MB/s`** | **`1,142.4 MB/s`** | **`25.9 ms`** | **`7.2 ms`** | **Default for published OCI images & release Nix closures.** |

**Path Negotiation Rule:**
- **Text / HAR / ATIF / HTML (`foundry-pages`):** Store raw (`ASSET_COMPRESS_TEXT=none`) so ZFS `zstd` compresses on write and Envoy Gateway negotiates `Accept-Encoding: zstd, br, gzip` on read (`SERVE_DIRECT=false`).
- **Pre-compressed OCI & Nix blobs (`foundry-registry`, `foundry-cache`, `foundry-mirror`):** Compress once at push with `zstd` (`compression=zstd,oci-mediatypes=true,force-compression=true`), store on ZFS `recordsize=1M, compression=off` (`-nosnap`), and enable **`SERVE_DIRECT=true`** on direct cluster networks so clients stream directly from presigned RustFS URLs (`6.9–7.2 ms`, bypassing Forgejo/Envoy proxy CPU). Keep `SERVE_DIRECT=false` only when RustFS is unreachable from pull clients behind a single Envoy ingress.

### C. Sane Hot / Cold Tiering Defaults & `-nosnap` ZFS Discipline

Every cache dataset MUST use a **`-nosnap` ZFS StorageClass** (`nvme-nosnap` for hot, `hdd-nosnap` for cold) so periodic ZFS snapshots never pin deleted or ILM-expired cache blocks:

| Bucket / Workload | Hot Tier (`nvme-nosnap`) | ILM Transition → Cold (`hdd-nosnap`) | Expiry / GC | ZFS Tuning |
| --- | --- | --- | --- | --- |
| `foundry-mirror` (pull-through OCI) | `rustfs-hot` | **`5d`** | **`120d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-cache` (`buildx/` `type=s3`) | `rustfs-hot` | **`7d`** | **`30d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-cache` (`nix/` binary cache) | `rustfs-hot` (`100 GiB` quota) | **`14d`** | **`90d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-registry` (first-party OCI) | `rustfs-hot` | **`14d`** | Forgejo package cleanup rules | `recordsize=1M`, `compression=off` |
| `foundry-pages` / `foundry` (evidence) | `rustfs-hot` (snapshot-backed `nvme`) | **`14d`** (`hdd`) | Retain per compliance policy | `recordsize=1M`, `compression=zstd` |

> **RustFS `1.0.7` ILM Warmup Rule (Production Finding):** Always warm up each cold bucket with a single retried `PUT`/`DELETE` object and run `rc ilm tier add` *before* `rc quota set` so RustFS does not return a one-time `503 SlowDown` to `rustfs-hot`'s non-retrying tier probe.

### D. Why `type=gha` Breaks for `docker buildx` & Why `type=s3` Is the Foundry Default

Workflows ported from GitHub Actions that use `cache-from: type=gha` / `cache-to: type=gha` fail or silently degrade on Forgejo Actions for three structural reasons:

1. **GitHub Cache Service v1 Sunset vs. Twirp v2 Protocol Mismatch:** GitHub retired Cache Service v1 (`ACTIONS_CACHE_URL`) and moved BuildKit (`>= v0.20.0`), Buildx (`>= v0.21.0`), and `docker/build-push-action@v6+` to Cache Service v2 (`ACTIONS_RESULTS_URL` + `ACTIONS_CACHE_SERVICE_V2=true`, Twirp protobuf + Azure Blob SAS). Forgejo's built-in runner cache server speaks legacy v1 and does **not** expose `ACTIONS_RESULTS_URL` or v2 Twirp SAS endpoints.
2. **Runner-Local Disk Coupling:** `forgejo-runner`'s built-in cache persists blobs to local `runner_data`, yielding 0% hit rate across ephemeral Kubernetes runner pods.
3. **Opaque 10 GB Ceiling:** No per-repo lifecycle control or S3 observability.

**Foundry Default (`type=s3` in Compose & K8s):** `deploy/compose/bootstrap.mjs` exports `BUILDX_CACHE_DRIVER=s3`, `BUILDX_CACHE_FROM`, and `BUILDX_CACHE_TO` pointing at `foundry-cache/buildx` (`use_path_style=true,mode=max,compression=zstd`). Fall back to `type=registry` (`foundry-registry`) only when a workflow cannot receive S3 credentials and must authenticate strictly via `FORGEJO_TOKEN`. Both require `driver: docker-container` or `kubernetes`.

### E. Nix Binary Cache & Attic Evolution (Anonymized Production Eval)

An anonymized multi-week fleet evaluation comparing peer-hosted Nix caches, shared-daemon PVCs, Attic, and direct RustFS S3 binary caching produced four concrete findings:

1. **Direct RustFS S3 (`Tier 0`) won on operational simplicity:** Moving from host peer caches (`:5000`) and shared-daemon Nix PVCs (retired due to cross-job store contention) to a dedicated signed RustFS bucket (`100 GiB` `nvme-nosnap` hot → `14d` ILM cold, anonymous object-read only, no bucket listing, `nix-cache-info` + signed `.narinfo`) eliminated daemon maintenance while serving all fleet hosts cleanly.
2. **Disposable Kata PR jobs vs. protected `main` publisher:** PR checks run in disposable microVM/Kata sandboxes with private scratch stores and **never** receive S3 publish credentials or signing keys. Only the protected `main` publish step signs and pushes closures (`nix copy --to s3://...&compression=zstd`).
3. **Closure verification is the only valid cache eval:** A healthy pod or `200 OK` on `/nix-cache-info` is insufficient; readiness MUST be proven by `nix copy --from` of a real published closure into a fresh local store trusting *only* the committed cache public key.
4. **When to add Attic (`Tier 1`, Same 2 Primitives):** Reach for **Attic** (backed by Foundry's existing **PostgreSQL** `attic` DB + **RustFS** `foundry-cache` bucket) only when you need content-defined NAR chunk deduplication across high-churn flake rebuilds, automatic LRU GC, or scoped per-repo JWT push tokens for untrusted CI jobs.
