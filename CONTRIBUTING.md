# Contributing to Foundry

Welcome to Foundry — a narrow, host-agnostic reference distribution for **Forgejo + Docker Compose (`compose/`)** with single-bucket RustFS object storage and DuckDB `httpfs` analytics.

> **Agent & Automation Contract:** Coding agents automatically read [`AGENTS.md`](AGENTS.md). Human contributors and agents follow the same rules below so docs, workflows, and image pins never drift.

## 1. Scope & Development Principles

- **Forgejo + Docker Compose first:** The directly supported local runtime is [`compose/`](compose/) + Forgejo Actions (`nektos/act`). Kubernetes manifests ([`docs/runbooks/k8s/`](docs/runbooks/k8s/)) and Grafana dashboards ([`docs/runbooks/grafana/`](docs/runbooks/grafana/)) live under `docs/runbooks/` as reference blueprints for downstream cluster overlays.
- **No direct GitHub support at this time:** Keep workflows portable and Lowest-Common-Denominator (LCD) — standard `workflow_dispatch`, POSIX shell steps, `type=s3` Buildx caching, and OCI standards — to reduce bespokeness with GitHub without taking on GitHub-specific runtime dependencies.
- **Keep Foundry narrow & portable:** Never commit personal domains, cluster names, Tailscale IPs, or downstream overlay specifics.
- **Retag, never rebuild:** Foundry ships zero custom Dockerfiles. Every container image in `compose/`, `docs/runbooks/k8s/`, and `examples/` must be pinned by exact multi-arch `@sha256:` digest in [`config/images.json`](config/images.json).
- **Single source of truth for workflows:** Author Forgejo/Foundry workflows in `docs/runbooks/k8s/base/files/<name>.yaml`. For workflows exercised locally by `nektos/act`, add a relative symlink under `actions/workflows/<name>.yaml`, an event fixture in `examples/act-events/<name>.json`, and wire it in `scripts/run-act.sh`.

## 2. Documenting New Use Cases (`USC-NNNN`)

Every new capability must be documented before merging:
1. Assign the next monotonic zero-padded identifier (`USC-0012`, `USC-0013`, … — never renumber or reuse an ID).
2. Create `docs/usecases/USC-NNNN-<slug>.md` headed `# USC-NNNN: <Title>` covering the trigger/flow, storage & security boundaries, and operational value.
3. Register the new `USC-NNNN` entry in the Use Cases table in [`README.md`](README.md).
4. Record significant engineering milestones or benchmark results as timestamped notes under [`docs/changelog/`](docs/changelog/).

## 3. Local Verification Gates

Run the checks relevant to your change before pushing:

```bash
pnpm images:check      # Verify all compose/, docs/runbooks/k8s/, and examples/ images are @sha256:-pinned in config/images.json
pnpm sql:check         # Verify DuckDB httpfs analytics SQL macros under docs/runbooks/duckdb/evals/
pnpm validate:atif     # Validate ATIF-v1.8 / eval-dag-v1 schemas
pnpm act:release-bom   # Exercise release-images-bom workflow offline via nektos/act
pnpm act:all           # Exercise all LCD Actions workflows offline via nektos/act
pnpm typecheck         # Type-check Playwright E2E workspace
pnpm test:e2e          # Run native Playwright E2E suite against local Compose stack
```
