# USC-0029: Split-Privilege Batch ETL & Reviewed Data-Payload Promotion

Compile private multi-modal data-lake streams (DuckLake + owner-scoped RustFS Parquet) into versioned, privacy-projected website payloads via a **two-job split-privilege Foundry DAG**—so Tier 1–2b websites serve rich interactive charts and anomaly storytelling with **zero runtime dependency on DuckLake or RustFS**, and unapproved health, GPS, or financial PII fields fail closed before any promotion credential is ever touched.

## Motivation

1. **Zero Runtime Lake Coupling:** Websites should never open live SQL connections to DuckLake or a read-only SQL query proxy, nor read private Parquet buckets at request time. Batch ETL scheduled through Kueue emits immutable, content-addressed JSON or draft MDX artifacts that edge workers or static hosts serve independently of cluster availability.
2. **Defense Against Unreviewed Public Projections:** Runtime sanitizers in web workers are defense-in-depth, not a primary disclosure boundary. For example, a worker sanitizer that strips raw financial line items (`section.finance[]`) while passing through `dailyHealth`, `section.health`, `climbTrack`, `section.routeTrack`, `gatesAndCamps` biometric attributes (`hrAtPoint`, `hrWindowAvg`, `hrWindowMax`, `spo2AtPoint`, `spo2WindowMin`), `vegaSpecs` embedded chart data, or per-photo `hrBpm`/`spo2Pct` silently publishes sensitive biometric and GPS data whenever a slug is marked public. Likewise, aggregate MDX front matter with default-`true` `privacy.health` / `privacy.spend` / `privacy.map` toggles still leaks hidden fields into client bundles unless stripped at batch-export time.
3. **Reusable Split-Privilege Pattern:** Extends the Forgejo ETL repository contract ([`USC-0013`](USC-0013-datalake-etl-repository.md)), immutable SHA-256 asset pointer pins ([`USC-0018`](USC-0018-product-asset-pointer-release-pin.md)), fail-closed Need-to-Know preflight gates ([`USC-0025`](USC-0025-need-to-know-adversarial-review-dag.md)), and the two-stage OIDC `prepare → upsert` publisher pattern (proposed in `ks/foundry-actions#13`: Stage 1 private `prepare` + N2K preflight → Stage 2 lake-blind `upsert` with optimistic concurrency).

---

## 1. Split-Privilege Two-Job Batch DAG Contract

```text
Job 1: extract-and-gate (Private Lake / Kueue Batch Runner)
  - Read-only owner DuckLake (DuckDB 2.0.1) + s3://foundry/lake/<owner>/ Parquet
    (or multi-tenant overlay prefix s3://data-lake/<owner>/)
  - Canonical ISO-8601 window: { start, end } + 14-day pre-trip baseline
  - Joins: wearable biometrics + GPX, photo EXIF + trail gates, reconciled card ledgers
  - Emits: dailyHealth, climbTrack (home-excluded), daily/categorical spend curves
           (NULL on unobserved days), baseline vs. out-of-normal spend spikes,
           cross-modal layover/altitude markers
  - Enforces: recursive schema-aware N2K / per-field allowlist gate (FAIL-CLOSED)
  - Outputs: immutable bundle + manifest.json (slug, payload_sha256, allowlist_sha256,
             data_boundary: "sanitized-external-ok") — ZERO promotion credentials

        │  (content-addressed handoff artifact only; no lake/photo/ledger access)
        ▼

Job 2: promote-payload (Lake-Blind Publisher Runner)
  - Rejects symlinks/traversal; verifies expected slug, payload_sha256, allowlist_sha256,
    and data_boundary == "sanitized-external-ok" across BOTH manifest and payload
  - Zero DuckLake, SQL proxy, raw RustFS, photo library, or financial credentials
  - Path A (R2 / RustFS JSON): writes unique temp file -> verifies digest -> renames to
      blobs/<slug>/<sha256>.json -> CAS-checks expectedPreviousSha256 -> atomically swaps
      pointers/<slug>.json; RETAINS last-good pointer and cleans temp files on failure
  - Path B (Aggregate JSON -> Draft MDX / Draft-Content Publisher API): emits
      draft: true / published: false or upserts via OIDC with optimistic concurrency
```

### Job 1 — Private Batch Export, Schema & Field-Allowlist Gate (`extract-and-gate`)

1. **Owner-Scoped Batch Compute:** Scheduled on `cron` or `workflow_dispatch` onto a private Kueue batch runner (`data-lake-kueue`) with read-only credentials to a single owner's DuckLake and RustFS Parquet prefix (`s3://foundry/lake/<owner>/` in single-bucket Foundry installs per [`USC-0013`](USC-0013-datalake-etl-repository.md), or `s3://data-lake/<owner>/` in multi-tenant fleet overlays—with personal Apple client ingest landing under `s3://data-lake/<owner>/ingest/<source>/YYYY/MM/DD/<leaf>` per `ks/services:KS-USC-0012`, strictly separate from `foundry/pages/`). Never holds R2 write keys, edge deploy tokens, or draft-content publish tokens.
2. **Canonical ISO-8601 Multi-Modal Slicing:** Slices all sources strictly by `window: { start, end }` (with sub-day splitting for timestamped streams and single-attachment semantics for date-only ledger rows so transactions are never double-counted):
   - **Biometrics & GPX:** Daily wearable rollups (retaining device `source` and `unit`, never summing across devices), 14-day pre-trip resting-HR and DEM terrain-altitude baselines (`resting_hr_delta_bpm`, `altitude_delta_m`), UTC-aligned intraday landmark HR/SpO₂, and simplified workout GPX (`climbTrack` / `routeTrack`) with every point inside the `>= 8 km` home exclusion radius dropped **before** derived Geo DuckDB storage.
   - **Photo EXIF Clusters & Landmarks:** Spatiotemporal away-photo clustering (avoiding brittle reverse-geocoded country filters that drop cross-border mountain slopes) mapped to trail gates, camps, and summits (`gatesAndCamps`).
   - **Financial Ledger & Anomaly Storytelling:** Joins reconciled liability card transactions (`validation_status = 'reconciled'`, bank withdrawals excluded) into the same trip window to emit:
     - **Daily & categorical spend curves** (`dailySpendSeries[]`, emitting every calendar day in the window with `spend_usd: null` on unobserved days—never fabricated `0`),
     - **Baseline vs. out-of-normal trip spending spikes** (`spendAnomalies[]` comparing observed daily/category spend against the owner's trailing non-trip baseline),
     - **Cross-modal timeline markers** (`timelineMarkers[]`) reconstructing unphotographed transit stops (e.g., an unphotographed airport layover revealed by a transit card charge, or return-delay airport Wi-Fi spikes pinned alongside altitude and biometrics).
3. **Fail-Closed Recursive N2K & Per-Field Allowlist Gate:** Before writing the handoff artifact, Job 1 evaluates the projected payload recursively against an explicit `allowlist-policy.json` and rejects (exits non-zero, deletes staged output) if **any** of the following occur:
   - **Raw financial PII & unapproved ledgers:** Any raw `finance` / `financeTransactions` arrays, `account_number`/`accountNumber`, `card_number`/`cardNumber`, `routing_number`/`routingNumber`, `statement_sha256`/`statementSha256`/`statementHash`, PAN/masked-card digit patterns, or unapproved raw `merchant` / `account` / `issuer` strings anywhere in the payload tree.
   - **Unapproved health biometrics (recursive):** `dailyHealth`, `section.health`, `highHrAlerts`, `devices`/`hrDevice`/`spo2Device`, per-photo `hrBpm`/`spo2Pct`, `gatesAndCamps[].{hrAtPoint,hrWindowAvg,hrWindowMax,spo2AtPoint,spo2WindowMin}`, `vegaSpecs` containing biometric series/fields, or `stats.{resting_hr_*,hr_*,spo2_*,steps_*,flights_*}` when denied by policy or `mdx_privacy.health === false`.
   - **Unapproved GPS, precision, or home-vicinity leak:** Missing/invalid `homeBase` or `home_exclude_radius_km < 8.0`; `climbTrack` / `routeTrack` present when `gps.mode` is `none`/`city_centroids` or `allow_climb_track: false`; any coordinate present when `mdx_privacy.map === false` or `gps.mode === "none"`; coordinates exceeding `coord_precision_decimals`; or any non-finite or near-home (`< home_exclude_radius_km`) coordinate across tracks, gates, or photos.
   - **Hidden-but-shipped Path B fields:** `mdx_privacy.health === false`, `mdx_privacy.spend === false`, or `mdx_privacy.map === false` (or `payload.privacy.* === false`) with corresponding stats, series, anomaly markers, or map coordinates still present.
   - **Boundary downgrade:** Any nested `local-only` boundary/classification marker or missing top-level `data_boundary: "sanitized-external-ok"`.

### Job 2 — Lake-Blind Atomic Promotion (`promote-payload`)

1. **Strict Credential Disjointness:** Runs on a separate runner/environment with **zero** DuckLake, SQL proxy, raw RustFS, photo library, or financial ledger secrets. Consumes only the Job 1 handoff artifact (`payload.json` + `manifest.json`). In production private data-lake repos, Job 2 should run a pinned promoter container or sparse-checked-out action rather than checking out the private ETL repo.
2. **Pre-Promotion Integrity & Symlink Verification:** Rejects symlinks and path escapes on both handoff inputs and target paths; recomputes SHA-256 over `payload.json` and requires exact matches against `manifest.payload_sha256`, Job 1's `EXPECTED_PAYLOAD_SHA256`, `EXPECTED_ALLOWLIST_SHA256`, and `EXPECTED_SLUG`, plus `data_boundary === "sanitized-external-ok"` on **both** manifest and payload.
3. **Atomic Pointer Swap with Optimistic CAS (Retain Last-Good on Failure):**
   - **Path A (R2 / RustFS JSON):** Writes a unique temporary file under `blobs/<slug>/`, verifies stored SHA-256, renames atomically into `blobs/<slug>/<sha256>.json`, verifies optimistic CAS (`expectedPreviousSha256` when supplied), and only then atomically swaps `pointers/<slug>.json`. On any verification, CAS, or write failure, temporary files are removed and **the existing `pointers/<slug>.json` remains untouched**.
   - **Path B (Aggregate JSON -> Draft MDX / Draft-Content Publisher API):** Renders aggregate `trip-features.json` into `draft: true` / `published: false` MDX, or publishes via OIDC with optimistic concurrency (`expectedHeadSha`, following the two-stage pattern proposed in `ks/foundry-actions#13`).

---

## 2. Storage & Security Boundaries

| Surface | Job 1 (`extract-and-gate`) | Job 2 (`promote-payload`) | Public Website (Tier 1–2b) |
| --- | --- | --- | --- |
| **Owner DuckLake & `s3://foundry/lake/<owner>/`** | Read-only (Kueue batch) | **No access** | **No access** |
| **Raw Wearable XML / GPX / Card Statements** | Read-only (private) | **No access** | **No access** |
| **Staged Handoff Bundle (`sanitized-external-ok`)** | Writes after gate passes | Reads & verifies SHA-256/allowlist/slug | Never read directly |
| **Website Target (`owner-trips-private` R2 / `pages/` / MDX)** | **No write access** | Write-scoped (atomic blob + CAS pointer) | Read-only serving |

- **No Private Identifiers in Contract:** All workflows, fixtures, and policies use host-agnostic, unmistakably fictitious placeholders (`example.com`, `org/data-lake`, `org/website`, `owner-a`, `Peak-Alpha`, `Hub-A`).
- **Immutability & Auditability:** Every promotion writes a promotion receipt (`receipts/<slug>/<sha256>.receipt.json`) recording `source_sha`, `allowlist_sha256`, `payload_sha256`, `previous_sha256`, and `promoted_at` so rollbacks are single-pointer reverts ([`USC-0018`](USC-0018-product-asset-pointer-release-pin.md)).

---

## 3. Executable Synthetic-Trip Fixture & Verification

[`examples/usecases/reviewed-data-payload-promotion/`](../../examples/usecases/reviewed-data-payload-promotion/README.md) provides a zero-dependency, deterministic synthetic alpine expedition fixture (`alpine-peak-2025`, completely fictitious dates/locations/values):

- **Positive projection & chart proof:** Verifies strict ISO-8601 window slicing, 14-day pre-trip resting-HR delta (`+14.0 bpm`), daily & categorical spend curve emission (`NULL` on unobserved days), out-of-normal spend-anomaly spike detection (`$42.00` return-delay telecom spike vs. `$14.00` baseline), unphotographed airport layover reconstruction (`HUB1`, `$6.50` transit charge pinned to `timelineMarkers[]`), home-radius GPS stripping (`>= 8 km`), and atomic Job 2 pointer promotion with receipt emission.
- **Fail-closed negative proofs:** Proves Job 1 rejects unapproved `dailyHealth`, `section.health`, `highHrAlerts`, per-photo `hrBpm`/`spo2Pct`, gate biometrics, `vegaSpecs` biometric embeds, unapproved `climbTrack`/`routeTrack`, `privacy.map: false` coordinate leaks, excessive coordinate precision, missing/sub-8 km home radius, raw `finance` arrays, camelCase/snake_case PII keys, masked PAN patterns, unapproved `merchant`/`issuer` strings, nested `local-only` markers, and Path B hidden-but-shipped stats.
- **Last-good pointer retention & CAS proofs:** Proves Job 2 rejects tampered payloads, mismatched `allowlist_sha256`/`slug`, symlink inputs, CAS conflicts, and both pre-write and post-blob/pre-pointer failures while cleaning up temp files and leaving the active pointer untouched.

Run locally or in CI:

```bash
node --test examples/usecases/reviewed-data-payload-promotion/gate-and-promote.test.mjs
pnpm validate:usecases
```

---

## 4. Operational Value

- **Safe rich data storytelling:** Owners publish high-grain biometric, elevation, spend-anomaly, and layover-reconstruction charts on static or edge websites without ever exposing their private data lake or leaking unreviewed health/GPS/merchant fields.
- **Blast-radius separation:** Compromising a website publisher token cannot read raw personal archives, and a buggy ETL transform cannot corrupt live production pointers.
- **Composable across Foundry repos:** Pairs directly with [`USC-0013`](USC-0013-datalake-etl-repository.md) (ETL repo), [`USC-0018`](USC-0018-product-asset-pointer-release-pin.md) (SHA-256 pointer pins), [`USC-0025`](USC-0025-need-to-know-adversarial-review-dag.md) (N2K preflight), and the split-privilege `prepare → upsert` publisher pattern (`ks/foundry-actions#13`, pending merge).
