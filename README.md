# Foundry

**Durable, async context for people and agents, on a Git forge you own.**

Agent sessions end, chat scrolls away, and the reasoning behind a change disappears with them. Foundry keeps that context in an open Git forge you run yourself: issues hold the request, pull requests hold the work and its review, and S3-compatible object storage holds the evidence. Anyone—human or agent—can pick up the thread hours or months later.

Foundry's maintained runtime is [Forgejo](https://forgejo.org), a Forgejo Actions runner, and [RustFS](https://rustfs.com) object storage on Docker Compose. Use it as your primary forge or alongside a hosted forge like GitHub. Chat tools such as Slack or Chatto can trigger work through a dedicated Foundry bot account ([`USC-0014`](docs/usecases/USC-0014-chatops-slack-chatto-bots.md)), while issues and pull requests remain the single durable record. Runs save plain `ATIF-v1.8` JSON artifacts in RustFS so you can optionally compare models and run skill ablations as new models ship ([`USC-0015`](docs/usecases/USC-0015-automated-skill-ablation-evals.md)).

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

Open <http://127.0.0.1:3000> in your browser to see the Forgejo web UI.

For full service details, ports, volumes, optional registry mirror (`--profile mirror`), and local-development security defaults, see [`docs/docker-compose.services.md`](docs/docker-compose.services.md).

### 3. Provision users, runner, and sample workflows

Registration is disabled by default in `compose.yaml`. To create the local admin and bot accounts, register the Actions runner, create the `foundry` S3 bucket, and seed sample repositories and workflows, follow [`docs/quickstart.md`](docs/quickstart.md) (starting with `./compose/bootstrap.mjs`, which requires Node.js >= 22).

### 4. Stop or reset

```bash
docker compose -f compose/compose.yaml down      # stop; keep all data
docker compose -f compose/compose.yaml down -v   # reset; permanently delete all stack data
```

## Planned README Visuals & Header Concept

These visuals are planned for `docs/assets/readme/` (and the Foundry lab page) so every claim above is backed by a real, Playwright-regenerated capture:

- **Header image — *"The thread that stays"* (light/dark SVG, 1600×480):** A single horizontal graphite-and-ember line connecting four plain nodes: `Issue #42 → Agent run → Pull request #43 → Merged`. Above the line, ephemeral chat bubbles and agent sessions fade out; below the line, solid RustFS evidence tiles (`atif.json`, screenshot, report) stay anchored. No robots, glowing brains, or logo walls.
- **Hero GIF (12–15 s, Playwright capture):** Open an issue → Actions workflow runs → bot opens a Draft PR with linked evidence → independent reviewer approves → human merges and closes the issue. *Caption: "One request, from issue to merge. Every step stays on the record."*
- **PR evidence still (cropped Forgejo PR UI):** Bot author, audit summary, canonical RustFS screenshot/trace links, independent approval, and human merge control. *Caption: "The agent proposes. A second account reviews. You decide."*
- **Chat-to-issue side-by-side still (`USC-0014`):** Left: tagging `@foundry-bot` in Slack or Chatto and receiving an issue link. Right: the Forgejo issue carrying the full run and PR link. *Caption: "Ask in chat. Keep the answer in the issue."*
- **Skill ablation comparison still (`USC-0015`):** Terminal table from a real ATIF query over RustFS comparing `baseline` vs. `skill` pass rates and token counts across `model-a`, `model-b`, and newly added `model-c`. *Caption: "Same skill, newer models. Compare runs straight from S3."*

## Use Cases

| ID | Use Case | Document |
| --- | --- | --- |
| `USC-0001` | Verified Core Use Cases | [`USC-0001-core-use-cases.md`](docs/usecases/USC-0001-core-use-cases.md) |
| `USC-0002` | ChatOps Pattern: `/slash` Commands & `@mentions` | [`USC-0002-chatops-slash-mentions.md`](docs/usecases/USC-0002-chatops-slash-mentions.md) |
| `USC-0003` | Research DAG Map-Reduce as a "Free Eval" | [`USC-0003-research-dag-map-reduce.md`](docs/usecases/USC-0003-research-dag-map-reduce.md) |
| `USC-0004` | Presence-Aware Dual-Node Topology & Multi-Harness Routing | [`USC-0004-presence-aware-dual-node-routing.md`](docs/usecases/USC-0004-presence-aware-dual-node-routing.md) |
| `USC-0005` | Standardized Foundry Measurement Benchmarks | [`USC-0005-measurement-benchmarks.md`](docs/usecases/USC-0005-measurement-benchmarks.md) |
| `USC-0006` | Daily Database → Parquet Sync on RustFS | [`USC-0006-daily-duckdb-parquet-sync.md`](docs/usecases/USC-0006-daily-duckdb-parquet-sync.md) |
| `USC-0007` | Downstream OS & Services Integration Contract | [`USC-0007-downstream-os-services-contract.md`](docs/usecases/USC-0007-downstream-os-services-contract.md) |
| `USC-0008` | Constrained Hill Climbing & Automated RSI Guardrails | [`USC-0008-constrained-hill-climbing-rsi.md`](docs/usecases/USC-0008-constrained-hill-climbing-rsi.md) |
| `USC-0009` | OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS | [`USC-0009-oci-registry-buildx-nix-cache.md`](docs/usecases/USC-0009-oci-registry-buildx-nix-cache.md) |
| `USC-0010` | Code Reaper — Scheduled & Manual Dead-Code Hygiene | [`USC-0010-code-reaper.md`](docs/usecases/USC-0010-code-reaper.md) |
| `USC-0011` | Retag-Only Container Image BOM, Provenance & Attestation | [`USC-0011-retag-image-bom-attestation.md`](docs/usecases/USC-0011-retag-image-bom-attestation.md) |
| `USC-0012` | Issue-Anchored Monotonic Artifact IDs | [`USC-0012-monotonic-artifact-prefixes.md`](docs/usecases/USC-0012-monotonic-artifact-prefixes.md) |
| `USC-0013` | Data-Lake ETL Repository on Forgejo & RustFS | [`USC-0013-datalake-etl-repository.md`](docs/usecases/USC-0013-datalake-etl-repository.md) |
| `USC-0014` | ChatOps Slack & Chatto Bots Hooked to `agents.yml` | [`USC-0014-chatops-slack-chatto-bots.md`](docs/usecases/USC-0014-chatops-slack-chatto-bots.md) |
| `USC-0015` | Automated Skill Ablation & New-Model Regression Evals | [`USC-0015-automated-skill-ablation-evals.md`](docs/usecases/USC-0015-automated-skill-ablation-evals.md) |
| `USC-0016` | Generic K3s Push-to-Cluster Deployment via Forgejo OIDC | [`USC-0016-k3s-oidc-push-deploy.md`](docs/usecases/USC-0016-k3s-oidc-push-deploy.md) |

## Documentation

- [docs/quickstart.md](docs/quickstart.md) — Automated bootstrap, offline `act` workflows, Playwright E2E tests, and live model evals
- [docs/docker-compose.services.md](docs/docker-compose.services.md) — Docker Compose services, ports, volumes, and local-dev defaults
- [docs/kubernetes.services.md](docs/kubernetes.services.md) — Kubernetes reference architecture and `ks.systems/services` integration
- [CONTRIBUTING.md](CONTRIBUTING.md) — Scope boundaries, Conventional Commits scopes, checks, and recipes
- [AGENTS.md](AGENTS.md) — Repository rules for coding agents and contributors
- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core requirements
- [docs/action-platforms.md](docs/action-platforms.md) — Workflow portability and platform differences
- [docs/storage.md](docs/storage.md) — Bucket layout, compression, and ZFS guidance
- [docs/runbook.md](docs/runbook.md) — Telemetry, AI gateway, and measurement operations
- [docs/ci-limits.md](docs/ci-limits.md) — Runner sizing and CI resource budgets
- [docs/changelog/](docs/changelog/) — Engineering notes and benchmark results
