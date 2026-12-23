# USC-0002: ChatOps Pattern: `/slash` Commands & `@mentions` (Reference Design)

> **Note:** Comment-driven ChatOps is documented here as a reference pattern for downstream repositories rather than exercised in the core Foundry smoke suite.

Slash commands in issue/PR comments ("ChatOps") are a standard pattern across all major forges:

### How Each Forge Supports Comment-Driven ChatOps
- **GitLab (built-in + bots):** Native **Quick Actions** built directly into issue/MR comments (`/label ~bug`, `/assign @alice`, `/draft`, `/approve`, `/merge`, `/close`), plus webhook/CI bots for custom commands.
- **GitHub (Actions pattern):** Supported via `on: issue_comment: types: [created]` (with dispatchers like `peter-evans/slash-command-dispatch` and GitHub Apps).
- **Forgejo & Gitea (GitHub-compatible Actions + webhooks):** Implement the same `issue_comment` Actions trigger and webhook events so identical ChatOps workflows run unmodified on self-hosted runners (both projects use comment-driven bots in their own repos for backports, LGTM, and release triage).

### Real-World Reference Examples

| Ecosystem / Tool | Example Comments | Behavior |
| --- | --- | --- |
| **Kubernetes Prow** (GitHub) | `/lgtm`, `/approve`, `/retest`, `/hold`, `/cherry-pick release-1.31` | Reviews, gates merges, reruns flaky CI, opens backport PRs |
| **Atlantis** (GitHub, GitLab, Gitea, Forgejo) | `atlantis plan`, `atlantis apply` | Runs Terraform plan/apply on a PR and posts output in-thread |
| **Dependabot** (GitHub) | `@dependabot rebase`, `@dependabot merge` | Rebases or merges dependency PRs on demand |
| **GitLab Quick Actions** (GitLab native) | `/assign @user`, `/label ~security`, `/merge`, `/ready` | Mutates issue/MR metadata and merge state inline |
| **AI Review / Coding Bots** (GitHub, Forgejo) | `@bot fix the failing test`, `/review` | Triggers a scoped run for that specific issue or PR |

### Required Security Guards for `issue_comment` Workflows
In GitHub, Gitea, and Forgejo Actions, `issue_comment` workflows always run from the **default branch** and have access to **repository secrets**. Before enabling them in production:

1. **Authorize the commenter:** Verify collaborator/maintainer permission (or `CODEOWNERS` / `author_association`) before executing anything — never rely solely on `comment.user.login != 'foundry-bot'`.
2. **Distinguish Issues vs. PRs & sanitize input:** `issue_comment` fires on both issues and PRs, so PR-only commands must check `github.event.issue.pull_request != null`. Never `eval` or unsafely interpolate raw `comment.body` into shell commands.

### Mapping `/slash` & `@mentions` onto Declarative Forgejo Identities
Foundry's declarative identity model ([identities.json](../../docs/runbooks/k8s/base/files/identities.json)) provisions separate, least-privilege Forgejo accounts for humans and automated workers:

- **`/slash` commands** (`/foundry ...`, `/reaper`) → **deterministic routing** to a specific Action or workflow (e.g., triggering `code-reaper.yaml`, re-running an eval, or queuing a known job).
- **`@mentions`** (`@foundry-bot`, `@<agent-account>`) → **directed handoff to a specific account** in the context of an existing Issue or PR thread (e.g., asking an account to revise a Draft PR or investigate a failure).

### Push vs. Pull for Isolated Workloads
For workloads running in hardened Kubernetes namespaces (PSA `restricted` + default-deny cross-namespace `NetworkPolicy`), avoid punching inbound webhooks into worker namespaces:

- **Pull model (default-deny friendly):** Workers only need outbound access to Forgejo. Each worker polls Forgejo's notifications/mentions API (or watches assigned/labeled issues) with its own scoped token, executes inside its isolated namespace, and posts results back as a comment or Draft PR.
- **Actions as the dispatcher:** An `issue_comment` Action validates caller permissions, mints an `ATIF-v1.8` session ID, posts an in-thread acknowledgement, and applies a routing label or dispatches a job for the target worker to pick up.
- **Worker-to-Action dispatch:** Automated accounts can trigger shared maintenance jobs (such as `code-reaper.yaml`) via `workflow_dispatch` without needing cluster-level permissions.

### Thin Chat Front-Ends (Slack / Matrix)
When connecting external chat tools, keep chat as a **thin front-end and notification mirror**, not a parallel control plane:
- **Chat → Forgejo:** A chat slash command or `@bot` message creates or comments on a Forgejo Issue, triggering the same `issue_comment` / `@mention` / `ATIF-v1.8` audit flow.
- **Forgejo → Chat:** Forgejo webhooks mirror high-signal transitions (e.g., "`foundry-reviewer` approved PR #12 — ready for human merge") back to chat.

This preserves **one source of truth**: every action has a Forgejo actor, an `ATIF-v1.8` trajectory, an independent review, and a git-auditable trail regardless of where it was triggered.
