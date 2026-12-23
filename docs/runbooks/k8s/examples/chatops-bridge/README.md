# ChatOps Bridge Example (Slack / Chatto → Foundry `agents.yml`)

Reference Kubernetes manifest for [`USC-0014`](../../../usecases/USC-0014-chatops-slack-chatto-bots.md).

This example deploys a minimal, stateless bridge that:
1. Receives `@foundry-bot` / `/foundry` events from **Slack** or **Chatto**.
2. Authenticates to Forgejo as a dedicated, least-privilege bot account (`foundry-chatops-bot`).
3. Creates or comments on a Forgejo issue so `agents.yml` executes inside Forgejo Actions.
4. Replies to the originating chat thread with the Forgejo issue/PR URL.

> **Reference example only:** Adapt the secret store (`ExternalSecret` / SOPS / SealedSecrets), ingress/tailnet route, and channel allowlist to your cluster.

## Render Locally

```bash
kubectl kustomize docs/runbooks/k8s/examples/chatops-bridge
```

## Required Secret (`foundry-chatops-secrets`)

Create a Kubernetes `Secret` named `foundry-chatops-secrets` in your target namespace (never commit real tokens):

```bash
kubectl -n foundry create secret generic foundry-chatops-secrets \
  --from-literal=FORGEJO_TOKEN="<scoped-token-for-foundry-chatops-bot>" \
  --from-literal=CHAT_SIGNING_SECRET="<slack-or-chatto-signing-secret>" \
  --from-literal=CHAT_BOT_TOKEN="<slack-or-chatto-bot-token>"
```
