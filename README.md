# Foundry

Declarative Forgejo + Actions stack, portable LCD workflows (`ATIF-v1.8` / `eval-dag-v1`), native Playwright E2E suite, and Kustomize Kubernetes manifests.

## Documentation

- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core RFC 2119 requirements contract
- [docs/action-platforms.md](docs/action-platforms.md) — Portable Lowest-Common-Denominator (LCD) Actions architecture & platform matrix
- [docs/usecases.md](docs/usecases.md) — Verified workflows, ChatOps patterns, dual-node presence topology, multi-harness mapping, standardized benchmarks (B1/B2/B3), and downstream OS/services integration contract
- [docs/runbook.md](docs/runbook.md) — Grafana/Mimir OTEL queries, Keystone-agnostic Envoy AI Gateway / Codex / Kueue manifests, A/B measurement protocol, and DuckDB `httpfs` RustFS queries
- [docs/changelog/](docs/changelog/) — Verified engineering changelogs and benchmark notes (latest: [RustFS, HAR/ATIF benchmarking, DuckDB sync & ZFS contract](docs/changelog/2026-12-23T003500Z-rustfs-har-duckdb-zfs-contract.md))

## Architecture

- **Docker Compose (`deploy/compose/`)**:
  - `forgejo` (`codeberg.org/forgejo/forgejo:17.0.2`, SQLite3, Actions enabled, standard password/token auth)
  - `forgejo-runner` (`data.forgejo.org/forgejo/runner:13.0.0`, rootless `self-hosted:host`, auto-registered via zero-dep Node.js ESM `deploy/compose/bootstrap.mjs`)
- **Declarative Identities, Reconciler & Provisioner (`config/identities.json`, `config/repos.json`, `scripts/`)**:
  - Single source of truth (symlinked to `deploy/k8s/base/files/`) managing `foundry-admin/wiki` and `foundry-admin/research` (`CODEOWNERS`, labels, YAML issue templates, LCD Actions workflows, and `main` branch protection).
  - *Note on username*: Forgejo reserves `admin` for `/admin/*` site routes, so Foundry defaults to `foundry-admin` (overridable via `FORGEJO_ADMIN_USER`).
- **Hermetic Local Workflow Loop (`nektos/act` + `ATIF-v1.8`)**:
  - `pnpm act:all` executes all 5 LCD Actions workflows offline (`scripts/run-act.sh`) and validates emitted `ATIF-v1.8` + `eval-dag-v1` artifacts via `scripts/validate-atif.mjs`.
- **Playwright E2E (`e2e/` in pnpm workspace)**:
  - Native per-test isolated `e2e-<worker>-<hex>` non-admin user fixtures (`e2e/src/fixtures.ts`, zero `foundry-admin` browser logins) + boxed `test.step` POM (`e2e/src/pom/forgejo.page.ts`).
  - Dedicated cross-repo release lane (`pnpm test:e2e:release`) exercising `product` → `workshop` → `marketing` with downloadable Forgejo Release Assets and SHA-256 verification.
  - Native single-bundle evidence under `e2e/evidence/<release-id>/` (`report/index.html`, `results.json`, `screenshots/*.png`, `artifacts/` with videos, traces, and optional Lighthouse JSON/HTML).
- **Kubernetes Manifests (`deploy/k8s/`)**:
  - `base/`: PSA `restricted` rootless Forgejo StatefulSet (`automountServiceAccountToken: false`), ClusterIP Service, `node:22-alpine` reconcile Job, and non-retrying audit CronJob (`backoffLimit: 0`).
  - `overlays/dev/`: runtime-agnostic dev overlay (secrets injected out-of-band; see `secret-dev.yaml.example`).
  - `overlays/dev-kata/`: additive Kata Containers overlay (`runtimeClassName: kata`).

## Quickstart

```bash
# 1. Bring up Forgejo, Actions runner, and reconcile repos
./deploy/compose/bootstrap.mjs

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
kubectl kustomize deploy/k8s/base
kubectl kustomize deploy/k8s/overlays/dev
kubectl kustomize deploy/k8s/overlays/dev-kata
```
