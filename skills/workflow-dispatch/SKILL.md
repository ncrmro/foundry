---
name: workflow-dispatch
description: >-
  Decide when an agent or CLI coding harness (codex, pi, agy, claude) should trigger a repository's
  `workflow_dispatch` Action instead of running ad-hoc local commands, and execute the dispatch
  cleanly via the Forgejo/GitHub REST API.
---

# Workflow Dispatch Routing Skill

Use this skill whenever a user request might be better served by dispatching an existing `workflow_dispatch` Action across a repository fleet rather than executing ad-hoc commands locally.

## 1. When to Call `workflow_dispatch` (Dispatch)

Trigger `workflow_dispatch` when **all three** hold:
1. **A matching dispatchable workflow exists** in the target repo's workflow catalog (with `has_actions: true`).
2. **The task is a repeatable pipeline, long-running DAG, or audited release/maintenance job**, such as:
   - **Maintenance & audits:** `code-reaper.yaml` (dead-code cleanup), `repos-audit.yaml`, `update-flake-inputs.yml`, `openapi-drift.yml`, `validate.yml`.
   - **Long-running DAGs & visual reviews:** `deep-research.yaml`, `website-visual-diff.yaml`, `persona-review.yaml` (offloads work onto cluster runners instead of blocking the author's interactive workstation).
   - **Reproducible builds, releases & syncs:** `workshop-release.yaml`, `marketing-release.yaml`, `publish-pages.yml`, `deploy.yaml`, `daily-duckdb-sync.yaml`.
3. **The user has expressed clear intent** to run that pipeline (or requested an audited/CI-backed run).

## 2. When NOT to Call `workflow_dispatch` (Restraint)

Return `action: "none"` (handle locally or answer directly) when:
- **Read-only question or lookup:** Asking for a version number, config value, or explanation that can be answered by reading a file or querying an API.
- **Non-executing repository:** Target repo has `has_actions: false` (e.g., prose-only PRD/planning repos).
- **Small ad-hoc edit:** Fixing a typo, editing a paragraph, or making a targeted code change that belongs in a normal branch/PR rather than a scheduled/release workflow.
- **No matching workflow exists:** Never invent a workflow filename that is not in the repository's catalog.

## 3. Dispatch Contract (Forgejo & GitHub Compatible)

```http
POST /api/v1/repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches
Authorization: token <SCOPED_TOKEN>
Content-Type: application/json

{
  "ref": "main",
  "inputs": {}
}
```

- Expect `HTTP 204 No Content` on success.
- Always report the dispatched `{owner}/{repo}`, `{workflow}`, `ref`, and link to `/{owner}/{repo}/actions` so a human or Playwright check can verify the run.
