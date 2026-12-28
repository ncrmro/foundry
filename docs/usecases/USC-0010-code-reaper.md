# USC-0010: `code-reaper` — Foundry Sub-Product for Code & Document Ablation

**`code-reaper`** is a first-class **sub-product of Foundry** responsible for running automated **code ablation** and **document ablation**, measuring their causal impact via DuckDB Kimball facts and Grafana observability metrics, and proposing reversible, audited pruning PRs without ever bypassing branch protection.

## 1. Two Ablation Techniques

| Technique | Category | What It Removes / Isolates | Primary Evaluation Metrics |
| --- | --- | --- | --- |
| **Document Ablation** | Agent Eval Technique | Document sections, agent rules (`AGENTS.md`), skills (`SKILL.md`), and context artifacts | **Accuracy** (`oracle_passed` / `fact-suite-v1` score), **token/context efficiency**, and **latency** (via `ATIF-v1.8` + DuckDB `ablation_lift()`, see [`USC-0015`](USC-0015-automated-skill-ablation-evals.md)) |
| **Code Ablation** | Code Simplification Technique | Dead code (`@foundry-reaper: dead-code`), unused exports/modules, redundant dependencies, and unnecessary workflow steps | **Test coverage** (maintained or improved), **CI speed** (build + test duration reduction), **deploy / release speed** (end-to-end merge-to-production latency reduction), and **hermetic agent token trajectory** (a hermetically sealed agent answering standardized codebase questions uses fewer tokens over time with maintained accuracy) |

## 2. Trigger & Execution Flow

Foundry ships a lowest-common-denominator maintenance workflow ([`code-reaper.yaml`](../../docs/runbooks/k8s/base/files/code-reaper.yaml)) demonstrating the core two-actor governance loop:

1. **Scheduled or On-Demand Dispatch:** Runs nightly on `schedule: "0 3 * * *"` or on-demand via `workflow_dispatch` / `/reaper` ChatOps command (with `target_dir` and `reason` inputs — also exercised live by the B5 `workflow-dispatch` skill eval in [`e2e/tests/workflow-dispatch-skill.eval.spec.ts`](../../e2e/tests/workflow-dispatch-skill.eval.spec.ts)).
2. **Deterministic Scan, Ablation & Evidence (`foundry-bot`):** Scans `target_dir` for ablation candidates (such as `@foundry-reaper: dead-code` or targeted doc/skill sections), removes them on an isolated branch (`reaper/cleanup-<run_id>` or `reaper/ablate-<run_id>`), and writes a strict `ATIF-v1.8` trajectory (`reports/reaper-<run_id>/atif.json`) to RustFS.
3. **Kimball & Grafana Measurement:** Compares before/after metrics against a pinned baseline using DuckDB Kimball facts and Grafana observability metrics/alerts:
   - **Code ablation gates:** test coverage maintained or improved, CI build/test duration reduced, merge-to-production deploy/release latency reduced, and **hermetic agent token trajectory** reduced over time (a hermetically sealed agent answering standardized codebase questions uses fewer tokens without losing accuracy).
   - **Document ablation gates:** accuracy maintained or improved (`ablation_lift_pp`), with reduced token/context footprint or latency.
4. **Independent Automated Verification (`foundry-reviewer`):** A second job using a distinct least-privilege token (`FOUNDRY_REVIEWER_TOKEN`) fetches the branch's `atif.json`, validates `ATIF-v1.8` + `flow: "code-reaper"` and metric gates, and submits an `APPROVED` review.
5. **Human Merge Gate (`@foundry-admin`):** Because `main` enforces `merge_whitelist_usernames: ["foundry-admin"]`, `code-reaper` **never** auto-merges or deletes history — every ablation lands as a reversible, audited PR awaiting human merge.

## 3. Operational Value

- **Runner cost:** Pure POSIX `sh` + `git` + BusyBox `wget` runs on `ubuntu-slim` (`100m` CPU / `512 MiB` RAM request) in `< 5 s` with zero third-party `uses:` dependencies and `$0` LLM inference cost for deterministic code-ablation scans.
- **Reusability:** The exact same two-actor (`bot` opens PR + writes `ATIF-v1.8`, `reviewer` independently verifies artifacts and Kimball/Grafana gates, human merges) pattern generalizes cleanly across dead-code pruning, dependency removal, stale-flag cleanup, and document/skill ablation across all managed repositories.
- **Shadow-Copy Dry-Run Example:** See [`examples/usecases/code-reaper-shadow-dry-run/`](../../examples/usecases/code-reaper-shadow-dry-run/README.md) for a scheduled weekly dry run targeting an isolated shadow copy of `ncrmro/website`.
