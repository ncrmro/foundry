# USC-0001: Verified Core Use Cases

### A. Issue-Template-Driven Research DAGs (`issues: [opened]`)
- **Workflow:** [research-dag.yaml](../../docs/runbooks/k8s/base/files/research-dag.yaml) on `foundry-admin/research`
- **Flows:**
  - **Deep Research (3-stage map-reduce DAG):** `classify` → `deep-plan` → `deep-evidence[sq-1, sq-2]` → `deep-synthesize` → `publish-pr` → `review-pr`
  - **Contemporary Research (2-stage fast brief DAG):** `classify` → `contemporary-scan` → `contemporary-brief` → `publish-pr` → `review-pr`
- **Human-Audited Lifecycle:**
  1. A human opens an issue via YAML template (`deep-research.yaml` or `contemporary-research.yaml`).
  2. `foundry-bot` opens a **Draft PR** (`WIP:`), posts the Draft PR link on the source issue, pushes final findings + `dag.json` (`eval-dag-v1`) + `evidence/atif.json` (`ATIF-v1.8`), **undrafts** the PR, and posts an Audit Summary comment.
  3. `foundry-reviewer` independently validates the ATIF/DAG artifacts and submits an **`APPROVED`** PR review.
  4. A human reviewer inspects the PR and merges it into `main`, automatically closing the issue (`Closes #N`).

### B. Scheduled & Manual-Dispatch Maintenance Jobs (`schedule` + `workflow_dispatch`)
- **Workflow:** [code-reaper.yaml](../../docs/runbooks/k8s/base/files/code-reaper.yaml) on `foundry-admin/wiki`
- **Pattern:** Runs on a recurring cron (`0 3 * * *`) **and** can be kicked off on demand via Forgejo's **"Run workflow"** UI or via API (`workflow_dispatch`) by any authorized human or automated account.
- **Lifecycle:** Scans for dead-code markers (`@foundry-reaper: dead-code`), removes dead files on a cleanup branch, emits an `ATIF-v1.8` report, opens a cleanup PR as `foundry-bot`, receives an independent `APPROVED` review from `foundry-reviewer`, and awaits human merge.
