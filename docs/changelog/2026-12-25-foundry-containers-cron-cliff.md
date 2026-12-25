# 2026-12-25 — Move `forgejo-job` into `containers/`, 4-Bucket OCI Taxonomy, Weekly Image Cron, and Unified Forgejo `git-cliff` Release

## Summary

- **First-party job container (`containers/forgejo-job/`):** Copied `Containerfile`, `runner-tools.nix`, `flake.lock`, `publish-job-image`, and `README.md` from `actions/forgejo-job` into `containers/forgejo-job/`, updating `publish-job-image` and `README.md` to target `git.ncrmro.com/ncrmro/containers/forgejo-job`.
- **4-bucket OCI taxonomy (`config/images.json`, `scripts/images-bom.mjs`):** Updated `config/images.json` to `foundry-images-v2` supporting both `retag-only` vendor images (`vendor/<name>`) and `first-party` built images (`containers/forgejo-job`, `containers/forgejo-runner-k8s-pilot`). Updated `scripts/images-bom.mjs` to validate both policies, verify `source_dir`/`containerfile` existence, emit `foundry-images-bom-v2` BOMs, and skip first-party images during `crane copy` vendor mirroring.
- **Weekly image rebuild & vendor digest cron (`.forgejo/workflows/cron-update-images.yml`):** Added Sunday 03:00 UTC schedule + `workflow_dispatch` + `containers/forgejo-job/**` push trigger. Rebuilds `containers/forgejo-job` with `DOCKER_BUILDKIT=0`, runs the offline UID 1000 verification suite (`pi`, `claude`, `codex`, `agy`, `nix`, `docker`, `kubectl`, `helm`, `yq`, `forgejo-runner`), pushes `git.ncrmro.com/ncrmro/containers/forgejo-job:<sha>` and `:main`, signs the published digest inside private Foundry via Forgejo OIDC (`enable-openid-connect: true`, `aud=openbao-foundry-oci-sign`, role `foundry-oci-sign`) and OpenBao Transit KMS (`cosign sign --yes --tlog-upload=false --key hashivault://foundry-oci-signer`) when `vars.OPENBAO_ADDR` is configured, and checks upstream vendor digests to open/update a rolling `chore/update-base-images` PR when digests change.
- **Cosign signing documentation (`docs/cosign-signing.md`):** Documented the end-to-end OpenBao Transit KMS (`transit/keys/foundry-oci-signer`, ECDSA P-256, non-exportable, `--tlog-upload=false`) signing flow, Forgejo OIDC JWT exchange roles (`foundry-services-oci-sign`, `foundry-data-lake-oci-sign`, `foundry-oci-sign`), outbound GHCR mirroring via `cosign copy`, and downstream Flux `OCIRepository` verification against `Secret/flux-system:keystone-oci-cosign-pub` (ESO-automated from OpenBao `platform/flux-oci-cosign` on Operator Fleets and baked offline on NAS appliances).
- **Unified Forgejo-native `git-cliff` release (`.forgejo/workflows/release.yaml`):** Added the moving `alpha` prerelease step alongside the existing human-gated `release/next` PR and `vX.Y.Z` tag/release flow, updated `cliff.toml`, and removed the legacy `.github/workflows/release-images-bom.yml` workflow (GitHub is strictly a mirror).

## Validation

- `node scripts/images-bom.mjs --check`
- `node scripts/images-bom.mjs --bom --release v0.1.0 --out /tmp/foundry-bom-test.json`
- `node scripts/check-workflows.mjs`
- Action unit tests (`node --test ...`)
