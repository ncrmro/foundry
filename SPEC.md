# Feature Specification: Foundry software factory

**Feature Branch**: `doc/foundry-consolidation-spec`

**Created**: 2026-12-29

**Status**: Draft

**Input**: Consolidate assigned implementation and independent review under two factory accounts. Prepare a branch and task context when an issue opens, and let maintainers delegate approved research in the background.

This is the canonical specification. It extends the [original acceptance scenarios](docs/spec.md#user-scenarios--testing) and retains their requirement and outcome IDs. The pilot starts in one disposable repository.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Enroll a repository (Priority: P1)

As a repository operator, I can declare a repository and its Foundry policy. The operator provisions two non-admin Forgejo accounts. The reconciler applies the repository grants and ensures the repository has an entry point to the standard agent workflow.

**Why this priority**: Intake and independent review depend on distinct, scoped accounts and a managed workflow.

**Independent Test**: Reconcile an enrolled test repository twice. Verify account identity, access, workflow presence, and the absence of duplicate writes on the second pass.

**Acceptance Scenarios**:

1. **Given** an enrolled repository and missing bot accounts, **When** the operator provisions identities and runs reconciliation, **Then** Forgejo has distinct `foundry` and `foundry-review` accounts and the repository has the grants and workflow entry point required by its declared policy.
2. **Given** an existing workflow with local changes, **When** reconciliation detects an incompatible entry point, **Then** the operator can see the drift and the repository's protected-file review process governs any update.
3. **Given** an enrolled repository and a neighboring unenrolled repository, **When** reconciliation succeeds, **Then** each bot has only the grants declared for its role and repository.

---

### User Story 2 - Ask Foundry to take work (Priority: P1)

As a contributor with repository write access, I can assign an issue or PR to Foundry or mention `@foundry` in an open issue or PR conversation. I can see whether Foundry accepted the work and where to follow it.

**Why this priority**: The person making the request stays in the Forgejo conversation that holds the task and its history.

**Independent Test**: Assign a test issue to Foundry and submit qualifying mentions on a separate issue and PR. Repeat a delivery and post from a caller with read-only access. Inspect the acknowledgement and workflow records.

**Acceptance Scenarios**:

1. **Given** an enrolled repository that permits implementation and an authorized caller, **When** the caller posts a qualifying `@foundry` request, **Then** one standard `agent.yml` run is linked to the source conversation.
2. **Given** an unauthorized user, an unsupported command, or an unenrolled repository, **When** a mention is posted, **Then** implementation does not start.
3. **Given** a request that has been accepted, **When** Forgejo redelivers the same comment event, **Then** the existing work record is reused and no second run starts.
4. **Given** an authorized assignment to `foundry` on an enrolled repository, **When** Forgejo delivers the assignment event, **Then** it reaches the standard workflow under the same repository policy as a mention.

---

### User Story 3 - Get an independent review (Priority: P1)

As a PR author or maintainer, I can request `@foundry-review` and see a native Forgejo verdict tied to the revision that was reviewed. This also covers review of Foundry-authored PRs when repository policy calls for it.

**Why this priority**: Human merge and lights-out operation both depend on trustworthy, revision-specific review.

**Independent Test**: Request review on a human-authored PR, then on a Foundry-authored PR. Update a branch during review and verify the previous verdict cannot satisfy the new revision's Foundry review requirement.

**Acceptance Scenarios**:

1. **Given** a reviewable PR, **When** an authorized review request reaches the workflow, **Then** `foundry-review` submits a native verdict with the reviewed head commit recorded.
2. **Given** a Foundry-authored PR, **When** independent review runs, **Then** the review uses the reviewer identity and its own credentials. A workflow running as the author cannot satisfy the independent review requirement.
3. **Given** a human PR with no review request, **When** a contributor pushes a commit, **Then** no resident starts reviewing. An explicit request for an individual resident starts only that resident’s review.
4. **Given** a review in progress, **When** the author updates the head before publication, **Then** the reviewer discards the stale result and reports the superseding commit.

---

### User Story 4 - Send a Foundry command from Chatto (Priority: P1)

As a Chatto user with access to a Forgejo repository, I can start work, request review, check status, and pause work. I get a reply in the originating thread with the relevant Forgejo link when the thread audience is authorized to see it.

**Why this priority**: A chat request can reach the same durable workflow as a native Forgejo request. The repository owner keeps control of who can start work.

**Independent Test**: Exercise all four commands with a linked Forgejo account. Verify that read-only access permits status but cannot change work, and that an unlinked account or a room without target access receives no private details. Pause a queued item and an item with an active stage, then replay a recovery event.

**Acceptance Scenarios**:

1. **Given** a linked Chatto user with write access to an enrolled repository, **When** the user starts work or requests a review, **Then** Foundry records the request in Forgejo and returns a link to the corresponding work or review.
2. **Given** a linked Chatto user with read access and a thread audience authorized to see the target, **When** the user checks status, **Then** Foundry reports the current stage, any blocker, and a Forgejo link. Checking status starts zero runs.
3. **Given** an authorized pause request, **When** Foundry records the pause, **Then** it reports whether a stage is still active and blocks new stages, automatic retries, and merge requests for that item until an authorized actor clears the pause.
4. **Given** an unlinked user, insufficient Forgejo permissions, or an audience that cannot access the target, **When** a command is attempted, **Then** Foundry leaves the work state intact and discloses no private repository details to the room.

---

### User Story 5 - Set how far automation can go (Priority: P1)

As a repository owner, I can choose which stages Foundry may run and which paths qualify for unattended merge. I can still see what stopped a request from progressing.

**Why this priority**: Repositories need different levels of autonomy while sharing the same workflow and keeping their existing Forgejo gates.

**Independent Test**: Run the same eligible change under each autonomy policy. Repeat with a PR that touches an excluded path, has a failed check, or requires a human approval. Where automated recovery is enabled, interrupt a stage and verify that the next run continues from the recorded state or escalates.

**Acceptance Scenarios**:

1. **Given** a policy that allows implementation with human merge, **When** implementation and review succeed, **Then** Foundry leaves the PR ready for a human merge.
2. **Given** a lights-out policy and a PR confined to permitted paths, **When** independent review covers the current head and Forgejo's required gates pass, **Then** Foundry can queue the PR through Forgejo's normal merge mechanism.
3. **Given** a PR touching a path outside the lights-out policy or a required gate that is still pending, **When** the factory evaluates merge eligibility, **Then** the PR stays open and the run records the blocking condition.
4. **Given** a stalled stage in a repository that permits automated recovery, **When** Foundry evaluates the saved work state, **Then** it resumes or retries within policy and tells the maintainer when a decision is required.

---

### User Story 6 - Run lights out from an approved backlog (Priority: P1)

As a maintainer of the enrolled test repository, I can approve an eligible backlog item in advance. Foundry can claim it through the standard workflow, deliver a PR, obtain independent review, and complete the normal Forgejo merge without another human request.

**Why this priority**: The first release needs to demonstrate the entire lights-out path, including how work starts without a new mention or assignment.

**Independent Test**: Approve one eligible item in a test repository with lights-out intake and merge enabled. Observe pickup, implementation, current-head review, required checks, and the final merge. Use a second, ineligible item to verify that Foundry leaves it unclaimed.

**Acceptance Scenarios**:

1. **Given** an explicitly enrolled test repository and an open backlog item approved for unattended work, **When** a policy-authorized pickup occurs, **Then** Foundry claims the item once and starts the standard workflow with the approval recorded in Forgejo.
2. **Given** a paused, unapproved, already claimed, or out-of-scope item, **When** Foundry evaluates the backlog, **Then** it starts no new work for that item.
3. **Given** a PR produced from the approved item, **When** its current head has independent approval and passes the repository's required gates, **Then** Forgejo records a merge through its normal merge mechanism. The linked issue, PR, and run identify the path from prior approval to merge.

---

### User Story 7 - Pick up an issue with its branch ready (Priority: P1)

As a developer, I can open an issue and start from a prepared branch with the same instructions a later assignee will see.

**Why this priority**: Developers can use the handoff even when no agent is available.

**Independent Test**: Open an unassigned issue titled `docs: Fix API links`, edit its title and follow the packet’s issue URL before assigning anyone. Then assign it to a human and replay both deliveries. Compare the first receipt with the final checkout.

**Acceptance Scenarios**:

1. **Given** issue 42 with no type label, **When** it opens, **Then** the developer receives `doc/issue-42-fix-api-links` and a task packet. No model runs.
2. **Given** a receipt for that issue, **When** the assignment changes, **Then** the branch and original base remain stable and the handoff reflects the current assignees.
3. **Given** an eligible assignment to `@foundry`, **When** two deliveries race, **Then** one worker claims the receipt and opens one PR as `@foundry`.
4. **Given** a prepared issue, **When** the last assignee is removed and a stale assignment arrives later, **Then** the refreshed packet lists zero assignees, preserves the ref and base and starts no work.
5. **Given** an unassigned issue with a packet, **When** a maintainer edits only its title and no later event occurs, **Then** following the packet’s canonical URL shows the edited issue immediately. The original branch slug stays fixed, and no model starts.

---

### User Story 8 - Delegate a research question (Priority: P1)

As a maintainer, I can send an approved question to independent researchers and review the combined evidence before publishing findings.

**Why this priority**: A maintainer needs to control what leaves the repository and distinguish missing evidence from agreement.

**Independent Test**: Assign one approved, sanitized question and one private question. Inspect provider requests, evidence receipts and the proposed findings.

**Acceptance Scenarios**:

1. **Given** an approved packet and eligible assignment, **When** planning succeeds, **Then** one bounded set of evidence tasks runs and synthesis identifies sources, disagreements and failed tasks in a research PR.
2. **Given** private sources, personal information or missing classification, **When** assignment occurs, **Then** the request stays on self-hosted capacity or waits for triage. No hosted provider receives it.
3. **Given** a failed plan or empty list of tasks, **When** the workflow reaches fan-out, **Then** it stops before scheduling cells and reports the planning failure.

### Edge Cases

- A branch already exists without a matching receipt, or a prefix such as `release/*` is protected. Stop for a maintainer decision without adopting the ref or weakening protection.
- Assignment arrives before the open event. The first delivery creates the receipt. The later open event cannot claim work.
- An issue body suggests a command or a private link. Treat it as untrusted text and ignore it when resolving hooks and authorized references.

- An account exists under one of the desired logins but is not the declared managed identity. Reconciliation reports the conflict and leaves the account intact.
- A bot reply mentions Foundry, a comment quotes an earlier mention, or a delivery is retried. These events do not start new work.
- The PR head changes, the PR closes, or the maintainer withdraws authorization or pauses work while it is pending. Each later stage rechecks eligibility before acting. A pause received after a merge completes leaves the completed merge intact.
- Two workers see the same approved backlog item or a maintainer also assigns it manually. The recorded claim prevents a second active run.
- A repository policy is missing or invalid, or the PR mixes allowed and excluded paths. Unattended merge is unavailable.
- CI recovery reaches its retry limit or the same failure repeats. Recovery stops and leaves a diagnostic linked to the PR.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The privileged operator MUST provision separate `foundry` and `foundry-review` Forgejo identities. The reconciler MUST converge the declared grants for enrolled repositories. Reconciliation MUST be idempotent and audit mode MUST be read-only.
- **FR-002**: The reconciler MUST ensure an enrolled repository has one managed entry point into the standard `agent.yml` workflow. Changes to protected files MUST follow the repository's existing review and merge requirements.
- **FR-003**: The standard workflow MUST accept native assignment and qualifying `@foundry` mentions from authenticated users with effective Forgejo repository write access. The target MUST be open and enrolled. Existing Forgejo repository permissions govern authorization. A repository MAY impose stricter intake limits.
- **FR-004**: Each accepted request MUST record the originating repository, issue or PR, caller, event identity, and workflow run. Duplicate deliveries MUST resolve to the same request.
- **FR-005**: The reviewer MUST use credentials distinct from the implementer's. The reviewer MUST be able to submit native reviews within scope. The reviewer MUST lack branch-push and protection-management access. A verdict MUST identify the exact reviewed PR head. If publication requires broader access, a trusted publisher MUST keep that credential outside the model job and limit its use to the verified revision.
- **FR-006**: Each enrolled repository MUST declare which workflow stages Foundry may run without human intervention. Permissions for implementation, review, recovery, and merge MUST be evaluated separately. The policy MUST support progressively greater autonomy through lights-out operation and preserve human approval wherever Forgejo requires it.
- **FR-007**: Unattended merges MUST require explicit repository and path eligibility, independent approval for the current PR head, passing required checks, and satisfaction of all Forgejo branch protections, CODEOWNERS requirements, and human holds. An open branch profile alone grants no unattended merge authority.
- **FR-008**: Policy-enabled CI recovery MUST be bounded by a retry limit and a stop condition. It MUST stop on a recurring failure or infrastructure blocker and record a diagnostic for the maintainer.
- **FR-009**: Provisioning authority MUST be isolated from agent execution. A workflow MUST receive only the credentials for its current role. Receipts and status messages MUST omit credentials.
- **FR-010**: The first release MUST support native Forgejo assignment, Forgejo mentions, and Chatto commands to start work, request review, check status, and pause work. Chatto MUST resolve the caller to a Forgejo identity and enforce the same repository policy. Status MUST require read access and MUST leave the work state intact. Chatto MUST record accepted state-changing requests and their workflow runs in Forgejo.
- **FR-011**: Automated continuation MUST retain the current stage, attempt count, relevant PR head, and blocking condition across runner restarts. It MUST apply repository limits and escalate work that requires a human decision.
- **FR-012**: When a repository explicitly enables lights-out backlog intake, Foundry MUST be able to claim eligible work previously approved by an authorized maintainer without a new request. It MUST record that approval and claim in Forgejo, enforce the repository's eligibility and concurrency limits, and start work through the standard workflow. Ordinary issue creation carries no backlog approval.
- **FR-013**: Pausing work MUST persist against the work item and prevent new stages, automatic retries, and new merge requests until the pause is explicitly cleared by an authorized actor. The requester MUST receive the status of any active stage or already queued merge. If a queued merge can still be withdrawn through Forgejo, Foundry MUST withdraw it and report the outcome.
- **FR-014**: Enrolled repositories MUST forward issue opened, assigned and unassigned events to one reusable CPU workflow running trusted default-branch code. It MUST serialize by repository and issue and make zero model calls. On every delivery and before resuming work, read current assignees from the forge and refresh the handoff from that snapshot. Unassignment only refreshes an existing receipt. It MUST NOT create a branch or claim work. If authorization has been withdrawn, block subsequent stages and recovery. A branch creation event may verify an existing ref.
- **FR-015**: The workflow MUST choose one trusted type label, otherwise a recognized title prefix, otherwise `chore`. Allowed types are `feat`, `fix`, `chore`, `doc`, `release`, `spike` and `milestone`. Normalize `docs` to `doc` for refs only. Use `<type>/issue-<number>-<slug>`. Strip the recognized prefix, lowercase the title, collapse runs outside ASCII letters and digits to hyphens, truncate to 60 characters, trim edge hyphens and fall back to `task`.
- **FR-016**: Preflight MUST persist the first ref and default-branch base SHA, verify ownership on reuse and render `TASK.md` from the versioned JSON packet outside the merge diff. The packet and task file MUST link to the live issue for title and instructions, without caching mutable prose. Readers and workers resolve that link at use time. Only trusted policy may declare validation hooks and authorize related links. Restrict receipts and packets to repository readers.
- **FR-017**: Native assignment, an authorized mention, a Chatto start and approved backlog pickup MUST converge on a recorded assignment and atomic claim. Recheck eligibility before execution and recovery. Opening alone MUST NOT authorize agent work.
- **FR-018**: An authorized maintainer request, PR assignment, CODEOWNERS request or enrolled workflow can initiate factory review. The factory MUST select `@foundry-review` as its default reviewer. Deduplicate by repository, PR, head SHA and reviewer. Isolate the review job from implementation and recheck the head immediately before publishing. Residents such as `@vega` and `@luce` MUST require an explicit individual request or assignment. Preserve human owners and merge opt-outs.
- **FR-019**: Product requirements, marketing, workshop, agents and evaluations MUST link to the canonical research question. The research repository owns classification, findings and pinned receipts. Executable work stays in its owning repository or a reusable action.
- **FR-020**: Authors MUST minimize each packet to need-to-know inputs. Hosted execution requires a validated, approved `sanitized-external-ok` packet. Each cell MUST receive only approved inputs and use an eligible gateway model. Paid providers require explicit opt-in. Batch and evaluation requests MUST send `Client-Name: evals`.
- **FR-021**: Each eligible research claim MUST start one plan, bounded evidence fan-out and synthesis. Record source URLs, model and provider, revisions, artifact digests and partial failures. Promote findings only through a reviewed research PR.
- **FR-022**: To roll back, the operator MUST pause work, inspect active jobs and queued merges, disable the affected stage in repository policy, revert enrollment through review and revoke unused grants. Retain receipts and require explicit clearance before resuming.
- **FR-026**: Enrolled repositories MUST default to squash merges (`allow_squash_merge: true`, `default_merge_style: "squash"`, `allow_merge_commits: false`) so `main` maintains a linear, atomic Conventional Commit history. Unattended Foundry merges MUST ALWAYS use `squash`. Repositories that maintain `milestone/*` or `release/*` integration branches MAY explicitly enable `allow_fast_forward_only_merge: true` (to fast-forward already-squashed milestone commits onto `main` without merge commits) or promote individual squashed commits via cherry-pick PRs; `allow_merge_commits` MUST stay `false` unless explicitly overridden with human sign-off. The reconciler MUST audit and converge these repository merge settings in read-only `--mode audit` and `--mode reconcile`.
- **FR-027**: The default Foundry posture for enrolled repositories MUST be **human release approval**: authorized work (via native assignment, qualifying `@foundry` mention, Chatto start, or approved backlog pickup per `FR-003`/`FR-012`/`FR-017`) and undrafted ordinary pull requests MUST flow through `@foundry` implementation, `@foundry-review` independent native review, and `@foundry` squash auto-merge once `@foundry-review` approves and required checks pass, UNLESS explicitly opted out (`--draft`, `no-auto-merge` label, `Auto-merge: false` in the PR body, `no-agent`/`no-agents`, or repository opt-out). Human approval MUST be enforced across three complementary layers: (1) Foundry-managed `CODEOWNERS` path rules routing release metadata (`^(\.release/.*|cliff\.toml)$`) and policy/governance files (`^(CODEOWNERS|docs/CODEOWNERS|\.gitea/.*|\.forgejo/.*|\.github/.*|AGENTS\.md|CLAUDE\.md|\.agents/.*)$`) to Forgejo's built-in `@<org>/Owners` team on organization repositories and `@<maintainer>` on personal user repositories; (2) Forgejo `release/*` branch protection (`enable_merge_whitelist: true`, human approval whitelist) and release tag protections (`v*`, `*-v*`, `*-rev*`) whitelisted to human maintainers; and (3) runtime enforcement (`ncrmro/agents` `isReleasePullRequest`) blocking auto-merge on release pull requests (`release-please--*`, `chore(release):*`, `.release/**`, `cliff.toml`, or `release/*`). Foundry bots MUST NEVER auto-merge release pull requests or mutate Forgejo's built-in `Owners` team.

- **FR-030**: The reconciler MUST restore declared reviewer access before delivering repository files. It MUST verify the effective collaborator permission or the organization team permission, membership and repository binding. A missing read grant MUST NOT be repaired by granting write or admin access. Unrelated grants and human ownership rules MUST survive reconciliation.
- **FR-028**: Branch lookups MUST encode individual path segments and preserve slash separators. Query parameters MUST encode the full ref. A failed lookup other than a confirmed 404 MUST NOT create a branch. A failure MUST retain verified actions in the affected repository report, continue independent repositories and fail the aggregate run. Repeating a successful repair MUST produce no writes.
- **FR-029**: Assignment-only review policy MUST distinguish a CODEOWNERS request from an assignment. The declared reviewer MUST have access and be accepted by both the caller and reusable workflow. Audit MUST flag retired bot routes, conflicting workflow filenames, and absent assignment triggers. A skipped or successful wrapper job alone MUST NOT count as a submitted review.

### Autonomy policies

These policies describe increasing degrees of autonomy. Repository owners can set tighter bounds within each policy.

| Policy | Permitted work | Human checkpoint | Reconciler / Repo Mapping |
| --- | --- | --- | --- |
| Review only | Review an explicitly requested PR. | Implementation and merge stay with the maintainer. | `SOFTWARE_FACTORY_ENABLED=false` (or no agent entry point); explicit `@foundry-review` request. |
| Human merge | Implement requested work, open a PR, and obtain independent review. | A human merges the PR. | `SOFTWARE_FACTORY_ENABLED=true` + repo/PR `no-auto-merge` label or `Auto-merge: false` body opt-out. |
| Automated recovery | Continue eligible work after interruption, address review feedback, and retry recoverable CI failures within policy. | A human merges the PR and handles escalations. | `SOFTWARE_FACTORY_ENABLED=true` + recovery enabled + human-merge opt-out. |
| Human release approval *(default)* | Automatically implement assigned work, independently review (`@foundry-review`), and squash-merge (`@foundry`) undrafted ordinary PRs unless opted out. | A human reviews and merges release PRs (`.release/**`, `cliff.toml`, `release-please--*`, `release/*`), policy/governance file PRs (`CODEOWNERS`, `.forgejo/**`, `AGENTS.md`, `CLAUDE.md`, `.agents/**`), and release tags (`v*`, `*-v*`, `*-rev*`). | Profile `auto-merge` (default), `SOFTWARE_FACTORY_ENABLED=true`, `CODEOWNERS` release+policy rules, `release/*` & tag protections. |
| Lights out | Pick up eligible items from an approved backlog and carry them through implementation, review, recovery, and Forgejo's merge process. | Approve backlog eligibility in advance. Escalate policy limits, protected paths, required human approvals, and unresolved failures. | Profile `auto-merge` (or `strict`/`signed-gitops`) + explicit backlog-intake opt-in per `FR-012`. |

#### Two-Tier Review & Release Model

Human release approval is the default because maintainers often do **not** want to review individual ordinary PRs one by one. Instead, Foundry separates continuous per-PR execution from higher-level release/RC sign-off:

- **Layer 1 — Per-PR Factory (`@foundry` + `@foundry-review`):**
  - **Draft-PR discipline:** Open PRs as drafts (`--draft`) while work is in progress or waiting on human sign-off. Marking a PR ready (`ready_for_review`) under `Human release approval` automatically triggers `@foundry-review` and queues `@foundry` squash auto-merge once approved and required checks pass (unless opted out with `no-auto-merge` / `Auto-merge: false` or touching release/policy paths).
  - **`@foundry` assignment judgment:** Assign `@foundry` to issues in an initiative's `active` (or `rc`) milestone per `priorities.md` and the PRD milestone lifecycle; leave `next` and `parked` milestone issues unassigned so the factory does not expand scope ahead of priority.
- **Layer 2 — RC / Release Checkpoint (`@luce`, `@vega`, `@drago` → `@ncrmro`):**
  - Release candidates (`rc`) act as the natural batch checkpoint across accumulated work landed on `main` by Layer 1 (referenced in internal notes, `priorities.md`, and changelogs).
  - Before `@ncrmro`'s final human release approval and merge, resident agents provide domain-level batch review of the accumulated RC/release diff: **`@luce`** (product, marketing, design), **`@vega`** (engineering, architecture), and **`@drago`** (ops, security, infrastructure).
  - The reconciler enforces the human release boundary consistently across websites (`ncrmro/website`, `ks/website`, `eonmun/website`, `sunny/website`, `artera/website`), `ncrmro/product` (`release.yaml` / PRD milestone RCs), `ncrmro/marketing` (launch/campaign releases), and `ks/*` via `CODEOWNERS` release/policy rules, `release/*` branch protections, `v*`/`*-v*`/`*-rev*` tag protections, and `ncrmro/agents` `isReleasePullRequest`.

Unenrolled repositories start no Foundry work. The first release MUST demonstrate lights-out operation on one explicitly enrolled test repository.

### Key Entities

- **Task packet** — Schema version, canonical issue URL and number, branch, original base SHA, normalized type, assignees, authorized PRD and RQ links, policy and AGENTS.md references, validation hooks and run ID.
- **Preflight receipt** — Repository and issue, immutable branch choice and base, packet reference and any execution claim.
- **Research packet** — Question ID, classification, approved inputs per cell, provider eligibility and evidence references.
- **Foundry identity** — Forgejo account, declared role, and scoped grants for enrolled repositories.
- **Repository policy** — Allowed workflow stages, path conditions, supervisory limits, and any human approval requirements.
- **Work request** — Source conversation and event, requesting actor, target repository or PR, decision, and workflow run.
- **Review record** — Reviewer identity, PR head commit, native verdict, and source run.
- **Continuation record** — Current stage, attempt history, relevant PR head, pause state, and escalation state for recovering an interrupted request.
- **Backlog approval and claim** — An approved item, authorizing maintainer, applicable intake policy, and the one active claim that can start work.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: From a clean Forgejo instance, reconciling a test enrollment results in exactly two managed identities and one repository entry point. A second run records zero writes for those resources.
- **SC-002**: The intake acceptance matrix covers Forgejo mentions, native assignment, and Chatto. It produces one standard run for each authorized work request, zero additional runs on replay, and zero implementation runs for unauthorized or unenrolled requests.
- **SC-003**: Every review in the acceptance matrix records a distinct reviewer and the exact head commit. A superseding commit makes the prior verdict ineligible for unattended merge.
- **SC-004**: The policy matrix queues an unattended merge only for an explicitly eligible, approved PR with green required checks. Missing policy, mixed-path changes, code-owner holds, and failing checks each demonstrate a blocked merge.
- **SC-005**: The recovery test demonstrates a successful retry for an eligible failure and a recorded stop at the configured retry limit or circuit breaker.
- **SC-006**: Acceptance tests exercise all four Chatto commands. A paused item starts zero further stages, retries, or new merge requests while the pause is active. Status reads create zero workflow runs.
- **SC-007**: One explicitly enrolled test repository demonstrates an approved backlog item proceeding from a single automatic claim to a completed Forgejo merge. The evidence links prior approval, the standard workflow run, native review of the merged head, required check results, and the merge event. The ineligible control item produces zero claims and runs.
- **SC-008**: Duplicate and out-of-order deliveries yield exactly one branch and one original base per issue. Opening alone starts zero model runs. Assignment to `@foundry` produces one bot-authored PR with no generated task files in its diff.
- **SC-009**: The pilot records denied cross-role operations, one standalone review of a human PR, zero default resident reviews, one explicitly requested resident review and zero stale verdicts published after a head change.
- **SC-010**: One intentional check failure recovers within budget. A repeated infrastructure failure escalates. Protected-path and human-hold controls each yield zero unattended merges.
- **SC-011**: One sanitized question yields a hosted run and reviewable evidence. The private control yields zero hosted calls. Every pilot exercise includes live run links, commit IDs where applicable and redacted receipts.
- **SC-013**: A read-only reconciler audit reports every enrolled repository whose `default_merge_style`, `allow_squash_merge`, or `allow_merge_commits` drifts from squash-default policy (`FR-026`). Converging those repositories enforces `default_merge_style: "squash"` and `allow_merge_commits: false`, while preserving explicit `allow_fast_forward_only_merge: true` opt-ins for `milestone/*` promotion and producing zero writes on a second pass.
- **SC-014**: Every enrolled repository under the default human-release-approval posture (`FR-027`) has `SOFTWARE_FACTORY_ENABLED=true`, Foundry-managed `CODEOWNERS` routing `.*` to `@foundry-review` / `@<org>/foundry-reviewers`, `^(\.release/.*|cliff\.toml)$` to `@<org>/Owners` (organizations) or `@<maintainer>` (personal user namespaces), and `^(CODEOWNERS|docs/CODEOWNERS|\.gitea/.*|\.forgejo/.*|\.github/.*|AGENTS\.md|CLAUDE\.md|\.agents/.*)$` to `@<org>/Owners` / `@<maintainer>`, `main` open to `@foundry` squash auto-merge after independent review, and `release/*` + release PRs hard-gated on human approval and merge.

- **SC-015**: Remove reviewer access in personal and organization fixtures. Audit detects drift without writes. Apply restores read access, verifies membership and attachment, and a second pass has zero actions. Inject a 400 during a slash-containing branch lookup. The report retains successful access repairs, another repository completes and the run fails. Verify assignment and a reviewer-authored verdict against the exact revision separately.

## Observability, Metrics, Annotations & Backfill

The supported factory runs on Forgejo and Compose. Grafana, Kubernetes, DuckLake and the following queries are optional reference integrations. An operator can meet the same evidence requirements with native Forgejo records and a local ledger. Keep site-specific selectors, deployment state, private dashboard URLs and reload commands in the operator runbook.

### Changelog evidence

Append dated amendments without rewriting original observations. Record these fields for each decision.

| Field | Evidence |
| --- | --- |
| Decision | PR or issue, immutable revision, run or artifact, and verified activation UTC or unknown |
| Window | Baseline and comparison UTC [start, end), observation UTC, coverage and freshness |
| Observability | Measure, units, value and denominator, datasource and exact query, definition and applicable alert. For dashboards, give UID and panel ID here and time-bounded links in the deployment register. Identify source-only panels until verified live. |
| Annotations | When enabled, record source UTC milliseconds, FR-024 tags and annotation ID or pending. Distinguish tests from production transitions. |
| Product metrics | Fact or macro, atomic grain, dimension keys, immutable input and query per FR-025 when enabled |
| Interpretation | Supported comparison, gaps and reason to revisit. Current counters cannot reconstruct historical outcomes. |

Use `Observability: N/A` or `Product metrics: N/A` only for inapplicable fields. Mark unavailable evidence unknown.

Every reproducible query in a changelog entry or an `## Amended: Observability, Annotations & Links` section MUST appear in its own fenced code block. Start both fences at column one. Open with three backticks immediately followed by a lowercase language tag and close with three backticks alone. Include exactly one query, which may span lines. Keep prose, links and results outside the block.

Use `promql` for Prometheus or Mimir, `logql` for Loki, `graphql` for a GraphQL API when applicable, and `sql` for DuckDB or DuckLake Kimball queries. Extractors MUST also accept `loki` as an alias for `logql`. The first line inside the block may contain one metadata comment. Use `-- measure=<id> grain=<grain> macro=<name>` for SQL and `# measure=<id> datasource=<ds> panel=<uid>/<panel_id>` for the other languages.

### Live cluster metrics and SLIs

**FR-023**: Each pilot MUST record observation time, reproducible query, source coverage and freshness. Include dashboard UID and panel where available. Use UTC half-open windows. Missing telemetry stays unknown. A successful check, a merged change and an activated pilot are separate events.

The [optional dashboard](docs/runbooks/grafana/foundry-observability-dashboard.json) uses UID `foundry-observability-v1`. The reference window ends at 2026-12-29 18:00 UTC. Use `?from=1798563600000&to=1798567200000&viewPanel=<id>` on the operator’s dashboard. The deployment runbook carries the measured baseline, absolute panel links and exact site queries. These portable examples define the comparison.

| Panels | Measure | Check before interpreting |
| --- | --- | --- |
| 2–3, 13 | Runner working set and CPU against requests, available pod slots | Resource headroom alone cannot establish schedulability. Check taints and placement constraints. |
| 5–6, 9, 18 | Device and container writes, classified mirror hit share | Keep physical bytes separate from container counters. Show the denominator and retention gaps. |
| 8 | Fleet gzip bytes before and after compression | Require a positive uncompressed denominator for savings. No route attribution without matching labels. |
| 11–12 | Input plus output tokens/s and duration p95 by model and tier | An absent tier stays unknown. Select routes by `gen_ai_original_model`, group by normalized `gen_ai_request_model` and use access logs for traffic class. Token traffic establishes neither cost, decode speed nor physical placement. Do not equate histogram and log populations. |
| 14–17 | Failed jobs, unschedulability, readiness, missing telemetry, load health and lifecycle events | Evaluate [FoundryRepoReconcileFailed, FoundryReconcilerNotReady and FoundryReconcilerMetricsAbsent](docs/runbooks/grafana/foundry-reconciler-alerts.yaml) independently. |

```promql
sum(increase(spegel_mirror_requests_total{cache="hit"}[1h])) / sum(increase(spegel_mirror_requests_total{cache=~"hit|miss"}[1h]))
```

```promql
sum by(gen_ai_request_model,tier)(rate(gen_ai_client_token_usage_sum{gen_ai_token_type=~"input|output"}[1h]))
```

```promql
histogram_quantile(0.95,sum by(le,gen_ai_request_model,tier)(rate(gen_ai_server_request_duration_seconds_bucket[1h])))
```

```logql
sum by(traffic_class,model,status)(count_over_time({container="envoy"} | json | __error__="" | model=~".*codex-subscription.*" [1h]))
```

### Anonymized reference measurements

These observations illustrate the optional queries. They are neither deployment prerequisites nor performance targets. In the hour ending at the reference cutoff, the runner namespace used 604 MiB of 1,190 MiB requested and 0.398 of 0.64 CPU cores. The limiting node had 0 of 110 pod slots free. The mirror recorded zero hits with approximately four misses. Device writes totaled 81.85 GB while container counters reported zero. Two active model series recorded 865.77 and 84.39 tokens/s, with respective p95 durations of 15.75 s and 39.94 s. Subscription logs contained 143 successful batch requests with p95 duration 11.64 s.

The preceding 24-hour sample across four repositories contained 1,100 Actions runs, 59 failures and 203 native verdicts, all from one resident reviewer. A separate 30-day single-repository query found 615 runs, 114 failures and 46 verdicts. Its median first verdict took 42 seconds. The earliest run was only six days old. A stale request watermark and missing historical metric blocks prevent a complete 30-day token comparison.

### Grafana event annotations contract

**FR-024** applies only to operators who opt into Grafana annotations. Compose-only installations need no collector or Grafana service. If enabled, the collector MUST project each transition once, using source UTC milliseconds and deduplicating on repository, kind and immutable receipt ID. In Grafana, use tags `foundry`, `repo:<owner/repository>`, `event:<kind>`, `outcome:<state>` and `receipt:<id>` on access-compatible dashboards. Keep request text, credentials and private source links out of shared annotations. Store the restricted evidence URL with the receipt. Show the same event on the runner, gateway and factory timelines through a tag query. Preserve original timestamps on replay. A second import must add zero events.

- Record reconciler apply, drift and failure. Separate bot identity and CODEOWNERS activation, wave rollback, pause and resume. Use the verified policy activation time for cohort splits.
- Mark preflight failure, stale review rejection, recovery success, escalation and exhaustion. Alert on a failed preflight or exhausted recovery within 15 minutes and on three stale rejections in one hour. These are initial pilot thresholds. Record unschedulability after ten minutes.
- Record research start, denial, partial completion, failure and completion. Distinguish action resolution failure from planner failure. Historical candidates require verified source times before import.

### Kimball analytics and historical backfill

**FR-025** applies only to the optional analytics integration. Deployments without a lake can skip this entire subsection. When enabled, keep atomic facts and conformed dimensions. Use `dim_date` (UTC), `dim_org`, `dim_repo`, `dim_host`, `dim_model` and `dim_user` (stable account ID and effective role). Preserve unknown actors. Resolve renamed accounts and model aliases through reviewed mappings.

| Fact | Grain and source |
| --- | --- |
| fct_issue, fct_pull_request, fct_action_run | One repository and source object ID each. Preserve the distinction between run ID and repository-local run number. |
| fct_review | One submitted native verdict ID with PR, reviewer, reviewed SHA and time. Historical workload includes superseded decisions. Only current independent verdicts satisfy merge policy. |
| fct_factory_event, fct_recovery | One immutable transition and one terminal result per recovery episode respectively. Correlate via receipt, issue and run ID. |
| fct_ai_gateway_request, fct_ai_gateway_model_tokens_hourly | One request ID and one model per completed UTC hour. The owner lake’s ai_gateway_usage.sql defines both and v_codex_subscription_daily. Never multiply hourly tokens by joining to raw requests. |
| fct_atif_session | One repository, session and artifact digest. Keep measured usage separate from estimated prefix reuse, fixture mode and unknown values. |

1. Freeze the cutoff. Page issues, PRs, reviews and Actions, retaining PR creation time for older reviewed PRs. Deduplicate by source keys and verify counts. Where snapshots exist use [forgejo_issues_as_of](docs/runbooks/duckdb/evals/10_macros.sql) and [org_action_runs and repo_action_runs](docs/runbooks/duckdb/evals/30_ops.sql) on one snapshot date at a time. These macros read Parquet, not the API.
2. For the optional gateway integration, after source health recovers, use a single isolated copy of the hourly `etl-ai-gateway-usage` job with `ETL_SINCE=30d`. Reconcile Loki request IDs, Mimir completed hours and run watermarks. Missing hours cannot be counted as zero.
3. Read uncompressed ATIF-v1.8 using [workflow_ledger](docs/runbooks/duckdb/evals/40_workflows.sql) and [scoped lineage](docs/runbooks/duckdb/evals/45_atif_lineage.sql). Use [session](docs/runbooks/duckdb/evals/20_evals.sql) and [ablation](docs/runbooks/duckdb/evals/25_n2k_evals.sql) macros for evaluation slices. Read preflight receipts from the protected state branch or its private archive. Never assume public Pages contains private packets.
4. Compare equal windows around verified activation. Report reviewer and author share among known actors, median seconds to first native verdict for PRs opened in-window, recovered episodes over terminal episodes, and measured cached tokens divided by measured prompt tokens. Use [foundry_usage](docs/runbooks/duckdb/evals/10_macros.sql) for priced usage only. Subscription traffic alone establishes no per-token price.

**SC-012** is an optional replay test. Run it only for enabled integrations. Replaying identical input twice MUST leave the enabled outputs unchanged (fact counts and rates for analytics, annotation counts for Grafana). Mark the test inapplicable when neither is configured. For a pre-cutover control, record submitted verdicts by identity, failed and total runs, median first-verdict time and actual coverage. A missing recovery denominator or post-cutover cohort MUST remain unknown.

## Assumptions

- This is the portable Foundry contract. Downstream fleet configuration declares the enrolled repositories, policies, and any pilot path allowlists.
- `agent.yml` names the standard repository entry point. Existing callers may use the `.yaml` extension.
- Forgejo is the durable record for work requests and native PR reviews. Chatto is the first chat entry point. Slack remains a reference integration for a later release.
- GitHub Copilot supplies the intake precedent for repository write access, native assignment, and scoped PR follow-up. Foundry uses Forgejo accounts, events, and Actions to deliver that behavior.
- Gas Town supplies the operating precedent for durable work state, recovery, escalation, and gated merging. Foundry retains Forgejo as the work and review record.
- Foundry issue #23 provides the existing grants, independent review, and bounded CI recovery requirements. This proposal uses the `foundry` and `foundry-review` account names.

## References

- [ChatOps slash commands and mentions](docs/usecases/USC-0002-chatops-slash-mentions.md)
- [Slack and Chatto bridge](docs/usecases/USC-0014-chatops-slack-chatto-bots.md)
- [Assignment-driven intake and lights-out merge](docs/usecases/USC-0019-assignment-driven-agent-intake.md)
- [Foundry reconciler](docs/runbooks/k8s/reconciler/README.md)
- [GitHub Copilot cloud agent intake and access rules](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/troubleshoot-cloud-agent)
- [Gas Town operating model](https://github.com/gastownhall/gastown)
- [GitHub Spec Kit feature specification template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md)
