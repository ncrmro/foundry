# Foundry Workflows: Paved Road, Not a Fence

Foundry standardizes repositories around **three lifecycle workflows plus a `cron-*` prefix**:

| Workflow | Purpose | Default Concurrency (`repos.yaml`) |
| --- | --- | --- |
| `.forgejo/workflows/validate.{yaml,yml}` | PR & `main` checks (lint, unit tests, builds) | `cancel-in-progress: true` (always cancel stale runs) |
| `.forgejo/workflows/release.{yaml,yml}` | Serialized deployments, tags, OCI/artifact publishing | `cancel-in-progress: false` (never kill an active deploy) |
| `.forgejo/workflows/agent.{yaml,yml}` | Automated agent turns (issue/PR dispatch) | `cancel-in-progress: false` (never kill an active turn) |
| `.forgejo/workflows/cron-*.{yaml,yml}` | Scheduled audits, digests, scouts, maintenance | `cancel-in-progress: false` (never overlap scheduled runs) |

**These are defaults, not dogma.** A documentation repo may only need `validate.yaml`. A reusable-workflow repo (like `foundry` itself) can declare additional filenames explicitly.

## Decision Table

| Need | Recommended Path |
| --- | --- |
| Add a new PR/push check | Add a job or step in `.forgejo/workflows/validate.yaml` |
| Add a deploy or publish step | Add a job in `.forgejo/workflows/release.yaml` |
| Add a scheduled job | Name it `.forgejo/workflows/cron-<name>.yaml` (allowed & serialized automatically) |
| Add a bespoke workflow | Declare `extra_allowed_workflows: [my-workflow]` in `repos.yaml` with a comment explaining why |
| Override or opt out of concurrency | Set `workflow_concurrency.<name>: false` (or custom `group` / `cancel-in-progress`) in `repos.yaml` |

## Inline Ownership Markers

Starter templates under [`templates/workflows/`](../templates/workflows/) use two markers so humans and agents always know what Foundry manages vs. what the repo owns:

- `# MANAGED by foundry-reconciler (repos.yaml -> workflow_concurrency)`: the top-level `concurrency:` block is audited and reconciled automatically.
- `# TUNE:`: safe repo-level knobs (runner labels, timeouts, test commands, matrices, schedules).

## Starter Templates

- [`templates/workflows/validate.yaml`](../templates/workflows/validate.yaml)
- [`templates/workflows/release.yaml`](../templates/workflows/release.yaml)
- [`templates/workflows/agent.yaml`](../templates/workflows/agent.yaml)
- [`templates/workflows/cron-template.yaml`](../templates/workflows/cron-template.yaml)

Use `seed_files` in `repos.yaml` to bootstrap these into new repositories **once** (create-if-missing, never overwrite local edits), while keeping `workflow_concurrency` and `protected_file_patterns` declaratively enforced.
