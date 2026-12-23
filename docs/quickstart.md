# Foundry Quickstart

This walkthrough covers the full local workflow loop: automated stack provisioning, offline workflow execution with `nektos/act`, Playwright browser verification, and live model evaluations.

For a minimal `docker compose up` check, start in [`README.md`](../README.md). For service architecture, ports, and security defaults, see [`docs/docker-compose.services.md`](docker-compose.services.md).

## Prerequisites

| Tool | Needed for |
| --- | --- |
| Docker with `docker compose` | Running the stack |
| `node` >= 22 | Bootstrap and scripts (`compose/bootstrap.mjs` has zero npm dependencies) |
| `pnpm@12.28.0` | Running workspace scripts and E2E suites |
| [`act`](https://github.com/nektos/act) | Offline workflows; if missing, `scripts/run-act.sh` falls back to `nix run nixpkgs#act` |

Run all commands from the repository root.

## 1. Bootstrap the Stack

```bash
./compose/bootstrap.mjs   # or: pnpm bootstrap
```

Bootstrap wraps `docker compose -f compose/compose.yaml up -d`, waits for health checks, creates the `foundry` S3 bucket in RustFS, creates the local admin and persona accounts, registers `forgejo-runner`, and seeds the sample repositories declared in [`config/repos.json`](../config/repos.json). It is safe to re-run.

Sign in at <http://127.0.0.1:3000> as `foundry-admin`. The generated password is `FORGEJO_ADMIN_PASSWORD` in `.local/dev-auth.env` (git-ignored, mode `0600`), which also stores API tokens and S3 credentials.

## 2. Run Workflows Offline with `act`

This step does not require the Docker Compose stack.

```bash
pnpm install
pnpm act:all   # runs sample workflows locally; output goes to .act-out/
```

To run a single workflow, use `pnpm act:<name>` or `./scripts/run-act.sh <name>`. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) for the full list of fixtures.

## 3. Run Playwright E2E, Release, and Eval Suites

These suites run against the bootstrapped stack from step 1 and capture browser screenshots, traces, and reports under `e2e/evidence/`.

```bash
pnpm --filter @foundry/e2e exec playwright install chromium   # first run only
pnpm test:e2e            # core Forgejo, wiki, pages, and workflow catalog tests
pnpm test:e2e:release    # cross-repository product release flow
pnpm test:e2e:evals      # evals with built-in baselines; no external model needed
```

### Live Model Evaluations

To evaluate live models, point the eval suite at an OpenAI-compatible AI gateway and replace the placeholder model names:

```bash
AI_GATEWAY_URL="https://ai-gateway.example.com" \
AI_GATEWAY_TOKEN="<token>" \
EVAL_MODELS="oracle,model-a,model-b" \
pnpm test:e2e:evals
```

## 4. Workflows in Action (Playwright Visual Walkthrough)

Live visual walkthroughs and Playwright-captured screenshots/GIFs of Foundry workflows running end-to-end are hosted at **[ncrmro.com/lab/foundry](https://ncrmro.com/lab/foundry)**:

- **Workflow catalog & Actions UI** (`workflows-catalog.spec.ts`) — seeded repositories, workflow dispatch triggers, and runner execution:
  ![Foundry workflow catalog in Forgejo Actions](https://ncrmro.com/lab/foundry/assets/workflows-catalog.png)
- **Cross-repository release flow** (`product-release.release.spec.ts`) — `Refs #N` keeping the tracking issue open until workshop and marketing releases attach downloadable evidence:
  ![Cross-repository release workflow](https://ncrmro.com/lab/foundry/assets/product-release-flow.gif)
- **Adversarial PR review & canonical screenshot evidence** (`website-adversarial-review.eval.spec.ts`) — mobile viewport captures stored in RustFS and verified inside the Forgejo PR UI:
  ![Adversarial PR review evidence in Forgejo](https://ncrmro.com/lab/foundry/assets/eval-pr-review.png)

## 5. Stop or Reset

```bash
docker compose -f compose/compose.yaml down      # stop; keep all data
docker compose -f compose/compose.yaml down -v   # reset; permanently delete all stack data
```

If you enabled the optional registry mirror, include `--profile mirror` before `down`. Re-running `./compose/bootstrap.mjs` reuses `.local/dev-auth.env`; after a `down -v` reset, delete `.local/dev-auth.env` as well if you want fresh credentials.

## Next Steps

- Querying evaluation traces and Parquet lakes with DuckDB: see [`docs/usecases/USC-0006-daily-duckdb-parquet-sync.md`](usecases/USC-0006-daily-duckdb-parquet-sync.md), [`docs/usecases/USC-0013-datalake-etl-repository.md`](usecases/USC-0013-datalake-etl-repository.md), and [`examples/atif/`](../examples/atif/).
- Service details and environment variables: [`docs/docker-compose.services.md`](docker-compose.services.md).
- Deploying on Kubernetes: [`docs/kubernetes.services.md`](kubernetes.services.md).
