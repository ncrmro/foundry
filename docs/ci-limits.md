# Foundry CI Runner Limits, Resource Utilization & Standardized Actions

This document defines Foundry's right-sized Kubernetes runner profiles, namespace `LimitRange` guardrails, and the 8 standardized Lowest-Common-Denominator (LCD) Actions workflows maintained in `docs/runbooks/k8s/base/files/`.

---

## 1. Runner Profile Right-Sizing Matrix

Separating heavy untrusted microVM workloads (`forgejo-kata`) from lightweight I/O-bound workflows (`ubuntu-slim` under a Kubernetes `ValidatingAdmissionPolicy`) prevents lightweight API/LLM/release/pages jobs from locking `8 GiB` Kata slots.

| Runner Profile | Runtime & Isolation | Recommended Capacity | Job Request (CPU / RAM) | Job Limit (CPU / RAM) | Worst-Case Reserved RAM | Intended Workloads |
| --- | --- | ---: | --- | --- | ---: | --- |
| **`ubuntu-slim`** | containerd + `ValidatingAdmissionPolicy` (no Kata) | `12` | **`100m` / `512 MiB`** *(down from `2 GiB`)* | `1 CPU` / `2 GiB` *(down from `5 GiB`)* | **`6 GiB`** *(−75% vs `24 GiB`)* | `pages-publish`, `release`, `repos-audit`, `code-reaper`, `research-dag`, `adversarial-prompt-review`, LLM/API orchestration |
| **`ubuntu-latest`** | `forgejo-kata` (microVM) | `6` | `256m` / `4–8 GiB` | `4 CPU` / `12 GiB` | `24–48 GiB` | Untrusted PR code execution, Playwright Chromium E2E, `buildx-oci` multi-stage builds |
| **`nix-builder`** | containerd (dedicated store) | `1` | `500m` / `2 GiB` | `4 CPU` / `12 GiB` | `2 GiB` | Serialized `nix-build-and-cache` flake evaluations and signed S3 closure pushes |
| **`ubuntu-latest-arm`** | containerd (ARM64 / GPU node) | `1` | `256m` / `2 GiB` | `4 CPU` / `8 GiB` | `2 GiB` | Serialized ARM64 / local GPU inference & eval jobs |

### Namespace `LimitRange` Guardrails
- Apply a default `LimitRange` (`defaultRequest: { cpu: 10m, memory: 32Mi }`, `default: { cpu: "2", memory: 2Gi }`) in the `forgejo` and runner namespaces so unannotated sidecars cannot starve nodes.
- Give Forgejo's main container explicit requests/limits (`>= 2 GiB` memory limit) when `FORGEJO__storage.packages__SERVE_DIRECT=false` so multi-GB proxied OCI pulls do not trigger OOM kills.

---

## 2. Standardized LCD Actions Catalog (`docs/runbooks/k8s/base/files/`)

All standardized Foundry workflows avoid third-party `uses:` actions, run offline under `nektos/act`, default to single-bucket `foundry` (`ASSET_COMPRESS_TEXT=none`), and pass canonical `{ url, sha256 }` pointers across stages to minimize NVMe TBW:

| Workflow | Recommended Runner | Trigger | Purpose |
| --- | --- | --- | --- |
| [`pages-publish.yaml`](../docs/runbooks/k8s/base/files/pages-publish.yaml) | `ubuntu-slim` | `workflow_dispatch` | Publishes raw static HTML/evidence to `foundry/pages/<owner>/<repo>/{site,branch,pr,runs}` or `pages/tmp/<slug>` + posts Forgejo Commit Status. |
| [`buildx-oci.yaml`](../docs/runbooks/k8s/base/files/buildx-oci.yaml) | `ubuntu-latest` | `workflow_dispatch` | Replaces broken `type=gha` with BuildKit `type=s3` (`foundry/cache/buildx`, `compression=zstd`) and pushes `zstd` OCI layers to Forgejo (`foundry/forgejo/packages/`). |
| [`nix-build-and-cache.yaml`](../docs/runbooks/k8s/base/files/nix-build-and-cache.yaml) | `nix-builder` / `ubuntu-latest` | `pull_request`, `push` (`main`), `workflow_dispatch` | Disposable Kata PR check (zero write creds) + protected `main` signed `nix copy --to s3://foundry/cache/nix` + mandatory `nix copy --from` closure verification. |
| [`repos-audit.yaml`](../docs/runbooks/k8s/base/files/repos-audit.yaml) | `ubuntu-slim` | `schedule` (`0 6 * * *`), `workflow_dispatch` | Read-only drift audit (`reconcile-repos.mjs --mode audit`) of branch protection, `CODEOWNERS`, labels, and managed workflows. |
| [`code-reaper.yaml`](../docs/runbooks/k8s/base/files/code-reaper.yaml) | `ubuntu-slim` | `schedule` (`0 3 * * *`), `workflow_dispatch` | Scheduled/manual dead-code cleanup opening `foundry-bot` PRs with `ATIF-v1.8` evidence for `foundry-reviewer` approval. |
| [`adversarial-prompt-review.yaml`](../docs/runbooks/k8s/base/files/adversarial-prompt-review.yaml) | `ubuntu-slim` | `workflow_dispatch` | 3-stage `propose → critique → adjudicate` adversarial review for any arbitrary prompt with `response.json`, `ATIF-v1.8`, and `eval-dag-v1`. |
| [`research-dag.yaml`](../docs/runbooks/k8s/base/files/research-dag.yaml) | `ubuntu-slim` | `issues`, `workflow_dispatch` | Issue-driven Deep Research (3-stage map-reduce) and Contemporary Research (2-stage brief) DAGs. |
| [`.github/workflows/release.yml`](../.github/workflows/release.yml) | `ubuntu-slim` | `push` (`main`), `workflow_dispatch` | Moving `alpha` prerelease + `git-cliff` `release/next` PR + automated `vX.Y.Z` tag/release on merge. |

Cluster- or fleet-specific operational workflows (deployment reviews, host activation audits, standup digests) remain in downstream repositories and invoke or compose these upstream Foundry primitives.

---

## 3. Forgejo Actions `workflow_call` & Ephemeral Runner Gotchas

- **No `https://` prefix on job-level `workflow_call` `uses:`:** Step-level actions accept full URLs (`uses: https://data.forgejo.org/actions/checkout@<sha>`), but **job-level reusable workflows** MUST use the shorthand `<owner>/<repo>/.forgejo/workflows/<file>@<ref>` (e.g. `uses: org/foundry/.forgejo/workflows/map-reduce.yaml@main`). Prepending `https://<host>/` silently prevents Forgejo from expanding the reusable workflow, leaving the job stuck in `waiting` with `labels: None`.
- **Pass `runner` explicitly on callers:** Reusable workflows default to `inputs.runner || vars.CI_RUNNER || 'self-hosted'`. Callers on ephemeral Kubernetes fleets without a `self-hosted` runner MUST pass `runner: ${{ inputs.runner || vars.CI_RUNNER || 'ubuntu-slim' }}` (or set repo/org variable `CI_RUNNER=ubuntu-slim`).
- **Ephemeral pods do not share `/tmp`:** When running `map-reduce.yaml` on ephemeral `ubuntu-slim` pods, `artifact_transport=shared-disk` causes `reduce` to fail closed with `INCOMPLETE (found=0/N)`. Provide RustFS `s3-presigned` credentials or, as an optional online-only fallback when RustFS secrets are unavailable, transfer cell artifacts via `actions/upload-artifact` with `compression-level: 0` (avoiding double compression on ZFS; note this fallback is not offline-`act` compatible).
