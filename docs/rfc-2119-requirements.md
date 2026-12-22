# Foundry RFC 2119 Requirements

The key words **MUST**, **MUST NOT**, **SHOULD**, and **MAY** in this document are to be interpreted as described in [RFC 2119](https://datatracker.ietf.org/doc/html/rfc2119).

## Stack & Authentication

1. **Idempotent Bootstrap:** `deploy/compose/bootstrap.mjs` **MUST** converge a working Forgejo instance, rootless Actions runner, and reconciled repositories in one idempotent command, storing local credentials only in a gitignored `0600` file.
2. **No Reverse-Proxy Auth Bypass:** Forgejo **MUST** enforce standard password/token authentication across both Compose and Kubernetes (Playwright uses `storageState` password login) so Actions runner workloads **MUST NOT** have any unauthenticated admin path.

## Declarative Reconciler

3. **Single Source of Truth:** `config/repos.json` (symlinked to `deploy/k8s/base/files/repos.json`) **MUST** be the sole declaration of managed repositories, files (including `CODEOWNERS` and issue templates), and branch protection—consumed without drift by Compose, Kubernetes, and E2E.
4. **Idempotency & Non-Destructiveness:** `--mode reconcile` **MUST** converge declared state with zero writes on a second pass and **MUST NOT** delete undeclared repositories or overwrite unmanaged files.
5. **Read-Only Audit Contract:** `--mode audit` **MUST NOT** mutate state and **MUST** exit `0` when in sync, `2` on drift, and `1` on operational error.
6. **Zero-Dependency Runtime:** `scripts/reconcile-repos.mjs` and `deploy/compose/bootstrap.mjs` **MUST** use only the Node.js standard library.

## E2E & Evidence

7. **Native Playwright Evidence:** Evidence capture **MUST** use Playwright's built-in `video`, `trace`, `screenshot`, `testInfo.attach`, and `html`/`json` reporters in a single gitignored output directory (`e2e/evidence/<release-id>/`). Opt-in Lighthouse audits (`E2E_LIGHTHOUSE=1`) **MUST** attach their reports into the same bundle.
8. **Spec-Driven Coverage:** E2E tests **MUST** verify authentication, runner online status, repository metadata/policies read from `config/repos.json`, and end-to-end issue creation through each repository's declarative YAML issue template.
9. **Safe Lifecycle Separation:** Ordinary E2E runs **MUST NOT** destroy volumes, delete repositories, or mutate drift; cold-start and drift-injection verification **MAY** run via `scripts/smoke.sh`.

## Kubernetes

10. **Deployable Manifests Only:** Every committed Kustomize overlay **MUST** build cleanly (`kubectl kustomize`), probe the pod itself, and **MUST NOT** include placeholder `Secret` resources or deadlocked workloads.
11. **Hardened Namespace Sandbox:** Every user or resident namespace **MUST** grant wide freedom inside its own namespace (via a namespace-scoped `RoleBinding` to built-in `ClusterRole/admin`) while enforcing un-bypassable Pod Security Admission `restricted`, a tight `ResourceQuota` + `LimitRange`, and default-deny cross-namespace `NetworkPolicy`. Workload `ServiceAccount`s **MUST** set `automountServiceAccountToken: false`, audit CronJobs **MUST NOT** retry drift exit code `2`, and runtime-specific settings (e.g., `runtimeClassName: kata`) **SHOULD** be added in dedicated overlays (`overlays/dev-kata`).
