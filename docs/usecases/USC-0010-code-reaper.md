# USC-0010: Code Reaper — Scheduled & Manual Dead-Code Hygiene

Foundry ships a lowest-common-denominator maintenance workflow ([`code-reaper.yaml`](../../docs/runbooks/k8s/base/files/code-reaper.yaml)) demonstrating safe, auditable autonomous repository hygiene without ever bypassing branch protection:

### A. Trigger & Execution Flow
1. **Scheduled or On-Demand Dispatch:** Runs nightly on `schedule: "0 3 * * *"` or on-demand via `workflow_dispatch` (with `target_dir` and `reason` inputs — also exercised live by the B5 `workflow-dispatch` skill eval in [`e2e/tests/workflow-dispatch-skill.eval.spec.ts`](../../e2e/tests/workflow-dispatch-skill.eval.spec.ts)).
2. **Deterministic Scan & Prune (`foundry-bot`):** Scans `target_dir` for files tagged `@foundry-reaper: dead-code`, removes them on an isolated branch (`reaper/cleanup-<run_id>`), and writes a strict `ATIF-v1.8` trajectory (`reports/reaper-<run_id>/atif.json`).
3. **Independent Automated Verification (`foundry-reviewer`):** A second job using a distinct least-privilege token (`FOUNDRY_REVIEWER_TOKEN`) fetches the branch's `atif.json`, validates `ATIF-v1.8` + `flow: "code-reaper"`, and submits an `APPROVED` review.
4. **Human Merge Gate (`@foundry-admin`):** Because `main` enforces `merge_whitelist_usernames: ["foundry-admin"]`, Code Reaper **never** auto-merges or deletes history — every cleanup lands as a reversible, audited PR awaiting human merge.

### B. Operational Value
- **Runner cost:** Pure POSIX `sh` + `git` + BusyBox `wget` runs on `ubuntu-slim` (`100m` CPU / `512 MiB` RAM request) in `< 5 s` with zero third-party `uses:` dependencies and `$0` LLM inference cost.
- **Reusability:** The exact same two-actor (`bot` opens PR + writes `ATIF-v1.8`, `reviewer` independently verifies artifacts, human merges) pattern generalizes cleanly to dependency bumps, stale-flag pruning, and schema-drift cleanup across all managed repositories.
