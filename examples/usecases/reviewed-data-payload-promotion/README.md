# Reviewed Data-Payload Promotion Example (`USC-0029`)

Self-contained, host-agnostic demonstration of [`USC-0029`](../../../docs/usecases/USC-0029-reviewed-data-payload-promotion.md): a two-job split-privilege batch ETL pipeline that slices a completely fictitious synthetic 16-day alpine expedition (`alpine-peak-2025`), enforces a recursive fail-closed per-field allowlist + N2K gate in **Job 1**, and atomically promotes the verified bundle with CAS pointer checks in **Job 2** (zero lake credentials, retaining the last-good pointer on failure).

## Contents

- [`workflow.yaml`](workflow.yaml) — Two-job Forgejo Actions workflow (`extract-and-gate` → `promote-payload`) with safe `env:` input binding and cross-job `payload_sha256` / `allowlist_sha256` / `trip_slug` verification.
- [`synthetic-trip-raw.json`](synthetic-trip-raw.json) — Synthetic fictitious private lake slice with wearable biometrics + 14-day baseline, workout GPX (including a planted near-home point), trail-gate clusters, and card transactions (including an unphotographed `$6.50` `HUB1` airport layover purchase, a `$42.00` `HUB2` return-delay Wi-Fi spike, and planted raw `account_number` + `merchant` PII).
- [`allowlist-policy.json`](allowlist-policy.json) — Explicit per-field review policy governing health, GPS (`>= 8 km` home exclusion + coordinate precision), spend curves, anomaly markers, and Path B privacy toggles.
- [`gate-and-promote.mjs`](gate-and-promote.mjs) — Zero-dependency Job 1 projection + recursive fail-closed gate and Job 2 lake-blind atomic CAS pointer promoter.
- [`gate-and-promote.test.mjs`](gate-and-promote.test.mjs) — Deterministic unit and CLI tests verifying window slicing, `NULL` unobserved spend days, chart/spend-anomaly/layover emission, fail-closed rejection of unapproved health/GPS/merchant-PII/embedded-chart fields, symlink checks, CAS conflicts, and last-good pointer retention on failure.

## Run Verification

```bash
node --test examples/usecases/reviewed-data-payload-promotion/gate-and-promote.test.mjs
pnpm validate:usecases
```
