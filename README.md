# Foundry

[Software factory specification](SPEC.md)

**Durable, async context for people and agents, on a Git forge you own.**

Agent sessions end, chat scrolls away, and the reasoning behind a change disappears with them. Foundry keeps that context in an open Git forge you run yourself: issues hold the request, pull requests hold the work and its review, and S3-compatible object storage holds the evidence. Anyone—human or agent—can pick up the thread hours or months later.

Foundry's maintained runtime is [Forgejo](https://forgejo.org), a Forgejo Actions runner, and [RustFS](https://rustfs.com) object storage on Docker Compose. Use it as your primary forge or alongside a hosted forge like GitHub. Chat tools such as Slack or Chatto can trigger work through a [dedicated Foundry bot account](docs/usecases/USC-0014-chatops-slack-chatto-bots.md), while issues and pull requests remain the single durable record. Runs save plain `ATIF-v1.8` JSON artifacts in RustFS so you can optionally compare models and run [automated skill ablations](docs/usecases/USC-0015-automated-skill-ablation-evals.md) as new models ship.

## Design Guidelines

1. **The issue is the memory.** Requests, decisions, handoffs, and results belong in issues and pull requests. If a new person or agent cannot resume from the link alone, the context is incomplete.
2. **Chat starts work; the forge records it.** Slack and Chatto bots stay thin front-ends that open or comment on Forgejo issues and link back to the thread—never a second control plane.
3. **Agents work like teammates.** Each automated worker has its own least-privilege account, proposes changes through pull requests, and never approves its own merge.
4. **Every claim links to readable evidence.** Traces, screenshots, and reports stay uncompressed in RustFS in open formats so any tool can inspect or query them directly.
5. **Models and forges are replaceable.** Git, S3, OCI, portable workflows, and ATIF are the contracts. Work standalone or alongside hosted forges like GitHub, and swap models without losing history.
6. **Maintain a small core; show the rest.** Forgejo + Docker Compose is the maintained runtime. Everything else—Kubernetes, Grafana, `nektos/act`, and analytics snippets—is provided as progressive-disclosure examples to copy and adapt ([`CONTRIBUTING.md`](CONTRIBUTING.md#scope-and-support-boundaries)).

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

Open <http://127.0.0.1:3000> in your browser to see the Forgejo web UI:

![Forgejo landing screen after docker compose up](docs/assets/readme/forgejo-home-public.png)

For full service details, ports, volumes, optional registry mirror (`--profile mirror`), and local-development security defaults, see [`docs/docker-compose.services.md`](docs/docker-compose.services.md).

### 3. Provision users, runner, and sample workflows

Registration is disabled by default in `compose.yaml`. To create the local admin and bot accounts, register the Actions runner, create the `foundry` S3 bucket, and seed sample repositories and workflows, follow [`docs/quickstart.md`](docs/quickstart.md) (starting with `./compose/bootstrap.mjs`, which requires Node.js >= 22):

![Forgejo dashboard after bootstrap with seeded repositories](docs/assets/readme/forgejo-home.png)

### 4. Stop or reset

```bash
docker compose -f compose/compose.yaml down      # stop; keep all data
docker compose -f compose/compose.yaml down -v   # reset; permanently delete all stack data
```

## What You Can Run Today (Outcome-First Workflows)

Most teams don't start by asking for a "multi-stage map-reduce DAG." They want repeatable, auditable answers to three concrete problems—using standard `OPENAI_API_KEY` (or zero-secret Forgejo OIDC on self-hosted gateways) and saving every run as plain `ATIF-v1.8` JSON:

### 1. Weekly Grounded Research Digest (DuckDuckGo Search → Repo Update)
Point a JSON manifest at the topics or wiki pages you care about. Every week, Foundry fans out one isolated [`agent-cell`](actions/agent-cell/action.yml) per topic, runs grounded DuckDuckGo search (recorded directly in `ATIF-v1.8` `tool_calls` + `observation` steps), verifies every cited URL came from an observed search result, and updates your digest file automatically.
- **Zero-boilerplate caller:** [`map-reduce.yaml`](.forgejo/workflows/map-reduce.yaml) with `enable_search: true`
- **Reference spec:** [`USC-0003`](docs/usecases/USC-0003-research-dag-map-reduce.md) · [`examples/usecases/deep-research/`](examples/usecases/deep-research/)

### 2. Parallel Persona Review Panel (Calibrated Statistical Scoring)
Before shipping a PR, landing page, or research paper, fan out 3–5 independent reviewer personas (skeptical buyer, principal engineer, design critic) in parallel. Each cell emits an `ATIF-v1.8` trajectory with a structured score (`0.0–1.0`) and confidence; [`map-reduce/reduce`](actions/map-reduce/reduce/action.yml) computes the weighted mean and inter-judge spread to return `APPROVE`, `NEEDS_REVIEW` (high disagreement), or `REJECT`.
- **Example payloads & live walkthrough:** [`examples/usecases/persona-panel-review/`](examples/usecases/persona-panel-review/) · [`examples/leader-walkthrough/`](examples/leader-walkthrough/) · [`USC-0017`](docs/usecases/USC-0017-composable-dag-matrix-reduce.md)

### 3. Model & Skill Shootout (A/B Ablations in Git)
Run the exact same task with vs. without a skill—or compare a fast local model against a hosted frontier baseline—on the same reusable workflow. Because every cell emits uncompressed `ATIF-v1.8` straight to S3/RustFS, DuckDB's [`ablation_lift()`](docs/runbooks/duckdb/evals/20_evals.sql) macro queries the runs directly into [`examples/eval-report/index.html`](examples/eval-report/index.html).
- **Quickstart with `OPENAI_API_KEY`:** set `OPENAI_API_KEY` (and optionally `OPENAI_BASE_URL` for local vLLM/Ollama; omit `OPENAI_API_KEY` on Forgejo 17+ to use transparent per-attempt OIDC JWT refresh).
- **Reference spec:** [`USC-0015`](docs/usecases/USC-0015-automated-skill-ablation-evals.md)

## Creating an Issue: UI vs. Prompt (Without vs. With the Foundry Skill)

Every piece of work enters Foundry as a structured Forgejo issue—whether a human fills out the web UI or an agent files it from a prompt.

<details open>
<summary><strong>Tab 1: Forgejo Web UI (Playwright screenshots)</strong></summary>

Fill out the issue form in `foundry-admin/research` and click **Create issue**:

![Creating a Deep Research issue in the Forgejo Web UI](docs/assets/readme/forgejo-issue-create-ui.png)

Submitting creates a durable issue thread and triggers Forgejo Actions (`Actions 1 -> 2`):

![Created Deep Research issue in Forgejo](docs/assets/readme/forgejo-issue-created.png)

</details>

<details>
<summary><strong>Tab 2: Prompt <em>without</em> the Foundry skill (baseline)</strong></summary>

**Prompt:**
> File a high-priority Deep Research issue investigating whether 9B local models achieve >=95% first-try MCP issue-template accuracy compared to hosted tiers. Use label `deep-research`.

**Typical unguided output (no skill / no schema):**
```text
Sure! Here is a draft issue you can paste into your tracker:

Title: Research 9B local models vs hosted models
Body: Let's test if 9B models are accurate enough on issue templates.
```

- Never calls `forgejo_issue_write` or targets `foundry-admin/research`.
- Misses the required `[Deep Research]` title prefix, `Question` / `Scope` / `Priority` structure, and `deep-research` label.
- Fails the deterministic oracle in [`e2e/tests/mcp-issue-template.eval.spec.ts`](e2e/tests/mcp-issue-template.eval.spec.ts) and never triggers the workflow.

</details>

<details>
<summary><strong>Tab 3: Prompt <em>with</em> the Foundry skill</strong></summary>

**Same prompt, with the Foundry skill + MCP schema loaded:**
```json
{
  "tool": "forgejo_issue_write",
  "arguments": {
    "title": "[Deep Research] Compare 9B local models vs hosted tiers on MCP issue templates",
    "question": "Do warm 9B local models achieve >=95% first-try JSON-Schema issue accuracy compared to hosted tiers?",
    "scope": "Compare model-a, model-b, and model-c on Foundry local Forgejo with and without the Foundry skill.",
    "priority": "high",
    "labels": ["deep-research"]
  }
}
```

- Lands a schema-valid Forgejo issue and triggers Actions, verified in [`e2e/tests/mcp-issue-template.eval.spec.ts`](e2e/tests/mcp-issue-template.eval.spec.ts).

</details>

## Self-Eval Example

Foundry runs the same prompt without vs. with a skill inside the reusable [`map-reduce.yaml`](actions/workflows/map-reduce.yaml) Forgejo Actions DAG, stores uncompressed `ATIF-v1.8` traces in RustFS, queries them with the [`ablation_lift()`](docs/runbooks/duckdb/evals/20_evals.sql) DuckDB macro straight to `EV-NNNN.json`, and displays them with the static Vega-Lite [`examples/eval-report/index.html`](examples/eval-report/index.html) template.

*Live 2-wave harness pilot (`n=1` per model, Action-emitted `ATIF-v1.8` traces committed in [`examples/eval-report/atif/`](examples/eval-report/atif/)). Wave 1 evaluates self-hosted models first (`GLM-5.3-Flash-EXL3`, `nemotron-nano-9b-v2`, `qwen3-4b`), then Wave 2 appends hosted frontier baselines (`claude-sonnet-5-5`, `gpt-6-luna`) to the same `EV-NNNN` issue over time:*

**Wave 1 — Self-hosted models first:**

![Wave 1 self-hosted skill eval pilot rendered from RustFS S3](docs/assets/readme/eval-ablation-wave1-local.png)

**Wave 1 + Wave 2 — Adding hosted frontier models over time:**

![Wave 1 and Wave 2 self-hosted vs frontier skill eval pilot rendered from RustFS S3](docs/assets/readme/eval-ablation-proof.png)

## Planned README Visuals & Header Concept

These visuals are planned for `docs/assets/readme/` (and the Foundry lab page) so every claim above is backed by a real, Playwright-regenerated capture:

- **Header image — *"The thread that stays"* (light/dark SVG, 1600×480):** A single horizontal graphite-and-ember line connecting four plain nodes: `Issue #42 → Agent run → Pull request #43 → Merged`. Above the line, ephemeral chat bubbles and agent sessions fade out; below the line, solid RustFS evidence tiles (`atif.json`, screenshot, report) stay anchored. No robots, glowing brains, or logo walls.
- **Hero GIF (12–15 s, Playwright capture):** Open an issue → Actions workflow runs → bot opens a Draft PR with linked evidence → independent reviewer approves → human merges and closes the issue. *Caption: "One request, from issue to merge. Every step stays on the record."*
- **PR evidence still (cropped Forgejo PR UI):** Bot author, audit summary, canonical RustFS screenshot/trace links, independent approval, and human merge control. *Caption: "The agent proposes. A second account reviews. You decide."*
- **Chat-to-issue side-by-side still:** Left: tagging `@foundry-bot` in Slack or Chatto and receiving an issue link. Right: the Forgejo issue carrying the full run and PR link. *Caption: "Ask in chat. Keep the answer in the issue."*

## Use Cases (Architecture & Governance Reference)

<details open>
<summary><strong>Workflows, Research Panels & Evals</strong></summary>

- [Verified Core Use Cases](docs/usecases/USC-0001-core-use-cases.md)
- [Research DAG Map-Reduce as a "Free Eval"](docs/usecases/USC-0003-research-dag-map-reduce.md)
- [Composable Workflow Primitives: Persona Panel Map-Reduce & Freshness Hooks](docs/usecases/USC-0017-composable-dag-matrix-reduce.md)
- [Forgejo OIDC Agents, GitHub Mirroring, CODEOWNERS Automerge & Flux Release](docs/release-channels.md#6-openbao-oidc-automerge-github-mirroring--flux-delivery)
- [Automated Skill Ablation & New-Model Regression Evals](docs/usecases/USC-0015-automated-skill-ablation-evals.md)
- [Standardized Foundry Measurement Benchmarks](docs/usecases/USC-0005-measurement-benchmarks.md)
- [Constrained Hill Climbing & Automated RSI Guardrails](docs/usecases/USC-0008-constrained-hill-climbing-rsi.md)
- [Monotonic Eval Issue Templates & Tool-Surface Matrix (`MCP` × `tea` × `fj`)](docs/usecases/USC-0020-monotonic-eval-issue-tool-matrix.md)
- [Need-to-Know (N2K) Adversarial Review & Blind Hardware Subtask DAG (`USC-0025`)](docs/usecases/USC-0025-need-to-know-adversarial-review-dag.md)
- [Markdown-to-Manifest Parallel Persona Panel (`USC-0026`)](docs/usecases/USC-0026-persona-panel-markdown-fanout.md)
- [Code Reaper — Scheduled & Manual Dead-Code Hygiene](docs/usecases/USC-0010-code-reaper.md)

</details>

<details>
<summary><strong>ChatOps, Intake & Release Governance</strong></summary>

- [ChatOps Pattern: `/slash` Commands & `@mentions`](docs/usecases/USC-0002-chatops-slash-mentions.md)
- [ChatOps Slack & Chatto Bots Hooked to `agents.yml`](docs/usecases/USC-0014-chatops-slack-chatto-bots.md)
- [Assignment-Driven Agent Work Intake & Optional Lights-Out Auto-Merge](docs/usecases/USC-0019-assignment-driven-agent-intake.md)
- [Cross-Repo Forgejo Release Asset Pins](docs/usecases/USC-0018-product-asset-pointer-release-pin.md)
- [Retag-Only Container Image BOM, Provenance & Attestation](docs/usecases/USC-0011-retag-image-bom-attestation.md)
- [Schema-First Repo Artifacts & UI-Ready Contracts (`USC-0022`)](docs/usecases/USC-0022-schema-first-repo-contracts.md)

</details>

<details>
<summary><strong>Storage, Lineage, OIDC & Cluster Infrastructure</strong></summary>

- [Issue-Anchored Monotonic Artifact IDs](docs/usecases/USC-0012-monotonic-artifact-prefixes.md)
- [Lineage Propagator, Scoped RustFS Indexing & Studio Planning (`USC-0023`)](docs/usecases/USC-0023-lineage-propagator-and-scoped-storage.md)
- [Automatic PR Previews & Visual Evidence (`USC-0024`)](docs/usecases/USC-0024-ephemeral-pr-previews.md)
- [Standardized Website Audit & Playwright Evidence Bundle (`USC-0028`)](docs/usecases/USC-0028-website-evidence-audit.md)
- [Daily Database → Parquet Sync on RustFS](docs/usecases/USC-0006-daily-duckdb-parquet-sync.md)
- [Data-Lake ETL Repository on Forgejo & RustFS](docs/usecases/USC-0013-datalake-etl-repository.md)
- [Split-Privilege Batch ETL & Reviewed Data-Payload Promotion (`USC-0029`)](docs/usecases/USC-0029-reviewed-data-payload-promotion.md)
- [OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS](docs/usecases/USC-0009-oci-registry-buildx-nix-cache.md)
- [Generic K3s Push-to-Cluster Deployment via Forgejo OIDC](docs/usecases/USC-0016-k3s-oidc-push-deploy.md)
- [Cryptographically Signed GitOps, Forgejo Signing Reconciliation & Ingress/Protocol Validation (`USC-0030`)](docs/usecases/USC-0030-signed-gitops-ingress-validation.md)
- [Issue branch and task handoff (`USC-0031`)](docs/usecases/USC-0031-issue-preflight.md)
- [Factory cutover metrics and historical replay (`USC-0032`)](docs/usecases/USC-0032-factory-replay.md)
- [Changelog evidence and dashboard checks (`USC-0033`)](docs/usecases/USC-0033-changelog-observability.md)
- [Presence-Aware Dual-Node Topology & Multi-Harness Routing](docs/usecases/USC-0004-presence-aware-dual-node-routing.md)
- [Presence-Aware Kueue Preemption & Fast Chatto Triage](docs/usecases/USC-0021-presence-aware-kueue-chatto-triage.md)
- [Downstream OS & Services Integration Contract](docs/usecases/USC-0007-downstream-os-services-contract.md)

</details>

## Documentation

- [docs/quickstart.md](docs/quickstart.md) — Automated bootstrap, offline `act` workflows, Playwright E2E tests, and live model evals
- [examples/usecases/](examples/usecases/README.md) — Self-contained use-case folders (`deep-research`, `persona-panel-review`, `cots-multi-harness-eval`, `cots-eval-to-panel-gate`)
- [examples/map-reduce/](examples/map-reduce/README.md) — JSON-Schema-validated payloads for Foundry's reusable `map-reduce.yaml` primitive
- [docs/docker-compose.services.md](docs/docker-compose.services.md) — Docker Compose services, ports, volumes, and local-dev defaults
- [docs/kubernetes.services.md](docs/kubernetes.services.md) — Kubernetes reference architecture and `ks.systems/services` integration
- [CONTRIBUTING.md](CONTRIBUTING.md) — Scope boundaries, Conventional Commits scopes, checks, and recipes
- [AGENTS.md](AGENTS.md) — Repository rules for coding agents and contributors
- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core requirements
- [docs/action-platforms.md](docs/action-platforms.md) — Workflow portability and platform differences
- [docs/storage.md](docs/storage.md) — Bucket layout, compression, and ZFS guidance
- [Cross-repository artifact reuse](docs/runbooks/cross-repository-artifact-reuse.md) — Git LFS transfer tests and RustFS research object manifests
- [docs/runbook.md](docs/runbook.md) — Telemetry, AI gateway, and measurement operations
- [Connect coding harnesses to Forgejo MCP](docs/runbooks/mcp-coding-harnesses.md) — client configuration, authentication and a read-only smoke test
- [docs/runbooks/openbao-github-integration.md](docs/runbooks/openbao-github-integration.md) — OpenBao-backed Foundry ↔ GitHub mirroring (`auth/jwt-forgejo`), unified PAT/GitHub App secret contract, outbound GitHub Releases & OCI mirroring from private Foundry (zero GitHub Actions), and inbound webhook verification
- [docs/runbooks/k8s/reconciler/README.md](docs/runbooks/k8s/reconciler/README.md) — Declarative Forgejo repository reconciler (`reconcile-repos.mjs`), concurrency enforcement, and `pinned_workflows` SHA pinning for reusable workflows and composite actions
- [docs/release-channels.md](docs/release-channels.md) — Moving release channels (`alpha`, `nightly`, `beta`, `rc`, `latest`) paired with immutable `sha256` and 40-hex commit SHA pins across Flux OCI manifests, Forgejo Releases, and downstream Actions
- [docs/ci-limits.md](docs/ci-limits.md) — Runner sizing and CI resource budgets
- [docs/git-sha256.md](docs/git-sha256.md) — Known limitation & roadmap: planned Git SHA-256 repository support, upstream blockers, and migration notes
- [docs/changelog/](docs/changelog/) — Engineering notes and benchmark results

## Optional Repository Automation (`.forgejo/workflows/`)

These optional Forgejo Actions workflows maintain the Foundry repository itself (and can be adapted for your own repositories); they are **not required** for the Docker Compose quickstart above. Workflows that run on `vars.CI_RUNNER` (or `vars.AGENT_RUNNER` for agent jobs) require those Actions variables to be explicitly configured—there is no hardcoded runner fallback (`containers/forgejo-job` builds remain pinned to Docker-capable `ubuntu-latest` runners).

| Workflow | Trigger | Requires | Purpose |
| --- | --- | --- | --- |
| `validate.yaml` | `pull_request`, `push` (`main`) | `CI_RUNNER` | Image digest BOM check, workflow invariants, action & reconciler unit tests, DuckDB SQL checks, and ATIF-v1.8 validation |
| `release.yaml` | `push` (`main`), `workflow_dispatch` | `CI_RUNNER`, `OPENBAO_ADDR`, `FOUNDRY_RELEASE_ENABLED=true`, `RELEASE_HUMANS`, `git-cliff`; optional `FOUNDRY_OCI_IMAGE` + `crane` | OpenBao OIDC (`foundry-release-<owner>`) + `git-cliff` rolling `alpha` prerelease, `release/next` PR automation, human-verified `vX.Y.Z` tagging, and optional `vX.Y.Z` / `latest` OCI promotion from a single resolved immutable digest |
| `mirror-github.yaml` | `push` (`main`, `v*`), `workflow_dispatch` | `CI_RUNNER`, `OPENBAO_ADDR`, `FOUNDRY_MIRROR_ENABLED=true`, `RELEASE_HUMANS` (for `v*` tags) | OpenBao OIDC (`foundry-github-mirror`) Git mirror + GitHub Release creation on verified `v*` stable and SemVer prerelease tags |
| `persona-review.yaml` | `pull_request` (`README.md`, `docs/**`), `workflow_dispatch` | `CI_RUNNER`, `FOUNDRY_PERSONA_REVIEW_ENABLED=true`; optional `FOUNDRY_PERSONA_REVIEW_LIVE=true` (otherwise offline dry-run fixture check) | Public-safe multi-persona documentation review via URL-qualified `persona-review.yml` (same-repo PRs only; fork PRs excluded) |
| `cron-update-images.yml` | Weekly cron, `containers/forgejo-job/**`, `config/images.json`, `workflow_dispatch` | `ubuntu-latest` (Docker daemon) for image builds; `CI_RUNNER` for vendor digest PRs | Builds/verifies first-party containers (`containers/forgejo-job`, `containers/gitea-mcp`: `<sha>`, `main`, `alpha`) and opens rolling vendor digest update PRs |
