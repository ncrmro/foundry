# Foundry

Declarative Forgejo + Actions stack, Playwright E2E suite, and Kustomize Kubernetes manifests.

## Architecture

- **Docker Compose (`deploy/compose/`)**:
  - `forgejo` (`codeberg.org/forgejo/forgejo:17.0.2`, SQLite3, Actions enabled)
  - `forgejo-proxy` (`nginx:1.27-alpine`):
    - Clean API/Git/Web endpoint on `${BIND_HOST:-127.0.0.1}:3000` (strips caller-supplied autologin headers)
    - Zero-auth admin gateway strictly pinned to `127.0.0.1:3001`
  - `forgejo-runner` (`data.forgejo.org/forgejo/runner:13.0.0`, auto-registered via `deploy/compose/bootstrap.sh`)
- **Declarative Repo Reconciler & Auditor (`scripts/reconcile-repos.py` + `config/repos.json`)**:
  - Idempotently creates and audits `foundry-admin/wiki` and `foundry-admin/research` (settings, `CODEOWNERS`, and `main` branch protection).
  - Supports `--mode reconcile` (create/remediate drift) and `--mode audit` (read-only drift check, exits `2` on drift).
  - *Note on username*: Forgejo hardcodes `admin` as a reserved username (colliding with `/admin/*` site administration routes), so Foundry defaults to `foundry-admin` (overridable via `FORGEJO_ADMIN_USER`).
- **Playwright E2E (`e2e/` in pnpm workspace)**:
  - Forgejo Page Object Model (`e2e/src/pom/forgejo.page.ts`)
  - `e2e/tests/wiki.spec.ts` and `e2e/tests/research.spec.ts` testing zero-auth proxy login, repo metadata, `CODEOWNERS`, branch protection, Actions & online runner status, and completing an issue using each repo's declarative YAML issue template (`.forgejo/ISSUE_TEMPLATE/wiki-entry.yaml` and `.forgejo/ISSUE_TEMPLATE/research-question.yaml`).
  - **Standardized Release Evidence (`e2e/evidence/<release-id>/`)**: controlled by `E2E_RELEASE_ID` (default `latest`) or `E2E_EVIDENCE_DIR`:
    - `manifest.json` — aggregated index of scenarios, issue URLs, and artifact paths
    - `screenshots/<slug>/01..07-*.png` — numbered milestone screenshots
    - `videos/<slug>.webm` — full scenario recordings
    - `hars/<slug>.har` — sanitized HTTP archives (cookies & auth headers redacted)
    - `traces/<slug>.zip` — Playwright trace archives
- **Kubernetes Manifests (`deploy/k8s/`)**:
  - `base/`: StatefulSet (Forgejo + loopback-bound zero-auth proxy + Actions runner), ClusterIP Service (clean port only), Helm-style post-install/post-upgrade reconcile Job, interval audit CronJob, and least-privilege ServiceAccounts (`automountServiceAccountToken: false`).
  - `overlays/dev/`: targets `ncrmro-development` with `runtimeClassName: kata`, namespace-scoped least-privilege RBAC, and dev secret template.
  - `overlays/dev-podman/`: targets `ncrmro-development` without `runtimeClassName: kata` for Podman VM / standard runtime dev testing.

## Quickstart

```bash
# 1. Bring up Forgejo, zero-auth proxy, Actions runner, and reconcile repos
./deploy/compose/bootstrap.sh

# 2. Re-run idempotent reconcile or read-only audit
source .local/dev-auth.env
python3 scripts/reconcile-repos.py --spec config/repos.json --mode reconcile
python3 scripts/reconcile-repos.py --spec config/repos.json --mode audit

# 3. Run Playwright E2E suite (fast dev loop, release evidence, diagnostic, or fresh cold-start)
pnpm install
pnpm test:e2e              # warm + fast dev loop (~4s total)
pnpm test:e2e:evidence     # warm + screenshots, video, sanitized HAR, trace, manifest.json
pnpm test:e2e:diagnostic   # evidence + CDP memory, Lighthouse reports, container RSS
pnpm test:e2e:reset        # delete & re-reconcile repos + Playwright
pnpm test:e2e:fresh        # full `compose down -v` + bootstrap.sh + drift check + evidence E2E

# 4. Render Kubernetes manifests with Kustomize
kubectl kustomize deploy/k8s/base
kubectl kustomize deploy/k8s/overlays/dev
kubectl kustomize deploy/k8s/overlays/dev-podman
```
