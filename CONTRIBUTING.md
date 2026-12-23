# Contributing to Foundry

Welcome to Foundry — a narrow, host-agnostic reference distribution for self-hosted Git + Actions + single-bucket RustFS object storage + DuckDB `httpfs` analytics.

> **Agent & Automation Contract:** Coding agents automatically read [`AGENTS.md`](AGENTS.md). Human contributors and agents follow the same rules below so docs, workflows, and image pins never drift.

## 1. Development Principles

- **Keep Foundry narrow & portable:** Never commit personal domains, cluster names, Tailscale IPs, or downstream overlay specifics. Downstream clusters consume Foundry via thin Kustomize overlays.
- **Retag, never rebuild:** Foundry ships zero custom Dockerfiles. Every container image in `deploy/` and `examples/` must be pinned by exact multi-arch `@sha256:` digest in [`deploy/images.json`](deploy/images.json).
- **Single source of truth for workflows:** Author Forgejo/Foundry workflows in `deploy/k8s/base/files/<name>.yaml`. For workflows exercised locally by `nektos/act`, add a relative symlink under `actions/workflows/<name>.yaml`, an event fixture in `examples/act-events/<name>.json`, and wire it in `scripts/run-act.sh`.

## 2. Documenting New Use Cases (`USC-NNNN`)

Every new capability must be documented before merging:
1. Assign the next monotonic zero-padded identifier (`USC-0012`, `USC-0013`, … — never renumber or reuse an ID).
2. Create `docs/usecases/USC-NNNN-<slug>.md` headed `# USC-NNNN: <Title>` covering the trigger/flow, storage & security boundaries, and operational value.
3. Register the new `USC-NNNN` entry in [`docs/usecases/README.md`](docs/usecases/README.md) and the Use Cases table in [`README.md`](README.md).
4. Record significant engineering milestones or benchmark results as timestamped notes under [`docs/changelog/`](docs/changelog/).

## 3. Local Verification Gates

Run the checks relevant to your change before pushing:

```bash
pnpm images:check      # Verify all deploy/ and examples/ images are @sha256:-pinned in deploy/images.json
pnpm sql:check         # Verify DuckDB httpfs analytics SQL macros under docs/runbooks/duckdb/evals/
pnpm validate:atif     # Validate ATIF-v1.8 / eval-dag-v1 schemas
pnpm act:release-bom   # Exercise release-images-bom workflow offline via nektos/act
pnpm act:all           # Exercise all LCD Actions workflows offline via nektos/act
pnpm typecheck         # Type-check Playwright E2E workspace
pnpm test:e2e          # Run native Playwright E2E suite against local Compose stack
```

## 4. Releases & Attestations

- **Public GitHub releases:** [`.github/workflows/release-images-bom.yml`](.github/workflows/release-images-bom.yml) copies pinned multi-arch images bit-for-bit (`crane copy`) to `ghcr.io/<owner>/foundry/<upstream-registry>/<upstream-path>:<tag>@<digest>` and signs both `foundry-images-bom.json` and every mirrored digest using GitHub-native `actions/attest@v4` (`push-to-registry: true`).
- **Private Forgejo Actions:** [`deploy/k8s/base/files/buildx-oci.yaml`](deploy/k8s/base/files/buildx-oci.yaml) emits BuildKit `--provenance=mode=max --sbom=true` automatically, with an opt-in KMS `cosign attest --key "$COSIGN_KEY" --tlog-upload=false` hook that keeps private metadata off public transparency logs.
