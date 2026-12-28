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

### D. Web, Edge & Scale-to-Zero Hosting Boundaries (`workerd`, Sablier, Kueue)

Downstream Kubernetes service overlays (such as [`ks.systems/services`](https://github.com/keystone-systems/services) `services/workerd/` and `services/foundry-kueue/`) frequently host static sites, Astro SSR apps, ephemeral PR previews ([`USC-0024`](USC-0024-ephemeral-pr-previews.md)), infrequently used full-container web UIs, and resource-governed agents. Rather than deploying one Node.js pod per site or installing KEDA solely for HTTP wake-on-request, separate workloads across three complementary runtimes and respect where Cloudflare's isolate security stops vs. where Kubernetes boundaries begin:

- **Cloudflare's object-capability model inside `workerd`:** A Worker isolate in [`workerd`](https://github.com/cloudflare/workerd) has no filesystem, no ambient environment variables, and no ambient network egress unless `workerd.capnp` explicitly grants a binding (`service`, `network`, `secret`, or `disk`). Downstream configs **SHOULD** place raw S3 SigV4 credentials and private RustFS egress only in a trusted platform/jail worker and hand downstream app or preview isolates narrow, in-process **Service Bindings** with `globalOutbound = "no-egress"`.
- **Where Kubernetes boundaries still govern:** Open-source `workerd` runs as a single OS process; Kubernetes `Namespace`, `NetworkPolicy`, `Secret`, `ServiceAccount`, and cgroup memory limits enforce isolation at the **Pod boundary**, not per V8 isolate. A V8 native crash or cgroup OOM restarts the shared process (mitigated by `replicas >= 2`), and Cap'n Proto bindings do not replace kernel/microVM isolation against adversarial untrusted code.
- **Consolidation rule:** *Consolidate aggressively within a trust and lifecycle boundary; split Pods/Namespaces (or Kata microVMs) across trust and lifecycle boundaries.*

| Workload Pattern | Recommended Runtime & Topology | Isolation Boundary | Reference Example |
| --- | --- | --- | --- |
| **Static/Pages S3 proxy & programmable edge** (SigV4 signing, auth glue, redirects) | **Consolidated cluster-wide `workerd-edge` (`replicas: 2+`)** behind Envoy Gateway | Trusted platform code only; Cap'n Proto bindings inside pod | [`examples/usecases/workerd-capability-hosting/`](../../examples/usecases/workerd-capability-hosting/README.md) |
| **First-party Astro SSR sites, docs & wikis** (same org) | **Consolidated per trust domain (`workerd-prod`, `replicas: 2`)** | Per-org PSA `restricted` `Namespace` + `NetworkPolicy` + `Secret`; jailed Service Bindings between app isolates | [`examples/usecases/workerd-capability-hosting/`](../../examples/usecases/workerd-capability-hosting/README.md) |
| **High-churn static & Worker/Astro PR previews** | **Consolidated `workerd-preview` pool** (per-org for private repos; low-preview orgs omit until needed) | Separate `Deployment` + mandatory Envoy OIDC `SecurityPolicy` + zero raw secrets + `no-egress` isolates | [`USC-0024`](USC-0024-ephemeral-pr-previews.md) · [`examples/usecases/workerd-capability-hosting/`](../../examples/usecases/workerd-capability-hosting/README.md) |
| **Untrusted third-party Worker code** ("Workers for Platforms") | **Dedicated `workerd-untrusted` pool on `RuntimeClass: kata`** | MicroVM kernel boundary ([`dev-kata`](../runbooks/k8s/overlays/dev-kata/)) + zero mounted Secrets + out-of-process egress proxy | [`docs/runbooks/k8s/overlays/dev-kata/`](../runbooks/k8s/overlays/dev-kata/) |
| **Full-container dynamic PR previews & idle internal UIs** (Python, Go, Rust, native Node, DB-backed) | **Sablier + Envoy Gateway (`0 ↔ 1`, no KEDA)** | PSA `restricted` `Deployment` + Envoy OIDC `SecurityPolicy`; wakes `0 → 1` on HTTP hit and sleeps after `sessionDuration` | [`USC-0024`](USC-0024-ephemeral-pr-previews.md) · [`examples/usecases/sablier-scale-to-zero-preview/`](../../examples/usecases/sablier-scale-to-zero-preview/README.md) |
| **Interactive resident agents, CI runners, batch/GPU ETL** | **Kueue `ClusterQueue` / `WorkloadPriorityClass`** (`interactive-high` > `ci-batch` > `batch-deferrable` > `cron-low`) | Pod resource requests + Kueue preemption + `ks.boundary` `NetworkPolicy` (HTTP-triggered interactive deployments may optionally pair Sablier wake with Kueue admission; event-driven chat/webhook agents stay on event scalers) | [`USC-0021`](USC-0021-presence-aware-kueue-chatto-triage.md) · [`docs/kubernetes.services.md`](../kubernetes.services.md) |
