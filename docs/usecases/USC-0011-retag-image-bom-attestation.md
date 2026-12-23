# USC-0011: Retag-Only Container Image BOM, Provenance & Attestation

Foundry ships **zero custom Dockerfiles** and enforces immutable, digest-pinned upstream container images across every Kubernetes manifest, Compose file, and example:

### A. Digest Registry & Lossless GHCR Mirror Hierarchy
- **Single source of truth:** [`config/images.json`](../../config/images.json) registers every upstream image by its exact multi-arch `@sha256:` manifest-list digest. `pnpm images:check` ([`scripts/images-bom.mjs`](../../scripts/images-bom.mjs)) fails CI if any `image:` under `deploy/` or `examples/` uses a floating tag or an unregistered digest.
- **Bit-for-bit retag mirror (zero rebuild):** Upstream images are copied unchanged with `crane copy` (preserving exact upstream `@sha256:` digests) into a lossless registry-path hierarchy on GHCR:
  ```text
  ghcr.io/<owner>/foundry/<upstream-registry>/<upstream-path>:<tag>@<digest>
  ```
- **Per-release BOM:** `pnpm images:bom -- --release vX.Y.Z --owner <owner> --out dist/foundry-images-bom.json` emits a deterministic JSON BOM, its `.sha256` checksum, and ready-to-use Kustomize `images:` overrides for downstream overlays.

### B. Public GitHub vs. Private Forgejo Attestation
1. **Public GitHub Releases ([`.github/workflows/release-images-bom.yml`](../../.github/workflows/release-images-bom.yml)):**
   - Uses GitHub-native **`actions/attest@v4`** (`id-token: write`, `attestations: write`, `packages: write`, `push-to-registry: true`) to sign both `foundry-images-bom.json` and every mirrored GHCR digest with a `https://foundry.ks.systems/mirror-provenance/v1` predicate — zero `cosign` binary required, verifiable anywhere via `gh attestation verify`.
2. **Private Forgejo Actions ([`docs/runbooks/k8s/base/files/buildx-oci.yaml`](../../docs/runbooks/k8s/base/files/buildx-oci.yaml) & [`docs/runbooks/k8s/base/files/release-images-bom.yaml`](../../docs/runbooks/k8s/base/files/release-images-bom.yaml)):**
   - First-party container builds attach native BuildKit `--provenance=mode=max --sbom=true` OCI attestations automatically.
   - Private cryptographic signing uses KMS-backed `cosign attest --key "$COSIGN_KEY" --tlog-upload=false` (e.g., Vault/OpenBao Transit KMS via Forgejo Actions OIDC), skipping public transparency logs so private repository names and internal URLs never leak. When `secrets.COSIGN_KEY` is unset, the step cleanly no-ops as a stub so workflows remain runnable out of the box.
   - Validated locally offline via `pnpm act:release-bom` (`./scripts/run-act.sh release-images-bom`).
