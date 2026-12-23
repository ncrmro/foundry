# 2026-12-23: Multi-Org Release, Forgejo OIDC & Flux Deployment Contract

## Summary

Added [docs/runbooks/release-oidc-flux-contract.md](../runbooks/release-oidc-flux-contract.md) unifying Foundry's release pipeline (`.github/workflows/release.yml`, `actions/workflows/release-images-bom.yaml`, `deploy/k8s/base/files/buildx-oci.yaml`), OpenBao Forgejo OIDC federation (`auth/jwt-forgejo`), and Flux multi-org Kubernetes deployment into a single host-agnostic contract.

## Key Design Decisions

1. **Unified org + protected-ref OIDC claim boundary:** Standardizes OpenBao (`auth/jwt-forgejo/role/foundry-release-<org>`) and optional Kubernetes OIDC triggers on `repository: ["<org>/*"]` and `ref ∈ [refs/heads/main, refs/tags/v*]`, avoiding claim mismatch between Forgejo versions and preventing `pull_request` or feature branches from obtaining release/publish credentials.
2. **Eliminate static per-repo release secrets:** Replaces per-repo `RELEASE_TOKEN`, `FOUNDRY_BOT_TOKEN`, and `RUSTFS_*` secrets with org-scoped OpenBao KV v2 paths (`secret/data/foundry/<org>/release`) exchanged in the top-level publisher/release job (respecting Forgejo's `workflow_call` OIDC limitation).
3. **Zero `kubectl apply` workload RBAC for external repo CI:** Separates Tier-0 public upstream releases (GitHub Actions → attested `ghcr.io` `@sha256:...` → cluster-config PR → Flux) from Tier-1 org apps (`buildx-oci` + `flux push artifact` → tenant-namespace Flux `OCIRepository` + namespace-scoped `<org>-<app>-reconciler` SA with `--no-cross-namespace-refs=true` and CEL `ValidatingAdmissionPolicy` guardrails).
4. **`ACT=true` dry-run hygiene:** Explicitly documents gating `nektos/act` dry-runs on `ACT_OUT_DIR` / `inputs.dry_run` rather than `ACT=true`, since `forgejo-runner` also sets `ACT=true` in live runs.

## Validation

- Verified cross-references against `origin/main` (`70621ee`): `.github/workflows/release.yml`, `actions/workflows/release-images-bom.yaml`, `deploy/k8s/base/files/buildx-oci.yaml`, and `docs/action-platforms.md`.
- Kept as a standalone runbook (`docs/runbooks/release-oidc-flux-contract.md`) so it merges cleanly alongside the in-flight `feat/openbao-github-runbook` branch (`docs/runbooks/openbao-github-integration.md`) with zero conflicts.
