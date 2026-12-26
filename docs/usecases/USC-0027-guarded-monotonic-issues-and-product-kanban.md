# USC-0027: Guarded Monotonic Issues, Decision Changelogs, Milestones & Product Kanban

## Trigger & Flow

1. **Canonical Forge & Read-Only Mirror Hygiene:**
   - The self-hosted Forgejo instance is the single canonical source of truth for issues, pull requests, milestones, and reviews.
   - Public GitHub mirrors (when enabled) are strictly read-only: **Issues and Pull Requests are disabled** on the mirror so governance, triage, and review state never split across two forges.
   - Any legacy mirrored issues (e.g., Forgejo `#15/#16/#17` ↔ GitHub `#38/#41/#42`) are reconciled once onto their canonical Forgejo issue before locking/disabling the mirror issue tracker.
2. **Guarded Monotonic Issues vs. Foundry-Standardized `docs/changelog/`:**
   - **Knowledge, cross-links, status rollups, and incremental session notes** live on **monotonic Forgejo issues**:
     - The issue body is rewritten in place as the authoritative current-state summary.
     - Incremental progress is appended as dated journal comments — **zero PRs** are opened solely to append status or cross-links.
     - Knowledge/prose repositories relax strict formatting CI blocks on monotonic narrative prose so journal updates never stall on formatting churn.
     - Guardrails enforce **at most 1 open PR per canonical artifact ID** (`PRD-NNNN`, `RQ-NNNN`, `MKT-NNN`, `WS-NNN`) and **0 same-repo drafting child PRs** spawned by autonomous reviewers.
   - **Code, schema, and platform commits & PRs** retain a **Foundry-standardized `docs/changelog/YYYY-MM-DDTHHMMSSZ-<slug>.md` (UTC)** decision record relative to the repository/platform, recording key session issues, user decisions, and explicit trade-offs made.
3. **Forgejo Milestones & Product Kanban Board Convention:**
   - Active issues across product and platform repositories are grouped under **Forgejo Milestones** with explicit target ship dates (`due_on`).
   - Milestone ship dates are synced back onto the canonical product issue (`<org>/product#N`) so stakeholders have one authoritative delivery date per product initiative.
   - Only the **Product** Kanban project board (`<org>/product`) is maintained for cross-initiative visibility (`Backlog` → `Active` → `Gate / Review` → `Shipped`). Individual engineering repositories intentionally **do not** maintain separate Kanban boards to avoid duplicated status grooming.
4. **Recursive Schema Validation Gate:**
   - [`scripts/validate-usecases.mjs`](../../scripts/validate-usecases.mjs) validates fixture JSON files (`prd-requirements.json`, `project.json`, `pull-request.json`) recursively against Draft 2020-12 JSON Schemas via [`scripts/json-schema-2020-12.mjs`](../../scripts/json-schema-2020-12.mjs), failing closed on nested `$ref`, `enum`, `pattern`, and `additionalProperties` violations.

## Storage & Security Boundaries

- **Host-agnostic contract:** No hardcoded hostnames, private tokens, or single-org secrets appear in the standard or validator.
- **No silent split-brain:** Disabling mirror Issues/PRs and capping open PRs at 1 per artifact ID eliminates duplicate review threads and stale-branch drift.
- **Low-noise persistence:** Routine status stays on Forgejo issues (cheap, monotonic, zero CI runner cost); durable architectural decisions stay in Git (`docs/changelog/`).

## Operational Value

- Eliminates PR spam on knowledge and tracking repositories while preserving auditable decision records (`docs/changelog/`) on every engineering change.
- Gives product owners one Product Kanban board and milestone-synced ship dates without forcing engineers to groom per-repo boards.
- Catches nested schema regressions deterministically in `<100ms` via recursive Draft 2020-12 validation.
