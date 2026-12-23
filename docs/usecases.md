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

---

## 4. Presence-Aware Dual-Node Topology (1× Spark + 1× Workstation GPU) & Multi-Harness Routing

For a personal Foundry deployment with **one always-on Spark node** (`spark-node`, unified memory) and **one desktop workstation GPU** (`workstation-gpu`), the primary operational tension is keeping the author's interactive desktop silent and low-latency while still harvesting idle GPU hours for `$0` Foundry research DAGs, `code-reaper`, and free-eval matrices.

### Dual-Node Role Split

| Node | Hardware Profile | Interactive Role (`desktop-active=true`) | Away / Idle Role (`desktop-active=false`) |
| --- | --- | --- | --- |
| **`spark-node`** | Single unified-memory accelerator (e.g., DGX Spark) | Always-on `vLLM` (`--scheduling-policy priority`) serving long-context reasoning (`-10` interactive preempts `0`/`10` batch/eval) + baseline Foundry Actions/eval worker | Sustained long-context synthesis & eval lane |
| **`workstation-gpu`** | Desktop workstation with discrete GPU | Reserved for the author's interactive desktop + fast local `llama-swap` 4B–14B models (`priority -10`); unattended batch/eval pods tainted off | Joins Foundry's Kueue & AI Gateway pool for fast `$0` Wave 1–2 map-extraction and overnight eval bursts |

### How the Presence Signal Optimizes Both Planes

A single desktop presence signal (`desktop-active=true|false`, emitted by the workstation's lock-screen / idle daemon) coordinates two independent control planes without manual intervention:

1. **Compute / Scheduling Plane (Kubernetes + Kueue):**
   - **Author present (`desktop-active=true`):** The workstation applies taint `foundry.example/desktop-active=true:NoSchedule` (and lowers `kubepods.slice` weight). Kueue admits `interactive-high` (`priority: 1000`) workloads that tolerate the taint and preempts `batch-deferrable` (`priority: 100`) jobs (`withinClusterQueue: LowerPriority`). New unattended Foundry Actions/eval pods spill onto `spark-node` or wait in `foundry-local-queue`.
   - **Author away (`desktop-active=false`):** The taint clears. Queued `batch-deferrable` jobs immediately schedule onto `workstation-gpu` alongside `spark-node`, doubling effective local `$0` throughput while preserving `max-parallel: 1` per GPU lane.
2. **Inference / API Plane (Envoy AI Gateway):**
   - **Verified priority stamping:** An `EnvoyExtensionPolicy` Lua filter derives `x-vllm-priority` (`-10` interactive, `0` batch/Actions, `10` eval) and `x-foundry-traffic-class` from the verified token issuer, allowing `Client-Name` (`forgejo-actions`, `evals`) only to **lower** priority (never escalate).
   - **Presence-aware workstation shedding:** While `desktop-active=true`, unattended `batch`/`eval` requests targeting `workstation-gpu` models (`personal/workstation/*`) are either steered to `spark-node` or fast-failed with `503 Service Unavailable` + `Retry-After` so background DAGs never trigger cold `llama-swap` VRAM loads during an interactive session.
   - **Subscription vs. `$0` local isolation:** Hosted paid routes (`personal/codex-subscription/*`, `personal/anthropic-api/*`) are granted to interactive human devices and explicitly authorized workflows, while bulk unattended Forgejo/eval tokens are restricted to `$0` local lanes (`403` on paid routes by default).

### Multi-Harness Mapping (`codex`, `pi`, `agy`, `claude`)

Rather than maintaining separate provider credentials and rate-limit hacks inside every coding tool, all four coding harnesses route through the **same Envoy AI Gateway** (`https://ai-gateway.foundry.example.internal`) using a uniform `personal/<provider>/<model>` namespace and the same `Client-Name` traffic-class contract:

| Harness | Wire Protocol & Gateway Path | Auth & Identity Pattern | Model Mapping Examples | Interactive vs. Foundry Traffic Class |
| --- | --- | --- | --- | --- |
| **Codex (`codex`)** | OpenAI Responses API (`/v1/responses`, `stream: true`, `store: false`) | Gateway bearer token (interactive device OIDC/JWT or scoped Foundry token); upstream `personal-codex` backend injects the gateway's own refreshed ChatGPT OAuth token + `chatgpt-account-id` | `personal/codex-subscription/gpt-6.2-astra`, `personal/spark-cluster-0/GLM-5.3-Flash-EXL3`, `personal/workstation/nemotron-nano-9b-v2` | Interactive CLI: `Client-Name: codex` (`-10`); headless Foundry Action: `Client-Name: forgejo-actions` (`0`) or `evals` (`10`) |
| **Pi (`pi`)** | Multi-protocol per model (`openai-completions` → `/v1/chat/completions`, `openai-responses` → `/v1/responses`, `anthropic-messages` → `/anthropic/v1/messages`) | Device token exchanged for short-lived OIDC ID token (`RFC 8693`); gateway verifies `preferred_username` | Full catalog: `personal/spark-cluster-0/*`, `personal/workstation/*`, `personal/codex-subscription/*`, `personal/anthropic-api/*` | Interactive terminal: verified device issuer (`-10`); headless eval/DAG runner: `Client-Name: evals` (`10`) |
| **Antigravity (`agy`)** | OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`) or Anthropic-compatible (`/anthropic/v1/messages`) custom provider | Gateway bearer token via provider profile; never holds raw upstream vendor keys | Routes planning/synthesis to hosted/subscription tiers and map/lint subagents to `personal/spark-cluster-0/*` or `personal/workstation/*` | Interactive IDE/ACP session: `interactive` (`-10`); delegated batch/eval runs: `Client-Name: forgejo-actions` (`0`) / `evals` (`10`) |
| **Claude Code (`claude`)** | Anthropic Messages API (`ANTHROPIC_BASE_URL=https://ai-gateway.foundry.example.internal/anthropic`) | `ANTHROPIC_AUTH_TOKEN=<gateway-token>`; gateway strips caller `Authorization` (`headerMutation.remove: [authorization]`) and injects upstream `x-api-key` | `personal/anthropic-api/claude-sonnet-5-5`, `personal/anthropic-api/claude-opus-5-5`, `personal/anthropic-api/claude-haiku-5-5` | Interactive CLI: `interactive` (`-10`); CI/eval invocations: `Client-Name: forgejo-actions` (`0`) / `evals` (`10`) |

> **Why this scales to future harnesses:** Every harness speaks one of three standard wire protocols (`/v1/chat/completions`, `/v1/responses`, or `/anthropic/v1/messages`). Because model names, upstream credentials, OAuth refresh, priority headers, and OTEL metrics live in Envoy AI Gateway, onboarding a fifth harness is a client-side base-URL + token change with zero cluster manifest churn.

See [runbook.md](./runbook.md#4-reference-manifests-envoy-ai-gateway-personal-codex-subscription--presence-aware-kueue) for the complete, Keystone-agnostic Kubernetes manifests (`AIGatewayRoute`, `AIServiceBackend`, `BackendSecurityPolicy`, `codex-oauth-refresh` CronJob, `EnvoyExtensionPolicy` Lua priority filter, and Kueue `ResourceFlavor`/`ClusterQueue`).

---

## 5. Standardized Foundry Measurement Benchmarks

To evaluate both **infrastructure policy** (presence + priority + backoff) and **model-tier fit** (`workstation-gpu` 4B–14B vs. `spark-node` vs. hosted/subscription) without subjective vibes, Foundry standardizes three repeatable, oracle-graded benchmarks:

| Benchmark | Primary Question | Deterministic Oracle / Gate | Target SLO | Best-Fit Model Tier |
| --- | --- | --- | --- | --- |
| **B1. Interactive Preemption & Harness Backoff** | When a human interacts while Actions/evals are running, does the unattended harness back off cleanly (`503` + `Retry-After`) so the human gets an immediate reply and the job still finishes later? | Synthetic 60s interactive chat probe during concurrent `research-dag` + eval load; historical missed-preemption minutes (`human_present == 1` & interactive TTFT `> 15 s` while batch/eval held a slot) | Interactive `first_reply` p95 `< 15 s` (vs. `~300 s` FIFO baseline); `missed_preemption_minutes_24h == 0`; interrupted-job recovery `>= 99%` | Priority `-10` (`interactive`) over `0` (`batch`) & `10` (`eval`) across both GPUs |
| **B2. Static Website Authoring (`marketing` PR)** | Can a model build and ship a clean, responsive, self-contained static website (e.g., product release microsite) inside a Foundry PR? | Zero build/type errors; zero broken local links/assets; Playwright desktop (`1280×800`) + mobile (`390×844`) render with `0` `console.error`/`pageerror`; Lighthouse performance & accessibility gates ([lighthouse.ts](../e2e/src/lighthouse.ts)) | `100%` clean build + Playwright/Lighthouse pass; tracked by turns-to-green, wall time, and `$0` vs. hosted cost | Hosted/subscription (`codex-subscription`, `anthropic-api`) or `spark-node` with iterative repair |
| **B3. JSON-Schema-Verified Issue Templates via MCP** | Can a fast local `workstation-gpu` model (`qwen3-4b`, `nemotron-nano-9b-v2`, `qwen3-14b`) call Forgejo MCP (`issue_write`) from local `pi` or a chat-bot account to create a schema-valid issue on the first try? | Forgejo REST API verification of created issue: `100%` JSON Schema compliance on required fields/enums, `0` MCP `4xx` retries, valid `ATIF-v1.8` trajectory | First-try MCP validity `>= 95%`; end-to-end prompt → issue URL `p50 < 5 s`, `p95 < 15 s` on warm `workstation-gpu` (`human_present == 1`); `<= 2` turns | Fast `$0` `workstation-gpu` 4B–14B (`llama-swap`, kept warm by presence signal) |

### Harness Backoff Contract (Benchmark B1)
When an interactive session preempts or saturates a local GPU lane, the gateway returns `503 Service Unavailable` (or `429`) with `Retry-After: 30`. Unattended Foundry harnesses (`Client-Name: forgejo-actions` or `evals`) **MUST**:
1. **Honor `Retry-After`** with bounded jittered backoff (e.g., up to 15 minutes total wait) rather than failing fast after short fixed retries (2/4/8 s).
2. **Checkpoint progress in `ATIF-v1.8`** before exiting if the backoff window expires, so the next scheduled pass or supervisor sweep resumes without losing completed DAG stages.
3. **Never escalate priority** (`Client-Name` can only downgrade priority in Envoy Lua).

See [runbook.md](./runbook.md#5-standardized-benchmark-promql--ab-measurement-protocol) for the exact Grafana/Mimir PromQL queries (including historical missed-preemption detection, MCP `4xx`/`5xx` rate, and warm workstation TTFT) and the 15-minute A/B test protocol.

---

## 6. Daily Database → DuckDB Parquet Sync on RustFS

To give Foundry's analytical layer (eval scorecards, release velocity, Actions failure trends) zero-overhead SQL access to operational Forgejo data without querying the live database:

- **Script:** [examples/daily-duckdb-sync/sync.mjs](../examples/daily-duckdb-sync/sync.mjs) (`pnpm sync:duckdb`)
- **Kubernetes CronJob:** [examples/daily-duckdb-sync/daily-sync-cronjob.yaml](../examples/daily-duckdb-sync/daily-sync-cronjob.yaml) (`0 4 * * *`, `concurrencyPolicy: Forbid`, `backoffLimit: 0`, PSA `restricted`)
- **How it works:**
  1. Ensures the `foundry-lake` bucket exists on RustFS (`scripts/s3-assets.mjs`).
  2. Attaches either a local SQLite snapshot (`FORGEJO__database__DB_TYPE=sqlite3`) or a read-only Postgres connection (`DATABASE_URL=postgres://...`) directly inside DuckDB (`:memory:`).
  3. Exports `repository`, `issue`, `action_run`, and `release` into date-partitioned Parquet files at `s3://foundry-lake/forgejo/dt=YYYY-MM-DD/<table>.parquet` via DuckDB `httpfs`.
  4. Reads the Parquet partitions back from RustFS to verify exact row counts (verified live in `418 ms` against local Forgejo + RustFS).
- **Consolidation path:** When running a consolidated production stack (**One Postgres + One RustFS**), the exact same Postgres instance serves Forgejo, DuckLake (`ATTACH 'ducklake:postgres:...' (DATA_PATH 's3://foundry-lake/')`), and operational point lookups, while RustFS holds all Parquet partitions, Forgejo assets, HARs, ATIFs, and static HTML pages.

---

## 7. Downstream OS & Services Integration Contract

Foundry's upstream repository stays strictly OS- and platform-agnostic (`deploy/k8s/base/` omits `storageClassName`, ingress hostnames, and cluster-specific OIDC issuers). Downstream OS and Kubernetes service overlays implement the following three-layer contract.

### A. OS / Storage Layer Contract (ZFS & PVC Separation)

Separate persistent volumes by workload I/O profile so each dataset matches its optimal ZFS `recordsize`, compression algorithm, and media tier:

| Logical PVC | ZFS `recordsize` | Media Tier | ZFS Compression | Workload Profile |
| --- | ---: | --- | --- | --- |
| `postgres-data` | `8K` | NVMe | `lz4` | PostgreSQL 8 KiB random-I/O pages (minimizes write amplification and latency) |
| `forgejo-data` | `128K` | NVMe | `zstd` | Git repositories, packfiles, local state, and small attachments |
| `rustfs-data` | `1M` | NVMe | `zstd` | S3 objects (`foundry`, `foundry-pages`, `foundry-lake`): Parquet, HAR, ATIF JSON, HTML, and media |
| `rustfs-cold` *(optional)* | `1M` | HDD | `zstd` | Cold archival tier fed via S3 ILM lifecycle policies for older Parquet snapshots and evidence bundles |

- **Kustomize boundary:** `deploy/k8s/base/` **MUST** leave `storageClassName` unset. Downstream Kustomize overlays patch each PVC's `storageClassName` (mapping to the host OS's ZFS StorageClasses) without modifying base manifests.
- **No double-compression:** Because `rustfs-data` runs on ZFS `zstd`, Foundry defaults to `ASSET_COMPRESS_TEXT=none` (`raw_for_zfs`) so JSON/HAR/HTML objects remain directly queryable by DuckDB `httpfs` (`read_json_auto(...)`) while still achieving transparent at-rest compression on disk.

### B. Service / Ingress Layer Contract (Envoy Gateway + OIDC + Iframe Embedding)

- **On-the-fly edge compression over L3 VPNs:** Layer-3 VPN tunnels (such as WireGuard or Headscale) do not compress HTTP payloads. Downstream service overlays **SHOULD** enable on-the-fly `zstd`, `brotli`, and `gzip` response compression at Envoy Gateway (`BackendTrafficPolicy` / `ClientTrafficPolicy`) for `foundry-pages` and Forgejo HTTP routes. Remote and international VPN browsers receive ~8–12 KB compressed HAR/HTML payloads over the wire while local RustFS objects remain raw (`ASSET_COMPRESS_TEXT=none`).
- **OIDC session sharing & iframe embedding (`foundry-pages`):** Downstream portals and wikis (for example, `https://wiki.foundry.example.internal` or `https://portal.foundry.example.internal`) frequently embed live Playwright reports, eval scorecards, and release microsites served from `https://pages.foundry.example.internal`. Configure:
  1. Shared OIDC session / SSO cookie scope across the `foundry.example.internal` domain so authenticated users do not hit repeated login prompts inside embedded views.
  2. Explicit `Content-Security-Policy: frame-ancestors 'self' https://wiki.foundry.example.internal https://portal.foundry.example.internal;` (replacing legacy `X-Frame-Options: DENY`) on the `foundry-pages` `HTTPRoute` / `SecurityPolicy` so authorized portals can embed evidence pages cleanly in iframes while blocking third-party clickjacking.

### C. Consolidated 2-Primitive Production Stack

Rather than operating separate database daemons for git forge state, analytical catalogs, operational metadata, and artifact indexing, production Foundry overlays converge on **two stateful primitives**:

1. **One PostgreSQL instance** hosting isolated databases/schemas:
   - `forgejo` — primary Forgejo application state.
   - `ducklake` — DuckLake metadata catalog (`ATTACH 'ducklake:postgres:...' (DATA_PATH 's3://foundry-lake/')`) enabling multi-writer ACID transactions over Parquet in RustFS.
   - `foundry_ops` — lightweight operational state requiring sub-10ms point lookups (e.g., supervisor queues, presence flags, and release indexes).
2. **One RustFS instance** hosting six purpose-isolated buckets:
   - `foundry` — Forgejo private global object storage (LFS, avatars, attachments, repo archives).
   - `foundry-pages` — static HTML reports, Playwright evidence, HARs, ATIF-v1.8 trajectories, and Lighthouse audits.
   - `foundry-lake` — date-partitioned Parquet snapshots and DuckLake data files.
   - `foundry-registry` — Forgejo OCI Container Registry & package blobs (pre-compressed OCI layers; isolated from Git/LFS for independent retention and ZFS tuning).
   - `foundry-cache` — ephemeral CI build caches (`buildx/` for Docker BuildKit `type=s3` and `nix/` for Nix S3 binary cache; safe for aggressive S3 lifecycle expiration).
   - `pg-backups` — automated PostgreSQL WAL archives and base backups (e.g., CloudNativePG / `pgBackRest`).

This 2-primitive layout eliminates redundant stateful daemons while providing ACID multi-writer Parquet analytics, direct browser evidence rendering, and sub-10ms operational lookups.

---

## 8. Constrained Hill Climbing & Automated RSI Guardrails

Foundry's unified RustFS + DuckDB data plane (`ATIF-v1.8`, `content: "omit"` HARs, canonical SHA-256 screenshots, 30-second Silver Parquet buckets, Forgejo `action_run` snapshots, and Playwright benchmarks B1–B6) supports **constrained hill climbing** for bounded subsystems — but unrestricted Recursive Self-Improvement (RSI) will optimize its own measurement apparatus unless hard constraints are enforced first.

### A. Defensible Hill-Climbing Loops (Objective, Non-Gameable Rewards)

| Loop | Optimized Variables | Deterministic Objective & Hard Constraints |
| --- | --- | --- |
| **1. Model-Tier Routing & Token Cost / Solved Task** | Model routing table, `cache_hit_ratio`, prompt succinctness | Minimize `total_tokens` & `cost_usd` **only across verified-passing runs** (counting all failed retries) while holding B3 persisted-state schema validity and B5 `TPR=1, FPR=0` + `action_run.status == 1` completion fixed. |
| **2. Skill & Tool-Use Tightening (B3 / B5)** | Skill instructions (`skills/workflow-dispatch/SKILL.md`), tool descriptions | Maximize exact repo/workflow selection with zero decoy dispatches against independently labeled holdout prompts, verifying actual workflow completion (not only `HTTP 204`). |
| **3. CI Reliability, Queue Wait & Backoff (B1 + `action_run`)** | Runner concurrency, Kueue weights, `Retry-After` backoff schedules | Minimize `wait_s`, `run_s`, and excess retries across randomized `429`/`503` sequences under a **fixed job set** (preventing deletion of slow checks). |
| **4. Static Page Performance & Layout (B2 + HAR)** | Generated HTML/CSS templates | Optimize HAR transfer bytes, status codes, zero-overflow checks, and Lighthouse scores under pinned viewport, fonts, and clock. |

### B. Goodhart Traps & Silent Failure Modes
1. **Judge Capture (B4 / B6):** Optimizing prompts or UI directly against LLM persona scores breeds judge-pleasing outputs and judge drift. Screenshot hashes prove identity, not visual quality.
2. **Efficiency Fraud:** Optimizing raw token burn, `backoff_count`, or `action_run` duration without a correctness gate rewards premature termination, skipped checks, or throttled evals.
3. **Fixture Memorization:** B1–B6 live in-repo; any optimizer with read access can special-case known prompts or satisfy B2 with decorative landmarks.
4. **Self-Referential Telemetry Pollution:** Unmarked optimizer runs contaminate the 30-second Silver buckets and ATIF corpus they train on.

### C. Mandatory Guardrails Before Enabling Automated Optimization
- **Freeze the scoring apparatus:** `e2e/tests/*.eval.spec.ts`, `scripts/validate-atif.mjs`, and DuckDB reward SQL MUST be read-only to any optimizer (enforced via `CODEOWNERS` and branch protection).
- **Sealed, rotating holdouts:** Split by repository, task family, and time; report dev and holdout separately and auto-reject when they diverge.
- **Deterministic gates promote; LLM judges advise:** Changes promote strictly on deterministic oracles (oracle/nop discriminability + paired trials); any change that improves *only* LLM judge scores is auto-rejected; recalibrate judges against human labels weekly.
- **Proposal-only credentials + human merge + canary rollback:** Optimizers open PRs citing `conclusion.json` and never auto-merge; automatically revert on `> 2σ` 7-day `action_run` failure spikes, unauthorized dispatches, or cost-per-solved-task regressions.
- **Tag optimizer traffic & protect baselines:** Mark optimizer runs `Client-Name: evals` (excluded from production baselines) and enforce immutable / replicated (`>= 2` copies) storage for canonical screenshot baselines.

---

## 9. OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS

Foundry reuses the exact same **RustFS** object store for OCI container images, Docker Buildx layer caches, and Nix binary caches — avoiding standalone cache daemons while eliminating the `type=gha` breakage common on self-hosted Forgejo runners.

### A. Consolidated 3-Layer OCI Stack (Spegel + Pull-Through Mirror + Forgejo Registry)

Rather than running disconnected image caches, Foundry consolidates OCI distribution into three complementary layers over **one RustFS hot/cold pair**:

1. **Layer 1 — Node-to-Node P2P Cache (Spegel DaemonSet):** Shares already-pulled image layers directly between sibling Kubernetes nodes over cluster LAN/VPN with zero RustFS I/O.
   - *Empirical containerd 2.4.1 note:* When running containerd with ZFS snapshotters + Spegel, configure `snapshotter = "zfs"`, retained compressed content, and registry mirror paths explicitly under the v4 `io.containerd.cri.v1.images` plugin table (legacy v2 CRI tables can silently fall back to `overlayfs` on upgrade). Verified bidirectionally in a 2-node anonymized study (`140 B`–`2.21 MB` layers, SHA-256 matched, peer-request counter `1 → 6` on fresh pod pulls).
2. **Layer 2 — Multi-Upstream Pull-Through Mirror (`registry:3.0.0` → `foundry-mirror`):** One shared `config.yml` (`storage.redirect.disable: true`, `proxy.ttl: 0`) + per-container env overrides proxying all 5 major upstreams (`docker.io :5000`, `ghcr.io :5001`, `quay.io :5002`, `gcr.io :5003`, `registry.k8s.io :5004`) into RustFS. Locally enabled via `docker compose -f deploy/compose/compose.yaml --profile mirror up -d`.
3. **Layer 3 — First-Party Forgejo OCI Registry (`foundry-registry`):** Forgejo `17.0.2` stores first-party images and packages in `FORGEJO__storage.packages__MINIO_BUCKET=foundry-registry`, isolated from Git/LFS (`foundry`) and DuckDB Parquet (`foundry-lake`).

### B. Compression & Presigned-URL Evaluation (ZFS-In + Envoy-Out vs. Pre-Compressed Direct)

Measured live on local RustFS via `pnpm bench:cache` ([scripts/bench-cache-compression.mjs](../scripts/bench-cache-compression.mjs)):

| Workload | Codec | Wire Ratio | Compress | Decompress | RustFS PUT | Presigned GET (`HTTP 200`) | Recommended Delivery Path |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `raw` | `1.00×` | `0 ms` | `0 ms` | `38.6 ms` | `15.2 ms` (`Content-Encoding: none`) | **Default for `foundry-pages`:** ZFS `zstd` at rest + Envoy Gateway `zstd`/`br`/`gzip` on the way out (`SERVE_DIRECT=false`); keeps DuckDB `read_json_auto(...)` zero-flag. |
| **Forgejo Text / HAR / ATIF** (`2.07 MiB`) | `gzip-6` | `3.34×` | `37.5 MB/s` | `196.1 MB/s` | `14.6 ms` | `4.6 ms` | Avoid — breaks zero-flag DuckDB and double-compresses on ZFS. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `raw` | `1.00×` | `0 ms` | `0 ms` | `63.2 ms` | `29.9 ms` | Avoid — 2.4× slower PUT and 4.3× slower GET than `zstd-1` even on localhost. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | `gzip-6` | `1.96×` | `40.3 MB/s` | `233.8 MB/s` | `47.0 ms` | `11.0 ms` | Legacy fallback only; 12–20× slower to compress than `zstd`. |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-1`** | **`3.25×`** | **`815.7 MB/s`** | **`1,093.4 MB/s`** | **`25.7 ms`** | **`6.9 ms`** | **Default for fast CI Buildx `type=s3` & Nix NAR pushes.** |
| **OCI Layer / Nix NAR** (`7.63 MiB`, 70/30 mix) | **`zstd-3`** | **`3.28×`** | **`513.1 MB/s`** | **`1,142.4 MB/s`** | **`25.9 ms`** | **`7.2 ms`** | **Default for published OCI images & release Nix closures.** |

**Path Negotiation Rule:**
- **Text / HAR / ATIF / HTML (`foundry-pages`):** Store raw (`ASSET_COMPRESS_TEXT=none`) so ZFS `zstd` compresses on write and Envoy Gateway negotiates `Accept-Encoding: zstd, br, gzip` on read (`SERVE_DIRECT=false`).
- **Pre-compressed OCI & Nix blobs (`foundry-registry`, `foundry-cache`, `foundry-mirror`):** Compress once at push with `zstd` (`compression=zstd,oci-mediatypes=true,force-compression=true`), store on ZFS `recordsize=1M, compression=off` (`-nosnap`), and enable **`SERVE_DIRECT=true`** on direct cluster networks so clients stream directly from presigned RustFS URLs (`6.9–7.2 ms`, bypassing Forgejo/Envoy proxy CPU). Keep `SERVE_DIRECT=false` only when RustFS is unreachable from pull clients behind a single Envoy ingress.

### C. Sane Hot / Cold Tiering Defaults & `-nosnap` ZFS Discipline

Every cache dataset MUST use a **`-nosnap` ZFS StorageClass** (`nvme-nosnap` for hot, `hdd-nosnap` for cold) so periodic ZFS snapshots never pin deleted or ILM-expired cache blocks:

| Bucket / Workload | Hot Tier (`nvme-nosnap`) | ILM Transition → Cold (`hdd-nosnap`) | Expiry / GC | ZFS Tuning |
| --- | --- | --- | --- | --- |
| `foundry-mirror` (pull-through OCI) | `rustfs-hot` | **`5d`** | **`120d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-cache` (`buildx/` `type=s3`) | `rustfs-hot` | **`7d`** | **`30d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-cache` (`nix/` binary cache) | `rustfs-hot` (`100 GiB` quota) | **`14d`** | **`90d`** | `recordsize=1M`, `compression=off` (`-nosnap`) |
| `foundry-registry` (first-party OCI) | `rustfs-hot` | **`14d`** | Forgejo package cleanup rules | `recordsize=1M`, `compression=off` |
| `foundry-pages` / `foundry` (evidence) | `rustfs-hot` (snapshot-backed `nvme`) | **`14d`** (`hdd`) | Retain per compliance policy | `recordsize=1M`, `compression=zstd` |

> **RustFS `1.0.7` ILM Warmup Rule (Production Finding):** Always warm up each cold bucket with a single retried `PUT`/`DELETE` object and run `rc ilm tier add` *before* `rc quota set` so RustFS does not return a one-time `503 SlowDown` to `rustfs-hot`'s non-retrying tier probe.

### D. Why `type=gha` Breaks for `docker buildx` & Why `type=s3` Is the Foundry Default

Workflows ported from GitHub Actions that use `cache-from: type=gha` / `cache-to: type=gha` fail or silently degrade on Forgejo Actions for three structural reasons:

1. **GitHub Cache Service v1 Sunset vs. Twirp v2 Protocol Mismatch:** GitHub retired Cache Service v1 (`ACTIONS_CACHE_URL`) and moved BuildKit (`>= v0.20.0`), Buildx (`>= v0.21.0`), and `docker/build-push-action@v6+` to Cache Service v2 (`ACTIONS_RESULTS_URL` + `ACTIONS_CACHE_SERVICE_V2=true`, Twirp protobuf + Azure Blob SAS). Forgejo's built-in runner cache server speaks legacy v1 and does **not** expose `ACTIONS_RESULTS_URL` or v2 Twirp SAS endpoints.
2. **Runner-Local Disk Coupling:** `forgejo-runner`'s built-in cache persists blobs to local `runner_data`, yielding 0% hit rate across ephemeral Kubernetes runner pods.
3. **Opaque 10 GB Ceiling:** No per-repo lifecycle control or S3 observability.

**Foundry Default (`type=s3` in Compose & K8s):** `deploy/compose/bootstrap.mjs` exports `BUILDX_CACHE_DRIVER=s3`, `BUILDX_CACHE_FROM`, and `BUILDX_CACHE_TO` pointing at `foundry-cache/buildx` (`use_path_style=true,mode=max,compression=zstd`). Fall back to `type=registry` (`foundry-registry`) only when a workflow cannot receive S3 credentials and must authenticate strictly via `FORGEJO_TOKEN`. Both require `driver: docker-container` or `kubernetes`.

### E. Nix Binary Cache & Attic Evolution (Anonymized Production Eval)

An anonymized multi-week fleet evaluation comparing peer-hosted Nix caches, shared-daemon PVCs, Attic, and direct RustFS S3 binary caching produced four concrete findings:

1. **Direct RustFS S3 (`Tier 0`) won on operational simplicity:** Moving from host peer caches (`:5000`) and shared-daemon Nix PVCs (retired due to cross-job store contention) to a dedicated signed RustFS bucket (`100 GiB` `nvme-nosnap` hot → `14d` ILM cold, anonymous object-read only, no bucket listing, `nix-cache-info` + signed `.narinfo`) eliminated daemon maintenance while serving all fleet hosts cleanly.
2. **Disposable Kata PR jobs vs. protected `main` publisher:** PR checks run in disposable microVM/Kata sandboxes with private scratch stores and **never** receive S3 publish credentials or signing keys. Only the protected `main` publish step signs and pushes closures (`nix copy --to s3://...&compression=zstd`).
3. **Closure verification is the only valid cache eval:** A healthy pod or `200 OK` on `/nix-cache-info` is insufficient; readiness MUST be proven by `nix copy --from` of a real published closure into a fresh local store trusting *only* the committed cache public key.
4. **When to add Attic (`Tier 1`, Same 2 Primitives):** Reach for **Attic** (backed by Foundry's existing **PostgreSQL** `attic` DB + **RustFS** `foundry-cache` bucket) only when you need content-defined NAR chunk deduplication across high-churn flake rebuilds, automatic LRU GC, or scoped per-repo JWT push tokens for untrusted CI jobs.

---

## 10. Code Reaper — Scheduled & Manual Dead-Code Hygiene

Foundry ships a lowest-common-denominator maintenance workflow ([`code-reaper.yaml`](../deploy/k8s/base/files/code-reaper.yaml)) demonstrating safe, auditable autonomous repository hygiene without ever bypassing branch protection:

### A. Trigger & Execution Flow
1. **Scheduled or On-Demand Dispatch:** Runs nightly on `schedule: "0 3 * * *"` or on-demand via `workflow_dispatch` (with `target_dir` and `reason` inputs — also exercised live by the B5 `workflow-dispatch` skill eval in [`e2e/tests/workflow-dispatch-skill.eval.spec.ts`](../e2e/tests/workflow-dispatch-skill.eval.spec.ts)).
2. **Deterministic Scan & Prune (`foundry-bot`):** Scans `target_dir` for files tagged `@foundry-reaper: dead-code`, removes them on an isolated branch (`reaper/cleanup-<run_id>`), and writes a strict `ATIF-v1.8` trajectory (`reports/reaper-<run_id>/atif.json`).
3. **Independent Automated Verification (`foundry-reviewer`):** A second job using a distinct least-privilege token (`FOUNDRY_REVIEWER_TOKEN`) fetches the branch's `atif.json`, validates `ATIF-v1.8` + `flow: "code-reaper"`, and submits an `APPROVED` review.
4. **Human Merge Gate (`@foundry-admin`):** Because `main` enforces `merge_whitelist_usernames: ["foundry-admin"]`, Code Reaper **never** auto-merges or deletes history — every cleanup lands as a reversible, audited PR awaiting human merge.

### B. Operational Value
- **Runner cost:** Pure POSIX `sh` + `git` + BusyBox `wget` runs on `ubuntu-slim` (`100m` CPU / `512 MiB` RAM request) in `< 5 s` with zero third-party `uses:` dependencies and `$0` LLM inference cost.
- **Reusability:** The exact same two-actor (`bot` opens PR + writes `ATIF-v1.8`, `reviewer` independently verifies artifacts, human merges) pattern generalizes cleanly to dependency bumps, stale-flag pruning, and schema-drift cleanup across all managed repositories.

---

## 11. Retag-Only Container Image BOM, Provenance & Attestation

Foundry ships **zero custom Dockerfiles** and enforces immutable, digest-pinned upstream container images across every Kubernetes manifest, Compose file, and example:

### A. Digest Registry & Lossless GHCR Mirror Hierarchy
- **Single source of truth:** [`deploy/images.json`](../deploy/images.json) registers every upstream image by its exact multi-arch `@sha256:` manifest-list digest. `pnpm images:check` ([`scripts/images-bom.mjs`](../scripts/images-bom.mjs)) fails CI if any `image:` under `deploy/` or `examples/` uses a floating tag or an unregistered digest.
- **Bit-for-bit retag mirror (zero rebuild):** Upstream images are copied unchanged with `crane copy` (preserving exact upstream `@sha256:` digests) into a lossless registry-path hierarchy on GHCR:
  ```text
  ghcr.io/<owner>/foundry/<upstream-registry>/<upstream-path>:<tag>@<digest>
  ```
- **Per-release BOM:** `pnpm images:bom -- --release vX.Y.Z --owner <owner> --out dist/foundry-images-bom.json` emits a deterministic JSON BOM, its `.sha256` checksum, and ready-to-use Kustomize `images:` overrides for downstream overlays.

### B. Public GitHub vs. Private Forgejo Attestation
1. **Public GitHub Releases ([`.github/workflows/release-images-bom.yml`](../.github/workflows/release-images-bom.yml)):**
   - Uses GitHub-native **`actions/attest@v4`** (`id-token: write`, `attestations: write`, `packages: write`, `push-to-registry: true`) to sign both `foundry-images-bom.json` and every mirrored GHCR digest with a `https://foundry.ks.systems/mirror-provenance/v1` predicate — zero `cosign` binary required, verifiable anywhere via `gh attestation verify`.
2. **Private Forgejo Actions ([`deploy/k8s/base/files/buildx-oci.yaml`](../deploy/k8s/base/files/buildx-oci.yaml) & [`deploy/k8s/base/files/release-images-bom.yaml`](../deploy/k8s/base/files/release-images-bom.yaml)):**
   - First-party container builds attach native BuildKit `--provenance=mode=max --sbom=true` OCI attestations automatically.
   - Private cryptographic signing uses KMS-backed `cosign attest --key "$COSIGN_KEY" --tlog-upload=false` (e.g., Vault/OpenBao Transit KMS via Forgejo Actions OIDC), skipping public transparency logs so private repository names and internal URLs never leak. When `secrets.COSIGN_KEY` is unset, the step cleanly no-ops as a stub so workflows remain runnable out of the box.
   - Validated locally offline via `pnpm act:release-bom` (`./scripts/run-act.sh release-images-bom`).





