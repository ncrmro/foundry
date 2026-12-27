# USC-0007: Downstream OS & Services Integration Contract

Foundry's upstream repository stays strictly OS-, runtime-, and resident-agent-agnostic (`docs/runbooks/k8s/base/` omits `storageClassName`, ingress hostnames, private resident names, and cluster-specific OIDC issuers). Downstream OS, service, scheduling, and private operator overlays compose across four explicit layers:

| Layer | Owns |
| --- | --- |
| **Foundry (this repo)** | Portable forge identities (`@foundry-bot`, `@foundry-reviewer`, `@chatto-bot`), assignment & review contracts, reusable Actions, artifact integrity, and operational alert examples. |
| **Downstream OS & service bases** | Reusable Kubernetes/OS service overlays, optional ChatOps/resident-agent runtime bases, and optional OpenAI-compatible speech endpoints (`/v1/audio/speech`, `/v1/audio/transcriptions`) that Foundry never depends on. |
| **Downstream scheduling & measurement (e.g., Arbiter)** | Fleet queue admission/preemption, gateway priority routing, performance methodology, benchmark suites, and historical Grafana regression analysis. |
| **Private operator overlays** | Concrete resident identities, credentials, hostnames, hardware acoustic/power profiles, and org-specific scheduling windows. |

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

Local Compose defaults to SQLite/libSQL (`docs/storage.md`) and a single RustFS `foundry` bucket (`AGENTS.md` §4). Larger downstream production overlays may converge on **two stateful primitives** while preserving the single-bucket prefix contract:

1. **One PostgreSQL instance** (optional production upgrade over SQLite/libSQL) hosting isolated databases/schemas:
   - `forgejo` — primary Forgejo application state.
   - `ducklake` — DuckLake metadata catalog (`ATTACH 'ducklake:postgres:...' (DATA_PATH 's3://foundry/lake/')`) enabling multi-writer ACID transactions over Parquet in RustFS.
   - `foundry_ops` — lightweight operational state requiring sub-10ms point lookups (e.g., supervisor queues, presence flags, and release indexes).
2. **One RustFS instance** using the single `foundry` bucket (`AGENTS.md` §4) with purpose-isolated prefixes (`foundry/pages/`, `foundry/lake/`, `foundry/studio/`, `foundry/registry/`, `foundry/cache/`, `foundry/pg-backups/`)—or optional separate buckets in downstream overlays that require distinct S3 lifecycle rules.
