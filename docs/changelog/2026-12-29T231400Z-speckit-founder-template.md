# Reusable GitHub Spec-Kit Template (`KS Founder` Super Product Convention)

- **Timestamp (UTC):** 2026-12-29T23:14:00Z
- **Scope:** `templates/spec-template.md`

## Summary

- Added `templates/spec-template.md` (aligned with GitHub Spec-Kit `spec-template.md` and `ncrmro/product` `PRD-0079`) encoding the **KS Founder** tier (`super-product`) progressive bare-metal install ladder (`Stage 0` Minimal/Recovery ISO -> `Stage 1` Fleet OS -> `Stage 2` Services Node -> `Stage 3` Desktop), local-fleet-to-GitHub provenance with `.well-known` dual-YubiKey OpenBao Root CA, and measure-first Kimball/Grafana annotation gates.

## Observability & Product Metrics

- **Observability:** Encodes mandatory `FR-024` Grafana annotation and Mimir recording-rule requirements in every product spec.
- **Product metrics:** Encodes mandatory measure-first Kimball DuckDB baseline gates (`dim_date`, `dim_host`, `dim_repo`) for update and evaluation turnaround latency.
