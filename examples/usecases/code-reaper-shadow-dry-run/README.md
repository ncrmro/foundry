# Code Reaper — Scheduled Shadow-Copy Dry Run (`ncrmro/website`)

This self-contained example demonstrates running Foundry's **`code-reaper`** sub-product ([`USC-0010`](../../../docs/usecases/USC-0010-code-reaper.md)) on a **scheduled dry run** against an isolated **shadow copy** of `ncrmro/website`.

## Why a Shadow-Copy Dry Run?

Before enabling automated pruning PRs on a production repository, teams can run `code-reaper` on a weekly cron (`15 4 * * 1`) against a shallow shadow clone whose `origin` remote is immediately stripped:

1. **Zero upstream mutation:** `git remote remove origin` guarantees the workflow can never push branches or open PRs against `ncrmro/website`.
2. **Baseline telemetry:** Records codebase size, dead-code candidates (`@foundry-reaper: dead-code`), document ablation candidates (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `README.md`, `TASKS.md`), and the baseline **hermetic agent token trajectory** estimate.
3. **Uncompressed `ATIF-v1.8` evidence:** Writes `atif.json` and `dry-run-summary.md` so DuckDB Kimball queries and Grafana dashboards can track simplification trends over time.

## Run Locally Against a Shadow Copy

```bash
WORK="$(mktemp -d)"
git clone --depth 1 https://github.com/ncrmro/website.git "${WORK}/shadow-repo"
git -C "${WORK}/shadow-repo" remote remove origin

node examples/usecases/code-reaper-shadow-dry-run/reaper-dry-run.mjs \
  --shadow-dir "${WORK}/shadow-repo" \
  --source-repo ncrmro/website \
  --target-dir code/web/src \
  --out-dir .act-out/code-reaper-shadow-dry-run

node scripts/validate-atif.mjs .act-out/code-reaper-shadow-dry-run/atif.json
cat .act-out/code-reaper-shadow-dry-run/dry-run-summary.md
rm -rf "${WORK}"
```

## Files

- [`workflow.yaml`](workflow.yaml) — Scheduled (`cron: "15 4 * * 1"`) + `workflow_dispatch` Forgejo/GitHub Actions workflow.
- [`reaper-dry-run.mjs`](reaper-dry-run.mjs) — Zero-dependency Node.js dry-run scanner emitting `ATIF-v1.8` (`atif.json`) and `dry-run-summary.md`.
