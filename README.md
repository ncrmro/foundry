# Foundry

Declarative Forgejo + Actions stack, portable LCD workflows (`ATIF-v1.8` / `eval-dag-v1`), native Playwright E2E suite, and Kustomize Kubernetes manifests.

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) — Human contributor guide, local verification gates, and conventions (mirrors the auto-read agent contract in [AGENTS.md](AGENTS.md))
- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core RFC 2119 requirements contract
- [docs/action-platforms.md](docs/action-platforms.md) — Portable Lowest-Common-Denominator (LCD) Actions architecture & platform matrix
- [docs/usecases/](docs/usecases/) — Standalone monotonic `USC-NNNN` use-case specifications
- [docs/runbook.md](docs/runbook.md) — Grafana/Mimir OTEL queries, Keystone-agnostic Envoy AI Gateway / Codex / Kueue manifests, A/B measurement protocol, and DuckDB `httpfs` RustFS queries
- [docs/storage.md](docs/storage.md) — Single-bucket RustFS, ZFS compression ratios, Envoy edge compression, and OpenZFS 2.4 Fast Dedup guidance
- [docs/ci-limits.md](docs/ci-limits.md) — Runner right-sizing matrix and CI resource budgets
- [docs/changelog/](docs/changelog/) — Verified engineering changelogs and benchmark notes

## Use Cases (`USC-NNNN`)

| ID | Use Case | Document |
| --- | --- | --- |
| `USC-0001` | Verified Core Use Cases | [`USC-0001-core-use-cases.md`](docs/usecases/USC-0001-core-use-cases.md) |
| `USC-0002` | ChatOps Pattern: `/slash` Commands & `@mentions` | [`USC-0002-chatops-slash-mentions.md`](docs/usecases/USC-0002-chatops-slash-mentions.md) |
| `USC-0003` | Research DAG Map-Reduce as a "Free Eval" | [`USC-0003-research-dag-map-reduce.md`](docs/usecases/USC-0003-research-dag-map-reduce.md) |
| `USC-0004` | Presence-Aware Dual-Node Topology & Multi-Harness Routing | [`USC-0004-presence-aware-dual-node-routing.md`](docs/usecases/USC-0004-presence-aware-dual-node-routing.md) |
| `USC-0005` | Standardized Foundry Measurement Benchmarks | [`USC-0005-measurement-benchmarks.md`](docs/usecases/USC-0005-measurement-benchmarks.md) |
| `USC-0006` | Daily Database → DuckDB Parquet Sync on RustFS | [`USC-0006-daily-duckdb-parquet-sync.md`](docs/usecases/USC-0006-daily-duckdb-parquet-sync.md) |
| `USC-0007` | Downstream OS & Services Integration Contract | [`USC-0007-downstream-os-services-contract.md`](docs/usecases/USC-0007-downstream-os-services-contract.md) |
| `USC-0008` | Constrained Hill Climbing & Automated RSI Guardrails | [`USC-0008-constrained-hill-climbing-rsi.md`](docs/usecases/USC-0008-constrained-hill-climbing-rsi.md) |
| `USC-0009` | OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS | [`USC-0009-oci-registry-buildx-nix-cache.md`](docs/usecases/USC-0009-oci-registry-buildx-nix-cache.md) |
| `USC-0010` | Code Reaper — Scheduled & Manual Dead-Code Hygiene | [`USC-0010-code-reaper.md`](docs/usecases/USC-0010-code-reaper.md) |
| `USC-0011` | Retag-Only Container Image BOM, Provenance & Attestation | [`USC-0011-retag-image-bom-attestation.md`](docs/usecases/USC-0011-retag-image-bom-attestation.md) |
| `USC-0012` | Issue-Anchored Monotonic Artifact Prefixes & Cross-Repo Lineage | [`USC-0012-monotonic-artifact-prefixes.md`](docs/usecases/USC-0012-monotonic-artifact-prefixes.md) |

## Architecture

- **Docker Compose (`compose/`)**:
  - `forgejo` (`codeberg.org/forgejo/forgejo:17.0.2`, SQLite3, Actions enabled, standard password/token auth)
  - `forgejo-runner` (`data.forgejo.org/forgejo/runner:13.0.0`, rootless `self-hosted:host`, auto-registered via zero-dep Node.js ESM `compose/bootstrap.mjs`)
- **Declarative Identities, Reconciler & Provisioner (`config/identities.json`, `config/repos.json`, `config/images.json`, `scripts/`)**:
  - Single source of truth (symlinked to `docs/runbooks/k8s/base/files/`) managing `foundry-admin/wiki` and `foundry-admin/research` (`CODEOWNERS`, labels, YAML issue templates, LCD Actions workflows, and `main` branch protection).
  - *Note on username*: Forgejo reserves `admin` for `/admin/*` site routes, so Foundry defaults to `foundry-admin` (overridable via `FORGEJO_ADMIN_USER`).
- **Hermetic Local Workflow Loop (`nektos/act` + `ATIF-v1.8`)**:
  - `pnpm act:all` executes all LCD Actions workflows offline (`scripts/run-act.sh`) and validates emitted `ATIF-v1.8` + `eval-dag-v1` artifacts via `scripts/validate-atif.mjs`.
- **Playwright E2E (`e2e/` in pnpm workspace)**:
  - Native per-test isolated `e2e-<worker>-<hex>` non-admin user fixtures (`e2e/src/fixtures.ts`, zero `foundry-admin` browser logins) + boxed `test.step` POM (`e2e/src/pom/forgejo.page.ts`).
  - Dedicated cross-repo release lane (`pnpm test:e2e:release`) exercising `product` → `workshop` → `marketing` with downloadable Forgejo Release Assets and SHA-256 verification.
  - Native single-bundle evidence under `e2e/evidence/<release-id>/` (`report/index.html`, `results.json`, `screenshots/*.png`, `artifacts/` with videos, traces, and optional Lighthouse JSON/HTML).
- **Reference Runbooks (`docs/runbooks/`)**:
  - `docs/runbooks/k8s/`: PSA `restricted` rootless Forgejo + single-bucket RustFS Kustomize reference manifests (`base/`, `components/rustfs/`, `overlays/dev/`, `overlays/dev-kata/`).
  - `docs/runbooks/grafana/`: Standardized 12-panel Foundry observability dashboard (`foundry-observability-dashboard.json`).
  - `docs/runbooks/duckdb/evals/`: Verified DuckDB `httpfs` SQL macro library (`pnpm sql:check`).

## Quickstart

```bash
# 1. Bring up Forgejo, Actions runner, and reconcile repos
./compose/bootstrap.mjs

# 2. Validate types, ATIF-v1.8 / eval-dag-v1 schemas, and offline nektos/act DAGs
pnpm install
pnpm typecheck
pnpm validate:atif
pnpm act:all

# 3. Run Playwright E2E (core lane, release lane, multi-model evals, or with Lighthouse)
pnpm test:e2e
pnpm test:e2e:release
pnpm test:e2e:evals
# Live multi-model eval matrix via Envoy AI Gateway:
# AI_GATEWAY_URL=https://ai-gateway.foundry.example.internal \
# AI_GATEWAY_TOKEN=... \
# EVAL_MODELS="oracle,personal/workstation/nemotron-nano-9b-v2,personal/spark-cluster-0/GLM-5.3-Flash-EXL3" \
# pnpm test:e2e:evals
pnpm test:e2e:lighthouse

# 4. Full cold-start + idempotency + live drift + evidence smoke test
pnpm smoke

# 5. Render Kubernetes manifests with Kustomize
kubectl kustomize docs/runbooks/k8s/base
kubectl kustomize docs/runbooks/k8s/overlays/dev
kubectl kustomize docs/runbooks/k8s/overlays/dev-kata
```
