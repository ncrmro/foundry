---
id: USC-0028
title: Agent RBAC Escalation Request Convention (PR/Issue @-Mentions & Short-Lived OIDC)
doc_class: usecase
implements:
  - ncrmro/foundry:schemas/forgejo/escalation-request.schema.json
  - ncrmro/foundry:examples/usecases/agent-rbac-escalation/escalation-request.json
  - ncrmro/ks-config:docs/usecases/FLEET-USC-0002-ocean-sudo-termius-scoped-dev-rbac.md
symptoms:
  - "agent hits Kubernetes RBAC Forbidden and needs to ask operator for escalation"
  - "how should a Foundry resident agent request elevated permissions in a PR or issue comment"
  - "agent needs temporary ocean-admin Kanidm browser approval or scoped dev RoleBinding"
  - "when to @-mention a human owner in a Forgejo PR comment for RBAC escalation"
  - "never use request_secret for host sudo password or permanently bind cluster-admin"
---

# USC-0028: Agent RBAC Escalation Request Convention (PR/Issue `@`-Mentions & Short-Lived OIDC)

**TL;DR:** Automated agents run **read-only by default** (`kubectl` → reader context). Whenever an agent needs cluster writes, manifest reconciliation, or temporary dev RBAC, it **never** self-escalates, **never** asks for a host `sudo` password, and **never** stalls silently. Instead, it emits a structured **RBAC Escalation Request** — either directly in an interactive session or by **`@`-mentioning the repository/platform owner in a Forgejo PR or issue comment** — and releases the runner cleanly until approved.

## 1. When Escalation Is Required (Decision Table)

| Situation | Default Access | Escalation Mode | How the Agent Asks |
| --- | --- | --- | --- |
| Inspect pods, logs, nodes, Kueue queues | Default `kubectl` (read-only reader) | **None** | Run directly; zero approval needed. |
| Interactive host agent needs admin apply (`ocean-admin-apply`, Kueue queues) | Read-only reader | **`oidc_browser_approval`** (`<= 1h` short-lived OIDC admin context, zero `sudo`) | Print clickable MagicDNS callback URL (`http://<host>:8000/`) or `--grant-type=authcode-keyboard` instructions. |
| Multi-step dev iteration in isolated dev namespace | Read-only reader | **`scoped_dev_rbac`** (namespace-scoped `Role` + `RoleBinding`, zero `secrets`/`impersonate`/`*/*`) | Provide exact minimal manifest + single apply command + exact `delete` teardown command. |
| Async Foundry resident agent blocked on cluster/platform RBAC or protected path | Read-only / CI-scoped | **`pr_comment_mention`** (`@<owner>` in PR/issue comment) | Post the canonical Escalation Request comment below, apply `needs-operator-approval` label if configured, and **exit/release the runner**. |

## 2. Canonical Forgejo PR / Issue Comment Convention (`@`-Mention)

When an asynchronous Foundry agent (or interactive agent documenting an approval trail) needs operator escalation on a PR or issue, it **MUST** post a single structured Markdown comment `@`-mentioning the owning operator (resolved from `CODEOWNERS` or repository policy, e.g., `@<operator>`):

```markdown
<!-- foundry:escalation-request:v1 -->
@<operator> — **RBAC Escalation Request** (`<mode>`: `oidc_browser_approval` | `scoped_dev_rbac` | `operator_script`)

- **Why:** <1–2 sentences naming the exact blocked command / `Forbidden` error and PR head SHA>
- **Scope:** `<namespace or component>` (TTL: `<= 1h` | `until PR #<N> merges`)
- **Action for operator:**
  ```bash
  # Exact single command, worktree apply command, or clickable MagicDNS OIDC approval URL
  ```
- **Hard exclusions verified:** zero `secrets`, zero `impersonate`, zero permanent `cluster-admin` ServiceAccount bindings, zero `k3s.yaml` copies, zero host `sudo` password collection.
- **Teardown / expiry:**
  ```bash
  # Exact delete command or automatic <= 1h OIDC token expiry
  ```
- **To resume:** Apply/approve above and reply `/resume` (or re-trigger the workflow / re-assign `@foundry-bot`).
```

### Required Contract Rules

1. **Explicit `@`-mention:** Always tag the responsible human owner (never `@all` unless policy requires a team, and never tag another bot to approve privileged RBAC).
2. **Runner release (no polling):** Asynchronous agents **must** record the blocked head SHA + escalation comment URL and exit cleanly so CI runners never idle-wait on human clicks.
3. **One comment per escalation:** Update or thread cleanly rather than spamming repeated `@`-mentions; wait for human action or explicit `/resume`.
4. **Teardown verification:** For `scoped_dev_rbac` grants, the agent **must** verify or remind the operator to run the teardown `delete role,rolebinding` command once the task completes.

## 3. Storage, Schema & Security Boundaries

- **Machine-validated contract:** [`schemas/forgejo/escalation-request.schema.json`](../../schemas/forgejo/escalation-request.schema.json) enforces Draft 2020-12 strict typing (`additionalProperties: false`, explicit `target_handle` matching `^@[a-zA-Z0-9._-]+$`, `ttl_minutes <= 60` for OIDC, explicit `hard_exclusions_acknowledged: true`, and required `teardown_command`).
- **Host-agnostic:** No private hostnames, personal tokens, or org-specific secrets appear in the schema or convention. Downstream fleets bind concrete context names (e.g., Ocean `ocean` reader vs. `ocean-admin` Kanidm OIDC in `FLEET-USC-0002`).
- **Hard refusals:** Agents must reject any request to call `request_secret` for a host `sudo` password, permanently bind `cluster-admin` to a default read-only ServiceAccount, copy static `system:masters` admin kubeconfigs (`k3s.yaml`), or grant wildcard `*/*` / `secrets` / `impersonate` in dev RBAC.

## 4. Reference Implementation & Verification

- **JSON Schema:** [`schemas/forgejo/escalation-request.schema.json`](../../schemas/forgejo/escalation-request.schema.json)
- **Fixture:** [`examples/usecases/agent-rbac-escalation/escalation-request.json`](../../examples/usecases/agent-rbac-escalation/escalation-request.json)
- **Validation Gate:** `node scripts/validate-usecases.mjs` (`<100ms` recursive Draft 2020-12 schema check)
