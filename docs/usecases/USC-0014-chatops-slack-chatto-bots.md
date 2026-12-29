# USC-0014: ChatOps Slack & Chatto Bots Hooked to `agents.yml`

Connect Slack or Chatto channels to Foundry's `agents.yml` workflow so humans can tag bots in chat (`@foundry-bot` or `/foundry`) while Forgejo issues, pull requests, and Actions remain the durable async context layer.

## Trigger & Flow

Chat is a **thin front-end**, not a second state store:

1. **Tag a bot in Slack or Chatto:** A team member posts `@foundry-bot review repo/pr#42` or `/foundry triage <summary>` in a channel.
2. **Bridge forwards as a dedicated Foundry account:** The stateless ChatOps bridge authenticates to Forgejo using a dedicated, least-privilege bot account (e.g. `foundry-chatops-bot`) provisioned via `config/identities.json` (or `provision-user.mjs`). It creates or comments on a Forgejo issue/PR, preserving the chat thread ID in the comment body or footer.
3. **`agents.yml` runs on Forgejo Actions:** The Forgejo `issue_comment` (or `workflow_dispatch`) trigger launches `agents.yml`. The workflow verifies caller authorization, runs the scoped agent or workflow job, and posts the result or Draft PR link back to the issue.
4. **Status mirrors back to chat:** A Forgejo webhook (or the workflow's final step) posts a short summary link back to the originating Slack/Chatto thread (`PR #43 opened — ready for review`).

```text
Slack / Chatto (@foundry-bot)
  -> ChatOps Bridge (dedicated Foundry bot token)
  -> Forgejo Issue / Comment
  -> agents.yml (Forgejo Actions)
  -> Durable Git PR + ATIF/artifact trail -> Summary link back to chat
```

## Integrating with Hosted Forges (GitHub)

Because Foundry's durable context lives in standard Git objects, issues, PRs, and OCI/S3 artifacts, the same `agents.yml` flow can mirror or open upstream PRs on hosted forges like GitHub using standard Git remotes and scoped tokens—while keeping private agent runs, chat history, and intermediate traces inside your own Forgejo instance.

## Storage & Security Boundaries

- **Dedicated Foundry identity:** Never run a chat bridge under an admin token. Provision a scoped bot account (`foundry-chatops-bot`) limited to the target repositories (`issue:write`, `actions:read`).
- **Two-layer authorization:** Map allowed Slack/Chatto user IDs to Forgejo collaborators in the bridge, and re-verify repository permissions inside `agents.yml` (see [`USC-0002`](USC-0002-chatops-slash-mentions.md)).
- **No raw shell interpolation:** Pass chat text as structured JSON or environment inputs; never `eval` message bodies.
- **No secrets in chat or `pages/`:** Keep bot signing secrets and Foundry API tokens in Kubernetes `Secret`s (or `.local/dev-auth.env` locally) and never echo them into issue comments or public `pages/` artifacts.

## Minimal Need-to-Know (N2K) Slack Onboarding Examples

All examples below omit workspace IDs, tenant names, resident names, tokens, and private URLs.

### 1. Least-Privilege Slack App Manifest

Import this manifest in Slack's app settings (omit `request_url` on initial install if provisioning a signing secret first, then re-import with `request_url` to verify `/slack/events`; or set `socket_mode_enabled: true` with an app-level `connections:write` token for zero-ingress local pilots). Never request user tokens, admin scopes, or `chat:write.public`.

```yaml
display_information:
  name: foundry-bot
features:
  bot_user:
    display_name: foundry-bot
    always_online: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:read
      - channels:history
      - chat:write
      - reactions:write
      - files:read          # optional: audio/file attachments
      # - groups:history    # add only if private channels are approved
settings:
  event_subscriptions:
    request_url: https://chat-inbox.example.com/slack/events
    bot_events:
      - app_mention
  socket_mode_enabled: false
  org_deploy_enabled: false
  token_rotation_enabled: false
```

### 2. Zero-Token Service-Managed Runtime Contract

To keep Slack bot tokens (`xoxb-...`) completely out of agent pods, a downstream inbox/proxy service holds the workspace token and exposes a binding-scoped config, inbox, and Slack Web API proxy. The agent runtime receives only three environment variables:

```dotenv
SLACK_CONFIG_URL=https://chat-inbox.example.com/config
SLACK_CONFIG_TOKEN=<binding-scoped-token>
SLACK_BINDING_ID=<opaque-binding-id>
```

The configuration endpoint returns:

```json
{
  "bindingId": "bind_example",
  "workspaceId": "T00000000",
  "revision": "rev_1",
  "channelIds": ["C00000001"],
  "inboxUrl": "https://chat-inbox.example.com/inbox",
  "proxyUrl": "https://chat-inbox.example.com/slack-api/"
}
```

- **Retention invariant:** Acknowledging an event (`POST ${inboxUrl}/ack`) clears the stored message body immediately and retains only routing/dedup IDs; HTTP `409` on config cleanly halts a disconnected org.
- **Adapter routing rule:** Read-only mentions receive a direct thread reply + handled emoji reaction (zero Forgejo issue spam). Actionable mentions create or deduplicate a canonical Forgejo issue/PR, explicitly assign `@foundry-bot` (implement) or request `@foundry-reviewer` (review), and reply in Slack with the Forgejo URL.
- **Optional voice:** Downstream adapters with `files:read` may transcribe audio clips via an OpenAI-compatible `/v1/audio/transcriptions` endpoint before triage; Foundry itself never depends on speech runtimes.

## Reference Kubernetes Manifest

A portable reference Kustomize example for deploying the Slack/Chatto bridge on Kubernetes lives at [`docs/runbooks/k8s/examples/chatops-bridge/`](../runbooks/k8s/examples/chatops-bridge/):

```bash
kubectl kustomize docs/runbooks/k8s/examples/chatops-bridge
```

## Operational Value

- **Zero lost context:** Ephemeral Slack/Chatto threads immediately anchor to a permanent Forgejo issue number (`#42`) and Git history.
- **One audit trail:** Whether triggered from chat, the Forgejo UI, or CLI, every agent run shares the same `agents.yml` permissions, logs, and artifact paths.
- **Progressive disclosure:** Teams that only want Docker Compose can run the bridge script locally; teams on Kubernetes can copy and adapt the reference manifest.

Test the four proposed commands against the [factory acceptance criteria](../spec.md#measurable-outcomes). A status read must start zero runs. Pause must stop retries, new stages and merge requests until an authorized resume.
