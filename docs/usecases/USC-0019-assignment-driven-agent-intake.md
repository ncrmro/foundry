# USC-0019: Assignment-Driven Agent Work Intake & Optional Lights-Out `CODEOWNERS` Auto-Merge

Make every Foundry repository **agent-native by default**: assigning an issue to `@foundry-bot` is the explicit contract for accepting automated work, while optional triage routing and `CODEOWNERS`-scoped lights-out auto-merge keep human attention focused on high-risk boundaries.

## Trigger & Flow

1. **Default work acceptance (`issues: [assigned]`) — implemented & live-tested:**
   - Creating an issue leaves it in backlog with zero runner spend.
   - Assigning the issue to `@foundry-bot` triggers [`agent-intake.yaml`](../runbooks/k8s/base/files/agent-intake.yaml), which validates the numeric issue ID and assignee, evaluates the fail-closed lights-out path gate (default `false`), and emits an `ATIF-v1.8` receipt in local `act` runs.
2. **Optional triage, PR authoring & lights-out auto-merge — downstream contract:**
   - Repositories that opt in can add a triage step on `issues: [opened]` to assign `@foundry-bot` (or a specialist team/bot), open a PR referencing `#N`, and enable `CODEOWNERS`-scoped auto-merge for allowlisted low-risk paths (`docs/*`, `examples/*`, `evals/*`).
   - Any PR touching high-risk paths (`CODEOWNERS`, `.forgejo/workflows/*`, `releases/*`, `sources.yaml`) fails closed to human review.

## Storage & Security Boundaries

- **Explicit opt-in per issue:** Assignment (`assignee == foundry-bot`) prevents runaway automation on casual discussion issues.
- **Least-privilege separation:** `@foundry-bot` authors commits/PRs; `@foundry-reviewer` reviews; neither can bypass `protected_file_patterns` or human-owned `CODEOWNERS` paths.
- **Deterministic evidence:** Each intake run writes an uncompressed `ATIF-v1.8` receipt linking the issue number, assignee, and resulting PR/verdict.

## Reference Implementation & Verification

- **Canonical Workflow:** [`docs/runbooks/k8s/base/files/agent-intake.yaml`](../runbooks/k8s/base/files/agent-intake.yaml) (`pnpm act:agent-intake`).
- **E2E Verification:** [`e2e/tests/agent-native-intake.spec.ts`](../../e2e/tests/agent-native-intake.spec.ts).

## Acceptance experiments

[The factory specification](../spec.md#measurable-outcomes) defines the proposed enrollment, recovery and Chatto experiments. The [assignment fixture](../../examples/act-events/agent-intake.json) covers intake only. Before enabling unattended pickup, record one approved claim through merge and an unapproved control with zero claims. Keep the run, independent review, checked revision and merge event together.
