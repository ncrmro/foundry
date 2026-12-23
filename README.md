# Foundry

Foundry is a self-hosted Git, CI, and S3-compatible artifact stack you can run on one machine with Docker Compose.

## Support Matrix

| Surface | Status | Location |
| --- | --- | --- |
| Forgejo + Docker Compose | **Supported** | [`compose/`](compose/) · [`docs/docker-compose.services.md`](docs/docker-compose.services.md) |
| Local `nektos/act` workflow examples | Progressive disclosure / example only | [`actions/workflows/`](actions/workflows/) · [`scripts/run-act.sh`](scripts/run-act.sh) |
| Kubernetes (Kustomize) | Reference example | [`docs/runbooks/k8s/`](docs/runbooks/k8s/) · [`docs/kubernetes.services.md`](docs/kubernetes.services.md) |
| Grafana dashboard | Reference example | [`docs/runbooks/grafana/`](docs/runbooks/grafana/) |
| GitHub Actions | Not supported | [`.github/`](.github/) is optional release automation only |

Only **Forgejo + Docker Compose** is a committed, maintained runtime. Everything else is provided as progressive-disclosure examples you can adapt to your own environment (see [`CONTRIBUTING.md`](CONTRIBUTING.md#scope-and-support-boundaries)).

## Getting Started with Docker Compose

You only need Docker with `docker compose` to bring up the stack. Run all commands from the repository root.

### 1. Start the stack

```bash
docker compose -f compose/compose.yaml up -d
```

This starts three containers on `127.0.0.1`:

- **RustFS** (`http://127.0.0.1:9000`) — S3-compatible object storage
- **Forgejo** (`http://127.0.0.1:3000`, SSH on `127.0.0.1:2222`) — Git hosting, issues, pull requests, packages, and Actions
- **Forgejo Runner** — executes Forgejo Actions workflows

### 2. Verify it is running

```bash
docker compose -f compose/compose.yaml ps
curl -fsS http://127.0.0.1:3000/api/v1/version
```

Open <http://127.0.0.1:3000> in your browser to see the Forgejo web UI.

For full service details, ports, volumes, optional registry mirror (`--profile mirror`), and local-development security defaults, see [`docs/docker-compose.services.md`](docs/docker-compose.services.md).

### 3. Provision users, runner, and sample workflows

To automatically create the local admin account, register the Actions runner, create the `foundry` S3 bucket, and seed sample repositories and workflows, follow the full walkthrough in [`docs/quickstart.md`](docs/quickstart.md) (starting with `./compose/bootstrap.mjs`).

### 4. Stop or reset

```bash
docker compose -f compose/compose.yaml down      # stop; keep all data
docker compose -f compose/compose.yaml down -v   # reset; permanently delete all stack data
```

## Use Cases

| ID | Use Case | Document |
| --- | --- | --- |
| `USC-0001` | Verified Core Use Cases | [`USC-0001-core-use-cases.md`](docs/usecases/USC-0001-core-use-cases.md) |
| `USC-0002` | ChatOps Pattern: `/slash` Commands & `@mentions` | [`USC-0002-chatops-slash-mentions.md`](docs/usecases/USC-0002-chatops-slash-mentions.md) |
| `USC-0003` | Research DAG Map-Reduce as a "Free Eval" | [`USC-0003-research-dag-map-reduce.md`](docs/usecases/USC-0003-research-dag-map-reduce.md) |
| `USC-0004` | Presence-Aware Dual-Node Topology & Multi-Harness Routing | [`USC-0004-presence-aware-dual-node-routing.md`](docs/usecases/USC-0004-presence-aware-dual-node-routing.md) |
| `USC-0005` | Standardized Foundry Measurement Benchmarks | [`USC-0005-measurement-benchmarks.md`](docs/usecases/USC-0005-measurement-benchmarks.md) |
| `USC-0006` | Daily Database → Parquet Sync on RustFS | [`USC-0006-daily-duckdb-parquet-sync.md`](docs/usecases/USC-0006-daily-duckdb-parquet-sync.md) |
| `USC-0007` | Downstream OS & Services Integration Contract | [`USC-0007-downstream-os-services-contract.md`](docs/usecases/USC-0007-downstream-os-services-contract.md) |
| `USC-0008` | Constrained Hill Climbing & Automated RSI Guardrails | [`USC-0008-constrained-hill-climbing-rsi.md`](docs/usecases/USC-0008-constrained-hill-climbing-rsi.md) |
| `USC-0009` | OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS | [`USC-0009-oci-registry-buildx-nix-cache.md`](docs/usecases/USC-0009-oci-registry-buildx-nix-cache.md) |
| `USC-0010` | Code Reaper — Scheduled & Manual Dead-Code Hygiene | [`USC-0010-code-reaper.md`](docs/usecases/USC-0010-code-reaper.md) |
| `USC-0011` | Retag-Only Container Image BOM, Provenance & Attestation | [`USC-0011-retag-image-bom-attestation.md`](docs/usecases/USC-0011-retag-image-bom-attestation.md) |
| `USC-0012` | Issue-Anchored Monotonic Artifact IDs | [`USC-0012-monotonic-artifact-prefixes.md`](docs/usecases/USC-0012-monotonic-artifact-prefixes.md) |
| `USC-0013` | Data-Lake ETL Repository on Forgejo & RustFS | [`USC-0013-datalake-etl-repository.md`](docs/usecases/USC-0013-datalake-etl-repository.md) |

## Documentation

- [docs/quickstart.md](docs/quickstart.md) — Automated bootstrap, offline `act` workflows, Playwright E2E tests, and live model evals
- [docs/docker-compose.services.md](docs/docker-compose.services.md) — Docker Compose services, ports, volumes, and local-dev defaults
- [docs/kubernetes.services.md](docs/kubernetes.services.md) — Kubernetes reference architecture and `ks.systems/services` integration
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development setup, checks, and how to add use cases, workflows, and images
- [AGENTS.md](AGENTS.md) — Repository rules for coding agents and contributors
- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core requirements
- [docs/action-platforms.md](docs/action-platforms.md) — Workflow portability and platform differences
- [docs/storage.md](docs/storage.md) — Bucket layout, compression, and ZFS guidance
- [docs/runbook.md](docs/runbook.md) — Telemetry, AI gateway, and measurement operations
- [docs/ci-limits.md](docs/ci-limits.md) — Runner sizing and CI resource budgets
- [docs/changelog/](docs/changelog/) — Engineering notes and benchmark results
