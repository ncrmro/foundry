# Foundry

Declarative Forgejo + Actions stack, native Playwright E2E suite, and Kustomize Kubernetes manifests.

See [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) for the core requirements contract.

## Architecture

- **Docker Compose (`deploy/compose/`)**:
  - `forgejo` (`codeberg.org/forgejo/forgejo:17.0.2`, SQLite3, Actions enabled, standard password/token auth)
  - `forgejo-runner` (`data.forgejo.org/forgejo/runner:13.0.0`, rootless `self-hosted:host`, auto-registered via `deploy/compose/bootstrap.mjs`)
- **Declarative Repo Reconciler & Auditor (`scripts/reconcile-repos.mjs` + `config/repos.json`)**:
  - Single source of truth (symlinked to `deploy/k8s/base/files/`) managing `foundry-admin/wiki` and `foundry-admin/research` (`CODEOWNERS`, YAML issue templates, and `main` branch protection).
  - *Note on username*: Forgejo reserves `admin` for `/admin/*` site routes, so Foundry defaults to `foundry-admin` (overridable via `FORGEJO_ADMIN_USER`).
- **Playwright E2E (`e2e/` in pnpm workspace)**:
  - Uses Playwright `storageState` password login (`e2e/tests/auth.setup.ts`) + boxed POM steps (`e2e/src/pom/forgejo.page.ts`) reading expected metadata from `config/repos.json`.
  - Native single-bundle evidence under `e2e/evidence/<release-id>/` (`report/index.html`, `results.json`, `artifacts/` with videos, traces, milestone screenshots, and optional Lighthouse JSON/HTML).
- **Kubernetes Manifests (`deploy/k8s/`)**:
  - `base/`: Forgejo StatefulSet (native `httpGet` probes, `automountServiceAccountToken: false`), ClusterIP Service, reconcile Job, and non-retrying interval audit CronJob (`backoffLimit: 0`).
  - `overlays/dev/`: runtime-agnostic `ncrmro-development` overlay + narrowed RBAC (secrets injected out-of-band; see `secret-dev.yaml.example`).
  - `overlays/dev-kata/`: additive Kata Containers overlay (`runtimeClassName: kata`).

## Quickstart

```bash
# 1. Bring up Forgejo, Actions runner, and reconcile repos
./deploy/compose/bootstrap.mjs

# 2. Run Playwright E2E (fast dev loop, native evidence bundle, or with Lighthouse)
pnpm install
pnpm test:e2e
pnpm test:e2e:evidence
pnpm test:e2e:lighthouse

# 3. Full cold-start + idempotency + live drift + evidence smoke test
pnpm smoke

# 4. Render Kubernetes manifests with Kustomize
kubectl kustomize deploy/k8s/base
kubectl kustomize deploy/k8s/overlays/dev
kubectl kustomize deploy/k8s/overlays/dev-kata
```
