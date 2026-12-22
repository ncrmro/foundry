# Foundry Use Cases & ChatOps Patterns

This document catalogs the core operational workflows supported by Foundry's declarative Forgejo stack (`config/identities.json`, `config/repos.json`, `ATIF-v1.8`, and `eval-dag-v1`), including how human and agent accounts interact through Forgejo as a mediated message bus and audit ledger.

---

## 1. Verified Core Use Cases

### A. Issue-Template-Driven Research DAGs (`issues: [opened]`)
- **Workflow:** [research-dag.yaml](../deploy/k8s/base/files/research-dag.yaml) on `foundry-admin/research`
- **Flows:**
  - **Deep Research (3-stage map-reduce DAG):** `classify` → `deep-plan` → `deep-evidence[sq-1, sq-2]` → `deep-synthesize` → `publish-pr` → `review-pr`
  - **Contemporary Research (2-stage fast brief DAG):** `classify` → `contemporary-scan` → `contemporary-brief` → `publish-pr` → `review-pr`
- **Human-Audited Lifecycle:**
  1. A human opens an issue via YAML template (`deep-research.yaml` or `contemporary-research.yaml`).
  2. `foundry-bot` opens a **Draft PR** (`WIP:`), posts the Draft PR link on the source issue, pushes final findings + `dag.json` (`eval-dag-v1`) + `evidence/atif.json` (`ATIF-v1.8`), **undrafts** the PR, and posts an Audit Summary comment.
  3. `foundry-reviewer` independently validates the ATIF/DAG artifacts and submits an **`APPROVED`** PR review.
  4. A human reviewer inspects the PR and merges it into `main`, automatically closing the issue (`Closes #N`).

### B. Scheduled & Manual-Dispatch Maintenance Jobs (`schedule` + `workflow_dispatch`)
- **Workflow:** [code-reaper.yaml](../deploy/k8s/base/files/code-reaper.yaml) on `foundry-admin/wiki`
- **Pattern:** Runs on a recurring cron (`0 3 * * *`) **and** can be kicked off on demand via Forgejo's **"Run workflow"** UI or via API (`workflow_dispatch`) by any authorized human or automated account.
- **Lifecycle:** Scans for dead-code markers (`@foundry-reaper: dead-code`), removes dead files on a cleanup branch, emits an `ATIF-v1.8` report, opens a cleanup PR as `foundry-bot`, receives an independent `APPROVED` review from `foundry-reviewer`, and awaits human merge.

---

## 2. ChatOps Pattern: `/slash` Commands & `@mentions` (Reference Design)

> **Note:** Comment-driven ChatOps is documented here as a reference pattern for downstream repositories rather than exercised in the core Foundry smoke suite.

Slash commands in issue/PR comments ("ChatOps") are a standard pattern across all major forges:

### How Each Forge Supports Comment-Driven ChatOps
- **GitLab (built-in + bots):** Native **Quick Actions** built directly into issue/MR comments (`/label ~bug`, `/assign @alice`, `/draft`, `/approve`, `/merge`, `/close`), plus webhook/CI bots for custom commands.
- **GitHub (Actions pattern):** Supported via `on: issue_comment: types: [created]` (with dispatchers like `peter-evans/slash-command-dispatch` and GitHub Apps).
- **Forgejo & Gitea (GitHub-compatible Actions + webhooks):** Implement the same `issue_comment` Actions trigger and webhook events so identical ChatOps workflows run unmodified on self-hosted runners (both projects use comment-driven bots in their own repos for backports, LGTM, and release triage).

### Real-World Reference Examples

| Ecosystem / Tool | Example Comments | Behavior |
| --- | --- | --- |
| **Kubernetes Prow** (GitHub) | `/lgtm`, `/approve`, `/retest`, `/hold`, `/cherry-pick release-1.31` | Reviews, gates merges, reruns flaky CI, opens backport PRs |
| **Atlantis** (GitHub, GitLab, Gitea, Forgejo) | `atlantis plan`, `atlantis apply` | Runs Terraform plan/apply on a PR and posts output in-thread |
| **Dependabot** (GitHub) | `@dependabot rebase`, `@dependabot merge` | Rebases or merges dependency PRs on demand |
| **GitLab Quick Actions** (GitLab native) | `/assign @user`, `/label ~security`, `/merge`, `/ready` | Mutates issue/MR metadata and merge state inline |
| **AI Review / Coding Bots** (GitHub, Forgejo) | `@bot fix the failing test`, `/review` | Triggers a scoped run for that specific issue or PR |

### Required Security Guards for `issue_comment` Workflows
In GitHub, Gitea, and Forgejo Actions, `issue_comment` workflows always run from the **default branch** and have access to **repository secrets**. Before enabling them in production:

1. **Authorize the commenter:** Verify collaborator/maintainer permission (or `CODEOWNERS` / `author_association`) before executing anything — never rely solely on `comment.user.login != 'foundry-bot'`.
2. **Distinguish Issues vs. PRs & sanitize input:** `issue_comment` fires on both issues and PRs, so PR-only commands must check `github.event.issue.pull_request != null`. Never `eval` or unsafely interpolate raw `comment.body` into shell commands.

### Mapping `/slash` & `@mentions` onto Declarative Forgejo Identities
Foundry's declarative identity model ([identities.json](../deploy/k8s/base/files/identities.json)) provisions separate, least-privilege Forgejo accounts for humans and automated workers:

- **`/slash` commands** (`/foundry ...`, `/reaper`) → **deterministic routing** to a specific Action or workflow (e.g., triggering `code-reaper.yaml`, re-running an eval, or queuing a known job).
- **`@mentions`** (`@foundry-bot`, `@<agent-account>`) → **directed handoff to a specific account** in the context of an existing Issue or PR thread (e.g., asking an account to revise a Draft PR or investigate a failure).

### Push vs. Pull for Isolated Workloads
For workloads running in hardened Kubernetes namespaces (PSA `restricted` + default-deny cross-namespace `NetworkPolicy`), avoid punching inbound webhooks into worker namespaces:

- **Pull model (default-deny friendly):** Workers only need outbound access to Forgejo. Each worker polls Forgejo's notifications/mentions API (or watches assigned/labeled issues) with its own scoped token, executes inside its isolated namespace, and posts results back as a comment or Draft PR.
- **Actions as the dispatcher:** An `issue_comment` Action validates caller permissions, mints an `ATIF-v1.8` session ID, posts an in-thread acknowledgement, and applies a routing label or dispatches a job for the target worker to pick up.
- **Worker-to-Action dispatch:** Automated accounts can trigger shared maintenance jobs (such as `code-reaper.yaml`) via `workflow_dispatch` without needing cluster-level permissions.

### Thin Chat Front-Ends (Slack / Matrix)
When connecting external chat tools, keep chat as a **thin front-end and notification mirror**, not a parallel control plane:
- **Chat → Forgejo:** A chat slash command or `@bot` message creates or comments on a Forgejo Issue, triggering the same `issue_comment` / `@mention` / `ATIF-v1.8` audit flow.
- **Forgejo → Chat:** Forgejo webhooks mirror high-signal transitions (e.g., "`foundry-reviewer` approved PR #12 — ready for human merge") back to chat.

This preserves **one source of truth**: every action has a Forgejo actor, an `ATIF-v1.8` trajectory, an independent review, and a git-auditable trail regardless of where it was triggered.

---

## 3. Research DAG Map-Reduce as a "Free Eval" (Anonymized DGX Spark Study)

### Why the Research DAG Doubles as an Eval Harness
Because [research-dag.yaml](../deploy/k8s/base/files/research-dag.yaml) already emits strict `eval-dag-v1` (`dag.json`) and `ATIF-v1.8` (`evidence/atif.json`) across a `strategy.matrix` fan-out and routes results through an independent verifier (`foundry-reviewer`), **any real research question can act as a zero-extra-harness model evaluation** when desirable:

1. **Swap or expand the Stage 2 matrix:** Fan out over `subquestion × model` (with `max-parallel: 1` / `flock` serialization per local GPU lane so VRAM is not thrashed).
2. **Deterministic + blinded Phase-2 grading:** `foundry-reviewer` validates schema compliance, URL liveness, unit normalization, and optional blinded cross-family judging without mutating Phase-1 `ATIF-v1.8` steps.
3. **Boundary:** Production runs give free comparative telemetry on latency, `$0` local vs. hosted cost, timeout rate, and deterministic gate pass rates. Formal benchmark claims still require pre-registered hypotheses, `k >= 3` trials, and `oracle`/`nop` discriminability checks.

### Anonymized Reference Study: Local DGX Spark vs. Workstation GPU vs. Hosted Models
Observed from a 5-wave map-reduce `nektos/act` DAG study (`oracle = 98/100`, `nop = 0/100`, 35 jobs, `n = 1` per arm) evaluating structured component research (Wave 1–2, 4 parallel tasks, 15 pts) and single-shot parametric CAD authoring (Wave 3–4, 240 s cap, 75 pts) on an anonymized hardware enclosure fixture:

| Model Tier (Anonymized) | Wave 1–2 Map Research ( / 15) | Wave 1–2 Wall Time | Wave 1–2 Est. Cost | Wave 3–4 Single-Shot CAD ( / 75) | Wave 3–4 Wall Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Hosted Mid-Tier A** (`claude-sonnet-5-5`) | **15.0** | `31.0 s` | `$0.31` | 63 | `136.4 s` |
| **Hosted Fast B** (`gpt-6-luna`) | **15.0** | `38.8 s` | subscription | 58 | `34.8 s` |
| **Hosted Mid-Tier C** (`gpt-6.1-terra`) | **15.0** | `43.9 s` | subscription | 64 | `52.3 s` |
| **Local Workstation 9B** (`nemotron-nano-9b-v2`, `$0`) | **15.0** | `295.4 s` | `$0.00` | — | — |
| **Local Workstation 14B** (`qwen3-14b`, `$0`) | **12.5** | `273.2 s` | `$0.00` | 0 (timeout) | `240.1 s` |
| **Local DGX Spark** (`GLM-5.3-Flash-EXL3`, `$0`) | **2.5** | `420.3 s` | `$0.00` | 0 (timeout) | `240.1 s` |

**Measurable Routing Takeaways (DGX Spark & Local GPU Lanes):**
- **Constrained map-extraction fits `$0` local models, but queue priority matters:** Under low-priority eval queuing (`priority 10`), the DGX Spark lane hit multi-turn tool-loop timeouts (`420.3 s` on Wave 1, `240.1 s` on Wave 3) whereas a dedicated workstation 9B model matched hosted frontier accuracy (`15.0/15`, zero hallucinations) at `$0` in `295.4 s`.
- **Serialize local GPU lanes (`capacity: 1`):** Never interleave concurrent matrix jobs on a single local GPU or DGX Spark queue; sort fan-out by model and enforce `max-parallel: 1` per local GPU lane.
- **Pair with Grafana/Mimir OTEL telemetry:** See [runbook.md](./runbook.md) for the exact PromQL queries tracking TTFT, TPOT, request duration, token burn, and queue starvation across DGX Spark, workstation, and hosted tiers.

