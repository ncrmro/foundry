# Actions Platforms: Forgejo Actions, GitHub Actions, and `nektos/act`

This document consolidates empirical findings from `ncrmro/research` (`RQ-0030`, `RQ-0031`, `RQ-0049`, `RQ-0100` at commit `66b0c004cd7ff13b12c2fea0cc3c34e86750b70b`) and live Foundry probes on Forgejo `17.0.2`, `forgejo-runner:13.0.0`, and `nektos/act 0.2.97`. Observations are explicitly separated from documented-only GitHub behavior.

---

## 1. Core Architectural Primitive (`RQ-0100`)

Across all three platforms, the minimal secure software-foundry pattern is a **split-privilege multi-job workflow**:

1. **Untrusted / compute jobs** hold **no forge write credentials** and emit deterministic outputs / artifacts (`dag.json`, `atif.json`, patches, summaries).
2. **Deterministic publisher job (`foundry-bot`)** holds the write token, pushes branches, opens/undrafts PRs, and posts audit summaries.
3. **Independent reviewer job (`foundry-reviewer`)** validates emitted `ATIF-v1.8` / `eval-dag-v1` artifacts and submits a separate PR review (`APPROVED` / `REQUEST_CHANGES`), enforcing separation of duties (Forgejo forbids self-approval by the PR author).

> **Why built-in `FORGEJO_TOKEN` cannot replace `foundry-bot` (`RQ-0100`):**
> On Forgejo `17.0.1`–`17.0.2`, the built-in `FORGEJO_TOKEN` maps to virtual actor `forgejo-actions` (user ID `-2`). Live probes confirmed it can push branches, comment, review existing PRs, and set statuses, **but cannot open PRs** (`HTTP 404: "Can't read pulls or can't read UnitTypeCode"`), cannot be assigned, cannot be requested as a reviewer, cannot be `@`mentioned, cannot read cross-repo resources, and **suppresses all downstream workflow triggers**.

---

## 2. Platform Comparison Matrix

| Capability / Behavior | Forgejo Actions (`17.0.1`–`17.0.2`, **observed**) | GitHub Actions (**documented**, not yet probed in our infra) | `nektos/act` (`0.2.97`–`0.2.99`, **observed**) |
| --- | --- | --- | --- |
| **Built-in token actor** | `forgejo-actions` (virtual ID `-2`); cannot open PRs or cross repos (`RQ-0100`) | `github-actions[bot]`; can open PRs if repo setting enabled (`RQ-0100`) | None auto-provisioned; passes supplied `GITHUB_TOKEN` through as real user (`RQ-0100`) |
| **`permissions:` block enforcement** | **Not enforced** — `permissions: {}`, `read-all`, `contents: none` all parsed and ignored (`RQ-0100`) | **Enforced** per workflow/job; fork PRs degrade to read-only (`RQ-0100`) | **Not emulated** (`RQ-0100`) |
| **Downstream loop suppression** | Built-in token writes **never** trigger downstream workflows; real bot PAT writes **do** (`RQ-0100`) | `GITHUB_TOKEN` suppresses downstream runs except `workflow_dispatch` / `repository_dispatch`; PR events land approval-required (`RQ-0100`) | **Not emulated** (`RQ-0100`) |
| **Scheduled run actor** | `trigger_event: "schedule"`, `trigger_user: { id: -2, login: "forgejo-actions" }` (`RQ-0030`) | `github.actor` = last workflow committer / schedule trigger | Synthetic event fixture; defaults `github.actor` to `nektos/act` (`RQ-0100`) |
| **OIDC ID tokens** | Issued only to caller-declared jobs with `runs-on` + `enable-openid-connect: true` (not multi-job `workflow_call`) | Supported across jobs and reusable workflows; recommended for GitHub App token federation (`RQ-0100`) | Not available offline |
| **Action references (`uses:`)** | Supports `https://data.forgejo.org/actions/...` URL refs and `DEFAULT_ACTIONS_URL: self` | Supports `owner/repo@sha` | **Rejects URL-style action refs**; `--action-offline-mode` requires zero external `uses:` (`RQ-0100`, `RQ-0031`) |
| **PR review API token scope** | `POST /pulls/{n}/reviews` requires `write:repository` (not `write:issue`) — observed on Forgejo `17.0.2` | `pull-requests: write` | N/A (local dry-run) |
| **Credential isolation mechanism** | **Secrets scoping** (pass secrets only to privileged jobs) + real bot accounts (`foundry-bot`, `foundry-reviewer`) | `permissions:` + GitHub App short-lived installation tokens (OIDC) | Local env / offline dry-run |

---

## 3. Lowest-Common-Denominator (LCD) Workflow Contract

- **Forgejo `workflow_call` `uses:` asymmetry:** Unlike step-level actions (which accept `uses: https://data.forgejo.org/...`), Forgejo Actions only expands job-level reusable workflows when written as `<owner>/<repo>/.forgejo/workflows/<file>@<ref>` without `https://`. Prepending `https://<host>/` leaves the job permanently `waiting` (`labels: None`).

Foundry workflows ([research-dag.yaml](../deploy/k8s/base/files/research-dag.yaml), [code-reaper.yaml](../deploy/k8s/base/files/code-reaper.yaml)) follow a strict LCD subset that runs identically across `nektos/act`, BusyBox `forgejo-runner:13.0.0` (`self-hosted:host`), and GitHub Actions:

1. **Zero external `uses:` actions:** Pure POSIX `sh` + `git` + `wget`/`nc` runs offline under `act --action-offline-mode` and inside minimal rootless runner containers (`forgejo-runner:13.0.0` ships BusyBox `sh`, `wget`, `nc`, `git` — no `curl`, `jq`, `python3`, or `node`).
2. **Do not use `ACT=true` to detect local `nektos/act`:** `forgejo-runner` is derived from `nektos/act` and **also sets `ACT=true`** in live Forgejo jobs. Key hermetic dry-run mode on an explicit env var (`ACT_OUT_DIR`) or absence of the forge token (`[ -z "${FOUNDRY_BOT_TOKEN:-}" ]`).
3. **Explicit `if: always() && ...` after conditional DAG branches:** When a workflow branches conditionally (`deep-research` vs. `contemporary-research`), downstream join jobs (`publish-pr`, `review-pr`) must declare explicit `if: ${{ always() && needs.<upstream>.result == 'success' }}` so skipped sibling branches do not cause `nektos/act` to skip downstream jobs.
4. **Hostexecutor working directory isolation (`RQ-0031`):** `act -P self-hosted=-self-hosted` creates a per-job `/tmp/.cache/act/<hash>/hostexecutor` directory even with `--bind`. Pass `--env ACT_OUT_DIR=...` (or `ACT_WORKDIR=$(pwd)`) to share deterministic outputs across jobs without affecting production Forgejo runs.
5. **Avoid `${{ ... }}` in `defaults.run.working-directory` (`RQ-0031`):** `act` enforces strict schema validation and rejects expressions there.
6. **Pass event fields via `env:` instead of parsing `$GITHUB_EVENT_PATH` with `jq`:** Standard expressions (`github.event.issue.number`, `join(github.event.issue.labels.*.name, ',')`, `inputs.*`) work natively across `act`, Forgejo, and GitHub without requiring `jq`.
7. **BusyBox `nc` HTTP `PATCH` hygiene:** BusyBox `wget` lacks `--method=PATCH`. When sending raw HTTP `PATCH` over `nc` (e.g., undrafting a PR via `PATCH /api/v1/repos/{owner}/{repo}/pulls/{n}`), keep stdin open briefly (`sleep 2`) so Go's HTTP server does not cancel the request context on early EOF, and assert `HTTP/1.1 20[01]`.

---

## 4. Two-Tier Eval & Development Loop (`RQ-0031`)

`RQ-0031` established a clean two-tier split that Foundry adopts directly:

| Tier | Driver | Command | What It Validates | Typical Latency |
| --- | --- | --- | --- | ---: |
| **Tier 1: Hermetic DAG & ATIF Loop** | `nektos/act` (`-P self-hosted=-self-hosted --action-offline-mode`) | `pnpm act:all` (`act:deep`, `act:contemporary`, `act:reaper`) | Multi-job `needs:` / `strategy.matrix` wiring, deterministic script logic, strict `eval-dag-v1` + `ATIF-v1.8` output validation | `~1–3 s` |
| **Tier 2: Live Forge Choreography** | Docker Compose Forgejo `17.0.2` + `forgejo-runner:13.0.0` + Playwright | `pnpm smoke` / `pnpm test:e2e` | Real Forgejo event bus (`issues`, `workflow_dispatch`), `foundry-bot` Draft→Undraft PRs, `foundry-reviewer` `APPROVED` reviews, branch protection, human merge & `Closes #N` auto-close | `~42 s` (cold start) |

**Rule of thumb (`RQ-0100`, `RQ-0031`):** Use `nektos/act` for rapid workflow/ATIF iteration; never rely on `act` alone to prove event triggers, token scopes, loop suppression, or branch protection — always verify those against live Forgejo.

---

## 5. Identities, Supervisors & Scheduled Dispatch (`RQ-0030`, `RQ-0100`)

- **Declarative least-privilege identities (`config/identities.json`):**
  - `foundry-admin`: `write:repository,write:issue,write:user` (repo owner, reconciliation, human merge)
  - `foundry-bot`: `write:repository,write:issue,read:user` (PR author, Draft→Undraft, issue/PR comments)
  - `foundry-reviewer`: `write:repository,read:user` (independent ATIF/DAG verifier & PR reviewer)
- **Deterministic cron / supervisor rule (`RQ-0030`):** Scheduled sweeps (`schedule`) and recovery dispatches (`workflow_dispatch`) should run as deterministic scripts on cheap CPU runners (`ubuntu-slim`) rather than burning GPU/LLM slots on idle ticks. When a scheduled job dispatches a downstream workflow via `workflow_dispatch`, authorize via `source_run` verification (matching `schedule` on default branch) rather than collaborator lookups on `forgejo-actions` (ID `-2`), and enforce bounded retry caps + merge-hold checks in code.

---

## 6. Runner Placement & Kata Overhead (`RQ-0049`)

Matched 40-sample benchmarks on a reference bare-metal K3s host quantify the cost of VM isolation for self-hosted Forgejo Actions runners:

| Metric | Raw Container (`ubuntu-slim`) | Kata VM (`kata-qemu`, `ubuntu-latest`) | Observed Delta |
| --- | ---: | ---: | --- |
| Short job median / p90 elapsed | `4.041 s` / `4.103 s` | `5.020 s` / `5.965 s` | `+0.979 s` median |
| Heavy job median / p90 elapsed | `19.188 s` / `19.257 s` | `20.046 s` / `20.730 s` | `+0.858 s` median (`~1.2%` CPU overhead) |
| Median peak host sandbox PSS | `64.22–64.91 MiB` | `418.05–420.06 MiB` (`711 MiB` w/ DinD) | **`+354–355 MiB`** (~6.5× baseline) |
| Signed RustFS 7-path restore (cold / warm) | `0.707 s` / `0.024 s` | `1.971 s` / `0.097 s` | `2.8×` cold / `4.0×` warm |
| Kubernetes `RuntimeClass` scheduler overhead | `0` | `+100m` CPU / `+512 MiB` RAM | Added per Kata pod |

**Takeaway for Foundry K8s overlays:**
- Keep lightweight orchestration, reconciliation, and trusted `emptyDir`-only jobs on raw rootless PSA `restricted` pods (`deploy/k8s/overlays/dev`).
- Reserve `runtimeClassName: kata` (`deploy/k8s/overlays/dev-kata`) for workloads requiring a guest-kernel boundary, untrusted code execution, or nested Docker-in-Docker.

---

## 7. References

- `ncrmro/research@66b0c004cd7ff13b12c2fea0cc3c34e86750b70b`:
  - `questions/RQ-0030-actions-supervisor/findings.md` — Forgejo `17.0.1` scheduled actor (`id: -2`), deterministic supervisor architecture, `source_run` verification, retry/circuit-breaker invariants.
  - `questions/RQ-0031-act-harbor-dag/findings.md` — `nektos/act` `-self-hosted` + `--action-offline-mode` in Harbor, `ACT_WORKDIR` sharing, two-tier `workflows.yaml` vs. `forge.yaml` eval split.
  - `questions/RQ-0049-client-device-k8s-ci-workers/findings.md` — 40-sample Ocean Kata vs. raw PSS/latency benchmarks, host-neutral runner tiering (`ubuntu-slim` vs. `ubuntu-latest`), shared BuildKit & sandboxed Nix builder offload.
  - `questions/RQ-0100-minimal-software-foundry-primitives/findings.md` — Split-privilege two-job primitive, Forgejo `FORGEJO_TOKEN` limitations & unenforced `permissions:`, documented GitHub `GITHUB_TOKEN` / GitHub App OIDC behavior, and `nektos/act` fidelity boundaries.
