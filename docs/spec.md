# Feature Specification — Foundry software factory

Start with the [factory specification](../SPEC.md). This page preserves the original acceptance scenarios and links. The root specification governs subsequent changes.

**Status** Proposed acceptance criteria for [USC-0019](usecases/USC-0019-assignment-driven-agent-intake.md) and [USC-0014](usecases/USC-0014-chatops-slack-chatto-bots.md). The scenarios below describe tests to run in an explicitly enrolled repository. They do not enable intake or grant permissions.

## User Scenarios & Testing

### User Story 1 — Enroll a repository (P1)

As a repository operator, I can declare a repository and its Foundry policy. The reconciler provisions the two Forgejo accounts, applies the repository grants, and ensures the repository has an entry point to the standard agent workflow.

**Why this priority.** Intake and independent review depend on distinct, scoped accounts and a managed workflow.

**Independent test.** Reconcile an enrolled test repository twice. Verify account identity, access, workflow presence, and the absence of duplicate writes on the second pass.

**Acceptance scenarios**

1. **Given** an enrolled repository and missing bot accounts, **when** the reconciler runs with provisioning authority, **then** Forgejo has distinct `foundry` and `foundry-review` accounts and the repository has the grants and workflow entry point required by its declared policy.
2. **Given** an existing workflow with local changes, **when** reconciliation detects an incompatible entry point, **then** the operator can see the drift and the repository's protected-file review process governs any update.
3. **Given** an enrolled repository and a neighboring unenrolled repository, **when** reconciliation succeeds, **then** each bot has only the grants declared for its role and repository.

### User Story 2 — Ask Foundry to take work (P1)

As a contributor with repository write access, I can assign an issue or PR to Foundry or mention `@foundry` in an open issue or PR conversation. I can see whether Foundry accepted the work and where to follow it.

**Why this priority.** The person making the request stays in the Forgejo conversation that holds the task and its history.

**Independent test.** Assign a test issue to Foundry and submit qualifying mentions on a separate issue and PR. Repeat a delivery and post from a caller with read-only access. Inspect the acknowledgement and workflow records.

**Acceptance scenarios**

1. **Given** an enrolled repository that permits implementation and an authorized caller, **when** the caller posts a qualifying `@foundry` request, **then** one standard `agent.yml` run is linked to the source conversation.
2. **Given** an unauthorized user, an unsupported command, or an unenrolled repository, **when** a mention is posted, **then** implementation does not start.
3. **Given** a request that has been accepted, **when** Forgejo redelivers the same comment event, **then** the existing work record is reused and no second run starts.
4. **Given** an authorized assignment to `foundry` on an enrolled repository, **when** Forgejo delivers the assignment event, **then** it reaches the standard workflow under the same repository policy as a mention.

### User Story 3 — Get an independent review (P1)

As a PR author or maintainer, I can request `@foundry-review` and see a native Forgejo verdict tied to the revision that was reviewed. This also covers review of Foundry-authored PRs when repository policy calls for it.

**Why this priority.** Human merge and lights-out operation both depend on trustworthy, revision-specific review.

**Independent test.** Request review on a human-authored PR, then on a Foundry-authored PR. Update a branch during review and verify the previous verdict cannot satisfy the new revision's Foundry review requirement.

**Acceptance scenarios**

1. **Given** a reviewable PR, **when** an authorized review request reaches the workflow, **then** `foundry-review` submits a native verdict with the reviewed head commit recorded.
2. **Given** a Foundry-authored PR, **when** independent review runs, **then** the review uses the reviewer identity and its own credentials. A workflow running as the author cannot satisfy the independent review requirement.

### User Story 4 — Send a Foundry command from Chatto (P1)

As a Chatto user with access to a Forgejo repository, I can start work, request review, check status, and pause work. I get a reply in the originating thread with the relevant Forgejo link when the thread audience is authorized to see it.

**Why this priority.** A chat request can reach the same durable workflow as a native Forgejo request. The repository owner keeps control of who can start work.

**Independent test.** Exercise all four commands with a linked Forgejo account. Verify that read-only access permits status but cannot change work, and that an unlinked account or a room without target access receives no private details. Pause a queued item and an item with an active stage, then replay a recovery event.

**Acceptance scenarios**

1. **Given** a linked Chatto user with write access to an enrolled repository, **when** the user starts work or requests a review, **then** Foundry records the request in Forgejo and returns a link to the corresponding work or review.
2. **Given** a linked Chatto user with read access and a thread audience authorized to see the target, **when** the user checks status, **then** Foundry reports the current stage, any blocker, and a Forgejo link. Checking status starts zero runs.
3. **Given** an authorized pause request, **when** Foundry records the pause, **then** it reports whether a stage is still active and blocks new stages, automatic retries, and merge requests for that item until an authorized actor clears the pause.
4. **Given** an unlinked user, insufficient Forgejo permissions, or an audience that cannot access the target, **when** a command is attempted, **then** Foundry leaves the work state intact and discloses no private repository details to the room.

### User Story 5 — Set how far automation can go (P2)

As a repository owner, I can choose which stages Foundry may run and which paths qualify for unattended merge. I can still see what stopped a request from progressing.

**Why this priority.** Repositories need different levels of autonomy while sharing the same workflow and keeping their existing Forgejo gates.

**Independent test.** Run the same eligible change under each autonomy policy. Repeat with a PR that touches an excluded path, has a failed check, or requires a human approval. Where automated recovery is enabled, interrupt a stage and verify that the next run continues from the recorded state or escalates.

**Acceptance scenarios**

1. **Given** a policy that allows implementation with human merge, **when** implementation and review succeed, **then** Foundry leaves the PR ready for a human merge.
2. **Given** a lights-out policy and a PR confined to permitted paths, **when** independent review covers the current head and Forgejo's required gates pass, **then** Foundry can queue the PR through Forgejo's normal merge mechanism.
3. **Given** a PR touching a path outside the lights-out policy or a required gate that is still pending, **when** the factory evaluates merge eligibility, **then** the PR stays open and the run records the blocking condition.
4. **Given** a stalled stage in a repository that permits automated recovery, **when** Foundry evaluates the saved work state, **then** it resumes or retries within policy and tells the maintainer when a decision is required.

### User Story 6 — Run lights out from an approved backlog (P1)

As a maintainer of the enrolled test repository, I can approve an eligible backlog item in advance. Foundry can claim it through the standard workflow, deliver a PR, obtain independent review, and complete the normal Forgejo merge without another human request.

**Why this priority.** The first release needs to demonstrate the entire lights-out path, including how work starts without a new mention or assignment.

**Independent test.** Approve one eligible item in a test repository with lights-out intake and merge enabled. Observe pickup, implementation, current-head review, required checks, and the final merge. Use a second, ineligible item to verify that Foundry leaves it unclaimed.

**Acceptance scenarios**

1. **Given** an explicitly enrolled test repository and an open backlog item approved for unattended work, **when** a policy-authorized pickup occurs, **then** Foundry claims the item once and starts the standard workflow with the approval recorded in Forgejo.
2. **Given** a paused, unapproved, already claimed, or out-of-scope item, **when** Foundry evaluates the backlog, **then** it starts no new work for that item.
3. **Given** a PR produced from the approved item, **when** its current head has independent approval and passes the repository's required gates, **then** Forgejo records a merge through its normal merge mechanism. The linked issue, PR, and run identify the path from prior approval to merge.

### Edge Cases

- An account exists under one of the desired logins but is not the declared managed identity. Reconciliation reports the conflict and leaves the account intact.
- A bot reply mentions Foundry, a comment quotes an earlier mention, or a delivery is retried. These events do not start new work.
- The PR head changes, the PR closes, or the maintainer withdraws authorization or pauses work while it is pending. Each later stage rechecks eligibility before acting. A pause received after a merge completes leaves the completed merge intact.
- Two workers see the same approved backlog item or a maintainer also assigns it manually. The recorded claim prevents a second active run.
- A repository policy is missing or invalid, or the PR mixes allowed and excluded paths. Unattended merge is unavailable.
- CI recovery reaches its retry limit or the same failure repeats. Recovery stops and leaves a diagnostic linked to the PR.

## Requirements

### Functional Requirements

- **FR-001** — The reconciler MUST provision separate `foundry` and `foundry-review` Forgejo identities and converge the declared grants for enrolled repositories. Reconciliation MUST be idempotent and audit mode MUST be read-only.
- **FR-002** — The reconciler MUST ensure an enrolled repository has one managed entry point into the standard `agent.yml` workflow. Changes to protected files MUST follow the repository's existing review and merge requirements.
- **FR-003** — The standard workflow MUST accept native assignment and qualifying `@foundry` mentions from authenticated users with effective Forgejo repository write access. The target MUST be open and enrolled. Existing Forgejo repository permissions govern authorization. A repository MAY impose stricter intake limits.
- **FR-004** — Each accepted request MUST record the originating repository, issue or PR, caller, event identity, and workflow run. Duplicate deliveries MUST resolve to the same request.
- **FR-005** — The reviewer MUST use credentials distinct from the implementer's. The reviewer MUST be able to submit native reviews within scope. The reviewer MUST lack branch-push and protection-management access. A verdict MUST identify the exact reviewed PR head.
- **FR-006** — Each enrolled repository MUST declare which workflow stages Foundry may run without human intervention. Permissions for implementation, review, recovery, and merge MUST be evaluated separately. The policy MUST support progressively greater autonomy through lights-out operation and preserve human approval wherever Forgejo requires it.
- **FR-007** — Unattended merges MUST require explicit repository and path eligibility, independent approval for the current PR head, passing required checks, and satisfaction of all Forgejo branch protections, CODEOWNERS requirements, and human holds. An open branch profile alone grants no unattended merge authority.
- **FR-008** — Policy-enabled CI recovery MUST be bounded by a retry limit and a stop condition. It MUST stop on a recurring failure or infrastructure blocker and record a diagnostic for the maintainer.
- **FR-009** — Provisioning authority MUST be isolated from agent execution. A workflow MUST receive only the credentials for its current role. Receipts and status messages MUST omit credentials.
- **FR-010** — The first release MUST support native Forgejo assignment, Forgejo mentions, and Chatto commands to start work, request review, check status, and pause work. Chatto MUST resolve the caller to a Forgejo identity and enforce the same repository policy. Status MUST require read access and MUST leave the work state intact. Chatto MUST record accepted state-changing requests and their workflow runs in Forgejo.
- **FR-011** — Automated continuation MUST retain the current stage, attempt count, relevant PR head, and blocking condition across runner restarts. It MUST apply repository limits and escalate work that requires a human decision.
- **FR-012** — When a repository explicitly enables lights-out backlog intake, Foundry MUST be able to claim eligible work previously approved by an authorized maintainer without a new request. It MUST record that approval and claim in Forgejo, enforce the repository's eligibility and concurrency limits, and start work through the standard workflow. Ordinary issue creation carries no backlog approval.
- **FR-013** — Pausing work MUST persist against the work item and prevent new stages, automatic retries, and new merge requests until the pause is explicitly cleared by an authorized actor. The requester MUST receive the status of any active stage or already queued merge. If a queued merge can still be withdrawn through Forgejo, Foundry MUST withdraw it and report the outcome.

### Autonomy policies

These policies describe increasing degrees of autonomy. Repository owners can set tighter bounds within each policy.

| Policy | Permitted work | Human checkpoint |
| --- | --- | --- |
| Review only | Review an explicitly requested PR. | Implementation and merge stay with the maintainer. |
| Human merge | Implement requested work, open a PR, and obtain independent review. | A human merges the PR. |
| Automated recovery | Continue eligible work after interruption, address review feedback, and retry recoverable CI failures within policy. | A human merges the PR and handles escalations. |
| Lights out | Pick up eligible items from an approved backlog and carry them through implementation, review, recovery, and Forgejo's merge process. | Approve backlog eligibility in advance. Escalate policy limits, protected paths, required human approvals, and unresolved failures. |

Unenrolled repositories start no Foundry work. The first release MUST demonstrate lights-out operation on one explicitly enrolled test repository.

### Key Entities

- **Foundry identity** — Forgejo account, declared role, and scoped grants for enrolled repositories.
- **Repository policy** — Allowed workflow stages, path conditions, supervisory limits, and any human approval requirements.
- **Work request** — Source conversation and event, requesting actor, target repository or PR, decision, and workflow run.
- **Review record** — Reviewer identity, PR head commit, native verdict, and source run.
- **Continuation record** — Current stage, attempt history, relevant PR head, pause state, and escalation state for recovering an interrupted request.
- **Backlog approval and claim** — An approved item, authorizing maintainer, applicable intake policy, and the one active claim that can start work.

## Success Criteria

### Measurable Outcomes

- **SC-001** — From a clean Forgejo instance, reconciling a test enrollment results in exactly two managed identities and one repository entry point. A second run records zero writes for those resources.
- **SC-002** — The intake acceptance matrix covers Forgejo mentions, native assignment, and Chatto. It produces one standard run for each authorized work request, zero additional runs on replay, and zero implementation runs for unauthorized or unenrolled requests.
- **SC-003** — Every review in the acceptance matrix records a distinct reviewer and the exact head commit. A superseding commit makes the prior verdict ineligible for unattended merge.
- **SC-004** — The policy matrix queues an unattended merge only for an explicitly eligible, approved PR with green required checks. Missing policy, mixed-path changes, code-owner holds, and failing checks each demonstrate a blocked merge.
- **SC-005** — The recovery test demonstrates a successful retry for an eligible failure and a recorded stop at the configured retry limit or circuit breaker.
- **SC-006** — Acceptance tests exercise all four Chatto commands. A paused item starts zero further stages, retries, or new merge requests while the pause is active. Status reads create zero workflow runs.
- **SC-007** — One explicitly enrolled test repository demonstrates an approved backlog item proceeding from a single automatic claim to a completed Forgejo merge. The evidence links prior approval, the standard workflow run, native review of the merged head, required check results, and the merge event. The ineligible control item produces zero claims and runs.

## Assumptions

- This is the portable Foundry contract. Downstream fleet configuration declares the enrolled repositories, policies, and any pilot path allowlists.
- `agent.yml` names the standard repository entry point. Existing callers may use the `.yaml` extension.
- Forgejo is the durable record for work requests and native PR reviews. Chatto is the first chat entry point. Slack remains a reference integration for a later release.
- GitHub Copilot supplies the intake precedent for repository write access, native assignment, and scoped PR follow-up. Foundry uses Forgejo accounts, events, and Actions to deliver that behavior.
- Gas Town supplies the operating precedent for durable work state, recovery, escalation, and gated merging. Foundry retains Forgejo as the work and review record.
- Foundry issue #23 provides the existing grants, independent review, and bounded CI recovery requirements. This proposal uses the `foundry` and `foundry-review` account names.

## References

- [ChatOps slash commands and mentions](usecases/USC-0002-chatops-slash-mentions.md)
- [Slack and Chatto bridge](usecases/USC-0014-chatops-slack-chatto-bots.md)
- [Assignment-driven intake and lights-out merge](usecases/USC-0019-assignment-driven-agent-intake.md)
- [Foundry reconciler](runbooks/k8s/reconciler/README.md)
- [GitHub Copilot cloud agent intake and access rules](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/troubleshoot-cloud-agent)
- [Gas Town operating model](https://github.com/gastownhall/gastown)
- [GitHub Spec Kit feature specification template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md)
