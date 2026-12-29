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

## Direct commits for generated state

A scheduled or explicitly enabled manual run on protected main may record a private, machine-owned observation, digest block or allocation receipt directly when reviewed repository policy names the producer, inputs, exact destinations and validation gates. Keep narrative progress on the canonical issue. Use a PR for code, workflows, schemas, permissions, manifests, new ownership boundaries, human knowledge, editorial decisions and [public projections](USC-0029-reviewed-data-payload-promotion.md). Allocating an ID does not approve its eventual content.

### Publication contract

1. Prepare without write credentials. Bind the result to the source revision, selected keys and run. Require complete, approved live evidence where applicable. Treat model text as data and reject executable markup, reserved delimiters, sensitive fields and missing or duplicate records. Dry runs never publish.
2. Give only the trusted publisher a short-lived repository writer accepted by branch policy. Prefer a server-enforced path restriction or a broker bound to repository, workflow, main and exact paths. A bot author string grants no authority. Never substitute owner/admin credentials or weaken protection on denial.
3. Derive paths from reviewed inputs. Replace only uniquely marked generated regions, preserving all other bytes and unselected records. Reject symlinks, unexpected modes, renames, deletions and paths outside the exact set. Validate the rendered tree and NUL-delimited staged diff before writing. Skip unchanged payloads without refreshing timestamps just to create activity.
4. Write all changes in one commit. [USC-0030](USC-0030-signed-gitops-ingress-validation.md) describes Forgejo CRUD signing and the [merge verification test](../../e2e/tests/signed-gitops-ingress.spec.ts). A server signature proves neither permission nor freshness. For independent files, batch contents operations with original blob SHAs and create-only semantics for absent files. A client-side head check followed by fresh blob lookups can silently overwrite intervening edits. For invariants across files use the stronger protocol below.
5. Record stable operation key, input revision, workflow run and evidence digest in commit metadata or a private receipt. Verify the resulting SHA, paths and required signature on main. On ambiguous delivery read back before retrying. Report denied or exhausted writes and retain private evidence for review.

### Monotonic IDs under concurrent writers

Keep a durable high-water mark and mapping from immutable request key to ID and input digest. Read both at one main SHA. Return the existing ID on replay, rejecting a reused key with different input. Allocate above all historical reservations, including tombstones. Never recycle IDs or infer the next number from surviving filenames alone.

Commit the increment, mapping and initial record together with that SHA as sole parent. Use a server-enforced expected-head transaction or a normal non-force fast-forward push of that child. Never rebase a stale allocation. On conflict fetch main, recheck the key, recompute and validate from scratch with bounded retries. Workflow serialization alone cannot exclude other writers. If two requests see 41, only one can publish 42. The loser returns 42 for the same request or allocates 43 for a distinct one. Test both races, lost responses, no-op replay and rejected paths before enabling writes.

### Verification example for a filtered digest

Start with two watch sections and a human note. Dispatch one watch on main. Compare the server commit with its parent and require exactly the selected brief and shared index when both changed. Check the other section and note byte for byte. Replay the receipt and expect no commit. Edit the brief after preparation and before submission, then require the stale batch to fail without changing the index. Keep the run link, parent and resulting commit IDs, and changed paths as evidence. A successful reducer or local fixture alone does not demonstrate publication.
