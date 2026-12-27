---
date: 2026-12-27T18:52:00Z
---

# Define `USC-0028`: Agent RBAC Escalation Request Convention (PR/Issue `@`-Mentions & Short-Lived OIDC)

- Added [`docs/usecases/USC-0028-agent-rbac-escalation-request-convention.md`](../usecases/USC-0028-agent-rbac-escalation-request-convention.md) defining when automated read-only agents need RBAC escalation and the exact Forgejo PR/issue `@`-mention comment template and interactive OIDC / scoped dev RBAC conventions.
- Added Draft 2020-12 schema [`schemas/forgejo/escalation-request.schema.json`](../../schemas/forgejo/escalation-request.schema.json), example fixture `examples/usecases/agent-rbac-escalation/escalation-request.json`, and recursive validation in `scripts/validate-usecases.mjs`.
