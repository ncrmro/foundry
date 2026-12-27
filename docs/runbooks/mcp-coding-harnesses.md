# Connect coding harnesses to Forgejo MCP

Start the [optional Compose MCP service](../docker-compose.services.md) or use an existing deployment. Replace `https://git.example.com/mcp` with your trusted endpoint. `gitea-mcp` forwards the caller's `Authorization: Bearer <token>` to Forgejo. There is no shared server token. Give each caller only the permissions it needs on `<owner>/<repo>`.

Provision the following client helpers on the harness's `PATH`, including for GUI launches. These examples assume your environment supplies them.

- On a workstation, configure a `tea` login with this device's personal access token (PAT). Configure `forgejo-mcp-authorization` for the same Forgejo host. It reads that login and emits the complete bearer value. Never print its output.
- `forgejo-mcp-headers` wraps that value as JSON for Claude Code and Codex. Its shell implementation is `forgejo-mcp-authorization | jq -Rc '{Authorization: .}'`.
- `forgejo-mcp-bridge` translates stdio to HTTP. Set `FORGEJO_MCP_URL=https://git.example.com/mcp` in the launching environment. For CI and resident agents, inject `FORGEJO_TOKEN` from the secret manager. If the runner supplies `AGENT_TOKEN` instead, run `export FORGEJO_TOKEN="${AGENT_TOKEN:?}"` before launching the bridge with shell tracing disabled. Keep credentials out of client files.

Merge each snippet into existing settings, preserving other servers. Restart the harness after changes.

## Tier 1 — Dynamic HTTP headers

**Claude Code** — `~/.claude.json`

```json
{"mcpServers":{"forgejo":{"type":"http","url":"https://git.example.com/mcp","headersHelper":"forgejo-mcp-headers"}}}
```

**Codex** — `~/.codex/config.toml`

```toml
[mcp_servers.forgejo]
url = "https://git.example.com/mcp"
http_headers_helper = "forgejo-mcp-headers"
```

**Pi** — `~/.pi/agent/mcp.json` with an MCP adapter supporting command expansion

```json
{"mcpServers":{"forgejo":{"url":"https://git.example.com/mcp","headers":{"Authorization":"!forgejo-mcp-authorization"}}}}
```

## Tier 2 — Stdio bridge

Use this same entry for each of the following clients.

| Client | File |
| --- | --- |
| Antigravity CLI | `~/.gemini/config/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Cursor | `~/.cursor/mcp.json` |

```json
{"mcpServers":{"forgejo":{"command":"forgejo-mcp-bridge","args":[]}}}
```

**OpenCode** — `~/.config/opencode/opencode.json`

```json
{"mcp":{"forgejo":{"type":"local","command":["forgejo-mcp-bridge"],"enabled":true}}}
```

**GitHub Copilot CLI** — `~/.copilot/mcp-config.json`

```json
{"mcpServers":{"forgejo":{"type":"local","command":"forgejo-mcp-bridge","args":[],"tools":["*"]}}}
```

**VS Code** — `~/.config/Code/User/mcp.json`

```json
{"servers":{"forgejo":{"type":"stdio","command":"forgejo-mcp-bridge","args":[]}}}
```

**T3 Code** — Use `t3_mcp_server_update` with key `forgejo-bridge`, transport `stdio`, command `forgejo-mcp-bridge` and no arguments. **Do not register stdio under `forgejo` when `~/.codex/config.toml` already defines HTTP `[mcp_servers.forgejo]`.** The merged configuration makes Codex fail with `url is not supported for stdio`. Alternatively, let each harness read its own config or replace the Codex HTTP entry entirely with stdio before reusing the key.

## Manage dotfiles

Use a portable GNU Stow package at `packages/mcp/` for credential-free, MCP-only Antigravity, Copilot, Cursor, Pi and OpenCode files. Mirror their home-relative paths and use bare helper names on `PATH`. Keep secrets and machine-specific store paths out of Git.

Use Home Manager activation or a setup script to merge only the server entry into `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/settings.json` and `~/.config/Code/User/mcp.json`. Leave these mutable files writable so runtime updates preserve unrelated settings and secrets without dirtying Git or replacing Stow links. Apply the same rule to any mixed-purpose file.

## Verify live discovery

Run this in Bash with the bridge environment configured above. It initializes one session, acknowledges initialization and lists tools without invoking any. Only tool names reach stdout. Avoid tracing and HTTP debug logs.

```bash
set -o pipefail
forgejo-mcp-bridge <<'RPC' | jq -er 'select(.id == 2) | .result.tools[].name'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
RPC
```

Expect a nonempty list matching the deployment's tool allowlist. Discovery alone does not verify repository permissions.
