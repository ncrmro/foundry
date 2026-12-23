# Foundry Agent Instructions (`AGENTS.md`)

Foundry is a narrow, host-agnostic reference distribution for self-hosted Git + Actions + single-bucket RustFS object storage + DuckDB `httpfs` analytics. Keep it minimal, portable, and free of downstream hostnames, org secrets, or cluster-specific identifiers.

## 1. Usecase & Workflow Convention

Every capability shipped in Foundry MUST follow this four-part contract:

1. **Single source of truth for workflows:** Author all Forgejo/Foundry workflows in `deploy/k8s/base/files/<name>.yaml`. When a workflow is exercised locally by `nektos/act`, expose it at `actions/workflows/<name>.yaml` via a relative symlink (`../../deploy/k8s/base/files/<name>.yaml`) and register a fixture event under `examples/act-events/<name>.json` + `scripts/run-act.sh`.
2. **Document every use case under `docs/usecases/` with a monotonic `USC-NNNN` ID:** Assign the next zero-padded identifier (`USC-0001`, `USC-0002`, …; never renumber or reuse an ID), create `docs/usecases/USC-NNNN-<slug>.md` headed `# USC-NNNN: <Title>` describing the trigger/flow, storage/security boundaries, and operational value, and register it in `docs/usecases/README.md` and the Use Cases table in `README.md` before considering the feature complete. Human-facing contributor guidance lives in [`CONTRIBUTING.md`](CONTRIBUTING.md).
3. **Zero personal or host identifiers:** Never commit personal domains, cluster names, Tailscale IPs, or downstream overlay details into `foundry`. Downstream clusters consume Foundry via thin Kustomize overlays.
4. **Deterministic verification gate:** Every change must pass its corresponding local gate (`pnpm images:check`, `pnpm sql:check`, `pnpm act:release-bom`, `pnpm validate:atif`, or `pnpm test:e2e`).

## 2. Retag-Only Image Pinning, BOM & Attestation Convention

- **Retag, never rebuild:** Foundry ships zero custom Dockerfiles. All container images in `deploy/` and `examples/` MUST be pinned by exact multi-arch `@sha256:` digest and registered in [`deploy/images.json`](deploy/images.json). Enforce with `pnpm images:check`.
- **Lossless GHCR mirror URI hierarchy:** Mirror upstream images bit-for-bit (`crane copy`, preserving upstream `@sha256:` digests) under:
  ```text
  ghcr.io/<owner>/foundry/<upstream-registry>/<upstream-path>:<tag>@<digest>
  ```
- **Two-track provenance & attestation:**
  - **Public GitHub releases ([`.github/workflows/release-images-bom.yml`](.github/workflows/release-images-bom.yml)):** Use GitHub-native **`actions/attest@v4`** (`push-to-registry: true`, `subject-name`, `subject-digest`) to sign both `foundry-images-bom.json` and every mirrored GHCR digest without `cosign`.
  - **Private Forgejo Actions ([`deploy/k8s/base/files/buildx-oci.yaml`](deploy/k8s/base/files/buildx-oci.yaml), [`deploy/k8s/base/files/release-images-bom.yaml`](deploy/k8s/base/files/release-images-bom.yaml)):** Emit BuildKit `--provenance=mode=max --sbom=true` automatically on build/push, and sign privately via KMS `cosign attest --key "$COSIGN_KEY" --tlog-upload=false` (avoiding public transparency-log leaks; cleanly stubbed when `secrets.COSIGN_KEY` is unset).

## 3. Storage & Analytics Defaults

- **Single RustFS bucket (`foundry`):** Store `ATIF-v1.8` (`atif*.json`), minimal HAR (`recordHar: { mode: "minimal", content: "omit" }`), and HTML/PNG evidence **uncompressed** so ZFS handles disk compression, Envoy handles on-the-fly `zstd`/`br`/`gzip` on the wire, and DuckDB `httpfs` queries `s3://foundry/pages/**/atif*.json` with zero decompression flags.
- **SQL macro library:** Keep DuckDB analytics queries under `docs/runbooks/duckdb/evals/*.sql` and verify syntax/macros with `pnpm sql:check`.
