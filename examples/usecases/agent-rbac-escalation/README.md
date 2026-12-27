# Example: Agent RBAC Escalation Request (`USC-0028`)

Demonstrates a valid `escalation-request.json` fixture conforming to [`schemas/forgejo/escalation-request.schema.json`](../../../schemas/forgejo/escalation-request.schema.json) for an asynchronous Foundry agent requesting temporary operator approval via a Forgejo PR comment `@`-mention.

Validate with:

```bash
node scripts/validate-usecases.mjs
```
