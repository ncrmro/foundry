# USC-0007: Downstream OS & Services Integration Contract

Foundry's upstream repository stays strictly OS- and platform-agnostic (`docs/runbooks/k8s/base/` omits `storageClassName`, ingress hostnames, and cluster-specific OIDC issuers). Downstream OS and Kubernetes service overlays implement the following three-layer contract.

### A. OS / Storage Layer Contract (ZFS & PVC Separation)

Separate persistent volumes by workload I/O profile so each dataset matches its optimal ZFS `recordsize`, compression algorithm, and media tier:

| Logical PVC | ZFS `recordsize` | Media Tier | ZFS Compression | Workload Profile |
| --- | ---: | --- | --- | --- |
| `postgres-data` | `8K` | NVMe | `lz4` | PostgreSQL 8 KiB random-I/O pages (minimizes write amplification and latency) |
| `forgejo-data` | `128K` | NVMe | `zstd` | Git repositories, packfiles, local state, and small attachments |
| `rustfs-data` | `1M` | NVMe | `zstd` | S3 objects (`foundry`, `foundry-pages`, `foundry-lake`): Parquet, HAR, ATIF JSON, HTML, and media |
| `rustfs-cold` *(optional)* | `1M` | HDD | `zstd` | Cold archival tier fed via S3 ILM lifecycle policies for older Parquet snapshots and evidence bundles |

- **Kustomize boundary:** `docs/runbooks/k8s/base/` **MUST** leave `storageClassName` unset. Downstream Kustomize overlays patch each PVC's `storageClassName` (mapping to the host OS's ZFS StorageClasses) without modifying base manifests.
- **No double-compression:** Because `rustfs-data` runs on ZFS `zstd`, Foundry defaults to `ASSET_COMPRESS_TEXT=none` (`raw_for_zfs`) so JSON/HAR/HTML objects remain directly queryable by DuckDB `httpfs` (`read_json_auto(...)`) while still achieving transparent at-rest compression on disk.

### B. Service / Ingress Layer Contract (Envoy Gateway + OIDC + Iframe Embedding)

- **On-the-fly edge compression over L3 VPNs:** Layer-3 VPN tunnels (such as WireGuard or Headscale) do not compress HTTP payloads. Downstream service overlays **SHOULD** enable on-the-fly `zstd`, `brotli`, and `gzip` response compression at Envoy Gateway (`BackendTrafficPolicy` / `ClientTrafficPolicy`) for `foundry-pages` and Forgejo HTTP routes. Remote and international VPN browsers receive ~8–12 KB compressed HAR/HTML payloads over the wire while local RustFS objects remain raw (`ASSET_COMPRESS_TEXT=none`).
- **OIDC session sharing & iframe embedding (`foundry-pages`):** Downstream portals and wikis (for example, `https://wiki.foundry.example.internal` or `https://portal.foundry.example.internal`) frequently embed live Playwright reports, eval scorecards, and release microsites served from `https://pages.foundry.example.internal`. Configure:
  1. Shared OIDC session / SSO cookie scope across the `foundry.example.internal` domain so authenticated users do not hit repeated login prompts inside embedded views.
  2. Explicit `Content-Security-Policy: frame-ancestors 'self' https://wiki.foundry.example.internal https://portal.foundry.example.internal;` (replacing legacy `X-Frame-Options: DENY`) on the `foundry-pages` `HTTPRoute` / `SecurityPolicy` so authorized portals can embed evidence pages cleanly in iframes while blocking third-party clickjacking.

### C. Consolidated 2-Primitive Production Stack

Rather than operating separate database daemons for git forge state, analytical catalogs, operational metadata, and artifact indexing, production Foundry overlays converge on **two stateful primitives**:

1. **One PostgreSQL instance** hosting isolated databases/schemas:
   - `forgejo` — primary Forgejo application state.
   - `ducklake` — DuckLake metadata catalog (`ATTACH 'ducklake:postgres:...' (DATA_PATH 's3://foundry-lake/')`) enabling multi-writer ACID transactions over Parquet in RustFS.
   - `foundry_ops` — lightweight operational state requiring sub-10ms point lookups (e.g., supervisor queues, presence flags, and release indexes).
2. **One RustFS instance** hosting six purpose-isolated buckets:
   - `foundry` — Forgejo private global object storage (LFS, avatars, attachments, repo archives).
   - `foundry-pages` — static HTML reports, Playwright evidence, HARs, ATIF-v1.8 trajectories, and Lighthouse audits.
   - `foundry-lake` — date-partitioned Parquet snapshots and DuckLake data files.
   - `foundry-registry` — Forgejo OCI Container Registry & package blobs (pre-compressed OCI layers; isolated from Git/LFS for independent retention and ZFS tuning).
   - `foundry-cache` — ephemeral CI build caches (`buildx/` for Docker BuildKit `type=s3` and `nix/` for Nix S3 binary cache; safe for aggressive S3 lifecycle expiration).
   - `pg-backups` — automated PostgreSQL WAL archives and base backups (e.g., CloudNativePG / `pgBackRest`).

This 2-primitive layout eliminates redundant stateful daemons while providing ACID multi-writer Parquet analytics, direct browser evidence rendering, and sub-10ms operational lookups.
