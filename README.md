# Foundry

Foundry is a self-hosted software workshop you can run on one machine: a Git server, automated workflows (CI), and S3-compatible file storage. Workflows save the results of AI agent runs and evaluations as plain files, which you can query directly with SQL in DuckDB.

**Data flow:** `Workflow -> uncompressed ATIF/HAR/HTML -> RustFS S3 / local -> DuckDB httpfs` (see the [Glossary](#glossary))

## Support Matrix

| Platform | Status | Location |
| --- | --- | --- |
| Forgejo + Docker Compose | **Supported** | [`compose/`](compose/) |
| Local offline workflows with `nektos/act` | **Supported** | [`actions/workflows/`](actions/workflows/), [`scripts/run-act.sh`](scripts/run-act.sh) |
| Kubernetes (Kustomize) | Reference runbook | [`docs/runbooks/k8s/`](docs/runbooks/k8s/) |
| Grafana dashboard | Reference runbook | [`docs/runbooks/grafana/`](docs/runbooks/grafana/) |
| GitHub Actions | Not directly supported | [`.github/`](.github/) is optional release automation only |

Adapt reference runbooks to your own environment; they are not turnkey installers.

## Quickstart

### Prerequisites

| Tool | Needed for |
| --- | --- |
| Docker with `docker compose` | Running the stack |
| `node` >= 22 | Bootstrap and scripts (`bootstrap.mjs` has zero npm dependencies) |
| `pnpm@12.28.0` | The `pnpm` commands below |
| [`act`](https://github.com/nektos/act) | Offline workflows; if missing, `scripts/run-act.sh` falls back to `nix run nixpkgs#act` |
| [`duckdb`](https://duckdb.org/) CLI | Querying traces |

Run all commands from the repository root.

### 1. Boot the stack

```bash
./compose/bootstrap.mjs   # or: pnpm bootstrap
```

Bootstrap starts the services, creates users and tokens, registers the runner, and sets up the sample repositories. It is safe to re-run.

| Service | Address |
| --- | --- |
| Forgejo web and API | <http://127.0.0.1:3000> |
| Forgejo Git over SSH | `127.0.0.1:2222` |
| RustFS S3 API (no web console) | `http://127.0.0.1:9000` |
| Registry mirror (optional) | `127.0.0.1:5000` |

Sign in as `foundry-admin`. The generated password is `FORGEJO_ADMIN_PASSWORD` in `.local/dev-auth.env`, a git-ignored file (`0600`) that also holds the API tokens and S3 credentials.

To add the optional registry mirror, create a `foundry-mirror` bucket in RustFS first (bootstrap only creates `foundry`), then run `docker compose -f compose/compose.yaml --profile mirror up -d`.

**The defaults are for local development only:**

- Ports bind to `127.0.0.1`.
- RustFS uses the well-known credentials `foundry` / `foundry-dev-secret`. Set `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY` before exposing the stack.
- Anything under `pages/` in the `foundry` bucket can be read without credentials. Never publish secrets there.
- The runner uses the `self-hosted:host` label, so jobs run directly inside the runner container with no per-job isolation. Only run workflows you trust.

### 2. Run workflows offline and query the traces

This step does not need the stack from step 1.

```bash
pnpm install
pnpm act:all   # runs sample workflows locally on your host; output goes to .act-out/
```

Query the bundled example traces:

```bash
duckdb -c ".read docs/runbooks/duckdb/evals/20_evals.sql" \
       -c "SELECT * FROM atif_sessions('examples/atif/*.atif.json')"
```

You get one row per agent session, with its model, benchmark, score, token counts, cost, and duration. Fields missing from a trace show as `NULL`, `unknown`, or `0`. To query the runs you just made, change the path to `'.act-out/**/atif.json'`.

Once a workflow has published traces to RustFS, query them in place:

```bash
duckdb \
  -c ".read docs/runbooks/duckdb/evals/00_init.sql" \
  -c ".read docs/runbooks/duckdb/evals/20_evals.sql" \
  -c "SELECT * FROM atif_sessions('s3://foundry/pages/**/atif*.json')"
```

`00_init.sql` configures the default local S3 credentials and loads DuckDB's `httpfs` extension on first use.

### 3. Optional: browser tests and model evals

These need the stack from step 1.

```bash
pnpm --filter @foundry/e2e exec playwright install chromium   # first run only
pnpm test:e2e            # core browser tests
pnpm test:e2e:release    # cross-repository release flow
pnpm test:e2e:evals      # evals with built-in baselines; no model needed
```

To evaluate live models, point the evals at your OpenAI-compatible AI gateway and replace the placeholder model names:

```bash
AI_GATEWAY_URL="https://ai-gateway.example.com" \
AI_GATEWAY_TOKEN="<token>" \
EVAL_MODELS="oracle,model-a,model-b" \
pnpm test:e2e:evals
```

The release and eval commands save reports, screenshots, and traces under `e2e/evidence/`.

### 4. Stop or reset

```bash
docker compose -f compose/compose.yaml down      # stop; keep all data
docker compose -f compose/compose.yaml down -v   # reset; permanently delete all stack data
```

If you started the registry mirror, add `--profile mirror` before `down`. Run bootstrap again to restart. It reuses the passwords in `.local/dev-auth.env`; after a reset, delete that file too if you want new ones.

## Stack

| Compose service | Role |
| --- | --- |
| `forgejo` | Git hosting, issues, pull requests, packages, and Actions; uses SQLite and stores assets in RustFS |
| `rustfs` | S3-compatible storage; one `foundry` bucket for Forgejo assets, published pages, traces, and build cache |
| `forgejo-runner` | Runs Forgejo Actions jobs; registered automatically by bootstrap |
| `registry-mirror` | Optional pull-through cache for container images (`--profile mirror`) |

Image versions and digests are recorded in [`config/images.json`](config/images.json). Users and sample repositories are declared in [`config/identities.json`](config/identities.json) and [`config/repos.json`](config/repos.json).

## Use Cases

| ID | Use Case | Document |
| --- | --- | --- |
| `USC-0001` | Verified Core Use Cases | [`USC-0001-core-use-cases.md`](docs/usecases/USC-0001-core-use-cases.md) |
| `USC-0002` | ChatOps Pattern: `/slash` Commands & `@mentions` | [`USC-0002-chatops-slash-mentions.md`](docs/usecases/USC-0002-chatops-slash-mentions.md) |
| `USC-0003` | Research DAG Map-Reduce as a "Free Eval" | [`USC-0003-research-dag-map-reduce.md`](docs/usecases/USC-0003-research-dag-map-reduce.md) |
| `USC-0004` | Presence-Aware Dual-Node Topology & Multi-Harness Routing | [`USC-0004-presence-aware-dual-node-routing.md`](docs/usecases/USC-0004-presence-aware-dual-node-routing.md) |
| `USC-0005` | Standardized Foundry Measurement Benchmarks | [`USC-0005-measurement-benchmarks.md`](docs/usecases/USC-0005-measurement-benchmarks.md) |
| `USC-0006` | Daily Database → DuckDB Parquet Sync on RustFS | [`USC-0006-daily-duckdb-parquet-sync.md`](docs/usecases/USC-0006-daily-duckdb-parquet-sync.md) |
| `USC-0007` | Downstream OS & Services Integration Contract | [`USC-0007-downstream-os-services-contract.md`](docs/usecases/USC-0007-downstream-os-services-contract.md) |
| `USC-0008` | Constrained Hill Climbing & Automated RSI Guardrails | [`USC-0008-constrained-hill-climbing-rsi.md`](docs/usecases/USC-0008-constrained-hill-climbing-rsi.md) |
| `USC-0009` | OCI Container Registry, Buildx Caching & Nix Binary Cache on RustFS | [`USC-0009-oci-registry-buildx-nix-cache.md`](docs/usecases/USC-0009-oci-registry-buildx-nix-cache.md) |
| `USC-0010` | Code Reaper — Scheduled & Manual Dead-Code Hygiene | [`USC-0010-code-reaper.md`](docs/usecases/USC-0010-code-reaper.md) |
| `USC-0011` | Retag-Only Container Image BOM, Provenance & Attestation | [`USC-0011-retag-image-bom-attestation.md`](docs/usecases/USC-0011-retag-image-bom-attestation.md) |
| `USC-0012` | Issue-Anchored Monotonic Artifact IDs | [`USC-0012-monotonic-artifact-prefixes.md`](docs/usecases/USC-0012-monotonic-artifact-prefixes.md) |
| `USC-0013` | Data-Lake ETL Repository on Forgejo & RustFS | [`USC-0013-datalake-etl-repository.md`](docs/usecases/USC-0013-datalake-etl-repository.md) |

## Glossary

| Term | Meaning |
| --- | --- |
| `ATIF-v1.8` | The JSON format Foundry uses for one agent session: its steps, tool calls, token counts, and cost |
| `eval-dag-v1` | A JSON manifest listing the stages of an evaluation and how they depend on each other |
| HAR | HTTP Archive: a JSON record of a browser's network requests |
| LCD | Lowest common denominator: workflows use only features that work in both Forgejo Actions and `act` |
| RustFS | The S3-compatible object store used by the stack |
| `httpfs` | The DuckDB extension that reads files over HTTP and S3 |
| Retag-only | Upstream container images are copied unchanged and pinned by digest, never rebuilt |
| `USC-NNNN` | A permanent use-case ID; numbers only go up and are never reused |

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) — Development setup, checks, and how to add use cases, workflows, and images
- [AGENTS.md](AGENTS.md) — Repository rules for coding agents and contributors
- [docs/rfc-2119-requirements.md](docs/rfc-2119-requirements.md) — Core requirements
- [docs/action-platforms.md](docs/action-platforms.md) — Workflow portability and platform differences
- [docs/storage.md](docs/storage.md) — Bucket layout, compression, and ZFS guidance
- [docs/runbook.md](docs/runbook.md) — Telemetry, AI gateway, measurement, and DuckDB operations
- [docs/runbooks/duckdb/evals/](docs/runbooks/duckdb/evals/) — DuckDB SQL macros
- [docs/ci-limits.md](docs/ci-limits.md) — Runner sizing and CI resource budgets
- [docs/changelog/](docs/changelog/) — Engineering notes and benchmark results
