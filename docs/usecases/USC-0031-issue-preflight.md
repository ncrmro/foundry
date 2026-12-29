# USC-0031: Prepare a branch and task context before assignment

An enrolled caller forwards issue opened, assigned and unassigned events to [issue preflight](../../.forgejo/workflows/issue-preflight.yaml).
The operator first creates a protected `foundry-state` branch in that repository and grants the trusted workflow token
permission to create task branches and write state. Exclude state pushes from ordinary delivery workflows.
Keep implementation and review credentials out of preflight. Test branch protection and token scope before enrollment.

An atomic Git push creates the issue branch and `issues/<number>/receipt.json` together.
A disconnected runner can read both on replay. A rejected update leaves neither change.
Require atomic push support and a signing policy compatible with the state writer.
Never adopt an unknown branch automatically. Replays read the original receipt.
Developers can fetch `packet-<run>.json` from the same directory and use the action's exported `render`
function to reproduce TASK.md outside the checkout. Repository access governs all state.

The default branch can declare `.foundry/policy.json` with `hooks` (validation names), `links`
(approved references keyed by issue number) and `dispatch` (default false). Hooks are data.
Preflight writes `pending.json` and returns `pending=true` until a worker acknowledges it.
A lost output is recoverable by replaying the assignment. In the worker job run
`node .foundry/actions/issue-preflight/index.mjs consume` with the same original event and token.
This refreshes eligibility and creates `claim.json` once. If the response is lost, retry consume under the same run ID up to twice. Each retry creates
a durable recovery record. Other runs cannot acquire the claim. After `claimed=true`, run
the same command with `start` immediately before inference and require `started=true`.
Creation of `started.json` is the irreversible dispatch boundary. A lost response there
requires operator triage because provider execution cannot be inferred from a missing response. Never clear a claim to redeliver.
Disable dispatch to pause new claims.
Test with `pnpm act:issue-preflight`. The offline fixture does not grant access or run a model.

## Background research handoff

Link product, marketing, hardware, agent and evaluation work to one canonical RQ.
The [research loader](../../actions/issue-preflight/research.mjs) reads only the pinned
question's external.json. A maintainer must approve its SHA-256 digest, provider model,
paid-use policy and public artifact disclosure. Private, unclassified and unapproved inputs stop
before planning. The static plan supplies two to six reviewed evidence areas to map-reduce.
Review source URLs, missing cells, provider revisions and artifact digests before accepting a findings PR.
