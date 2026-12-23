# Foundry Agent Instructions (`AGENTS.md`)

Foundry is a narrow, host-agnostic reference distribution for **Forgejo + Docker Compose (`compose/`)** with single-bucket RustFS object storage and DuckDB `httpfs` analytics. Keep it minimal, portable, and free of downstream hostnames, org secrets, or cluster-specific identifiers.

## 1. Supported Scope & Anti-Bespokeness Boundary

- **Primary supported runtime:** **Forgejo + Docker Compose (`compose/`)** and local offline **`nektos/act`** validation (`scripts/run-act.sh`).
- **Reference runbooks only for K8s & Grafana:** Kubernetes Kustomize manifests live under [`docs/runbooks/k8s/`](docs/runbooks/k8s/) and Grafana dashboards under [`docs/runbooks/grafana/`](docs/runbooks/grafana/) as portable reference blueprints for downstream cluster overlays — do not turn Foundry into a cluster-specific Kubernetes installer.
- **No direct GitHub support at this time:** Do **not** build GitHub-specific features, GitHub Apps, or GitHub-only runtime dependencies (such as `cache-from: type=gha` or GitHub-only REST APIs) into Foundry. Reduce bespokeness with GitHub by keeping every workflow strictly Lowest-Common-Denominator (LCD) — standard `workflow_dispatch`, POSIX shell steps, `type=s3` Buildx caching, and OCI standards — so workflows execute identically on Forgejo Actions and local `nektos/act`. (Any `.github/` workflow is strictly optional release-mirroring glue, never a required runtime dependency.)

## 2. Usecase & Workflow Convention

Every capability shipped in Foundry MUST follow this four-part contract:

1. **Single source of truth for workflows:** Author all Forgejo/Foundry workflows in `docs/runbooks/k8s/base/files/<name>.yaml`. When a workflow is exercised locally by `nektos/act`, expose it at `actions/workflows/<name>.yaml` via a relative symlink (`../../docs/runbooks/k8s/base/files/<name>.yaml`) and register a fixture event under `examples/act-events/<name>.json` + `scripts/run-act.sh`.
2. **Document every use case under `docs/usecases/` with a monotonic `USC-NNNN` ID:** Assign the next zero-padded identifier (`USC-0001`, `USC-0002`, …; never renumber or reuse an ID), create `docs/usecases/USC-NNNN-<slug>.md` headed `# USC-NNNN: <Title>` describing the trigger/flow, storage/security boundaries, and operational value, and register it in the Use Cases table in `README.md` before considering the feature complete. Human-facing contributor guidance lives in [`CONTRIBUTING.md`](CONTRIBUTING.md).
3. **Zero personal or host identifiers:** Never commit personal domains, cluster names, Tailscale IPs, or downstream overlay details into `foundry`. Downstream clusters consume Foundry via thin Kustomize overlays.
4. **Deterministic verification gate:** Every change must pass its corresponding local gate (`pnpm images:check`, `pnpm sql:check`, `pnpm act:release-bom`, `pnpm validate:atif`, or `pnpm test:e2e`).

## 3. Retag-Only Image Pinning, BOM & Attestation Convention

- **Retag, never rebuild:** Foundry ships zero custom Dockerfiles. All container images in `compose/`, `docs/runbooks/k8s/`, and `examples/` MUST be pinned by exact multi-arch `@sha256:` digest and registered in [`config/images.json`](config/images.json). Enforce with `pnpm images:check`.
- **Lossless OCI mirror URI hierarchy:** Mirror upstream images bit-for-bit (`crane copy`, preserving upstream `@sha256:` digests) under:
  ```text
  ghcr.io/<owner>/foundry/<upstream-registry>/<upstream-path>:<tag>@<digest>
  ```
- **Private-first provenance & attestation:**
  - **Forgejo Actions (primary — [`buildx-oci.yaml`](docs/runbooks/k8s/base/files/buildx-oci.yaml), [`release-images-bom.yaml`](docs/runbooks/k8s/base/files/release-images-bom.yaml)):** Emit BuildKit `--provenance=mode=max --sbom=true` automatically on build/push, and sign privately via KMS `cosign attest --key "$COSIGN_KEY" --tlog-upload=false` (avoiding public transparency-log leaks; cleanly stubbed when `secrets.COSIGN_KEY` is unset).
  - **Optional public mirror releases ([`.github/workflows/release-images-bom.yml`](.github/workflows/release-images-bom.yml)):** Uses `actions/attest@v4` (`push-to-registry: true`, `subject-name`, `subject-digest`) when publishing public release mirrors to GHCR.

## 4. Storage & Analytics Defaults

- **Single RustFS bucket (`foundry`):** Store `ATIF-v1.8` (`atif*.json`), minimal HAR (`recordHar: { mode: "minimal", content: "omit" }`), and HTML/PNG evidence **uncompressed** so ZFS handles disk compression, Envoy handles on-the-fly `zstd`/`br`/`gzip` on the wire, and DuckDB `httpfs` queries `s3://foundry/pages/**/atif*.json` with zero decompression flags.
- **SQL macro library:** Keep DuckDB analytics queries under `docs/runbooks/duckdb/evals/*.sql` and verify syntax/macros with `pnpm sql:check`.
