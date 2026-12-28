# Docker Compose Services

[`compose/compose.yaml`](../compose/compose.yaml) defines the supported single-host Foundry stack.

## Services

| Service | Default Endpoint | Role |
| --- | --- | --- |
| `rustfs` | `http://127.0.0.1:9000` (S3 API, no web console) | S3-compatible object store; single `foundry` bucket for Forgejo assets, published pages, traces, and build cache |
| `forgejo-signing-init` | One-shot init | Generates the instance Ed25519 SSH signing key at `/data/gitea/signing/signing_key` (if missing) before `forgejo` starts |
| `forgejo` | `http://127.0.0.1:3000` (HTTP) · `127.0.0.1:2222` (SSH) | Git hosting, issues, pull requests, packages, Actions, OIDC, and server-side SSH commit signing (`/api/v1/signing-key.ssh`); uses SQLite and stores assets in RustFS |
| `forgejo-runner` | Internal (no exposed port) | Executes Forgejo Actions jobs; registered automatically by `./compose/bootstrap.mjs` |
| `registry-mirror` | `127.0.0.1:5000` | Optional OCI pull-through cache backed by RustFS (`foundry-mirror` bucket); enabled with `--profile mirror` |
| `gitea-mcp` | `http://127.0.0.1:8080/mcp` (`/healthz` probe) | Optional Forgejo MCP server (`ncrmro/gitea-mcp` fork with `--tools tool:method` allowlist and UTF-8 default text decode) targeting `http://forgejo:3000`; enabled with `--profile mcp` |

All container image versions and multi-arch `@sha256:` digests are pinned in [`config/images.json`](../config/images.json). Seeded users and sample repositories are declared in [`config/identities.json`](../config/identities.json) and [`config/repos.json`](../config/repos.json).

## Volumes

| Volume | Mounted At | Purpose |
| --- | --- | --- |
| `rustfs_data` | `/data` in `rustfs` | S3 bucket objects (`foundry`, optional `foundry-mirror`) |
| `forgejo_data` | `/data` in `forgejo` | SQLite database (`/data/gitea/forgejo.db`), Git repos, and Forgejo state |
| `runner_data` | `/data` in `forgejo-runner` | Runner registration credentials and cache |

## Optional Registry Mirror

The `registry-mirror` service is gated behind the `mirror` Compose profile. Create the `foundry-mirror` bucket in RustFS first (bootstrap only creates `foundry`), then start it with:

```bash
docker compose -f compose/compose.yaml --profile mirror up -d
```

## Optional Forgejo MCP Server

The `gitea-mcp` service is gated behind the `mcp` Compose profile so default bootstrap stacks do not require pull credentials for the first-party `containers/gitea-mcp` image. Start it alongside Forgejo for local Rung 1 MCP dev/E2E runs with:

```bash
docker compose -f compose/compose.yaml --profile mcp up -d
```

It runs non-root (`65532:65532`) on a read-only root filesystem with a 32 MiB `/tmp` tmpfs, holds no static Forgejo token (forwarding each caller's `Authorization` bearer token to `http://forgejo:3000`), and exposes `/mcp` and `/healthz` on `127.0.0.1:8080`.

## Environment Overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `BIND_HOST` | `127.0.0.1` | Host interface for published ports |
| `FORGEJO_PORT` | `3000` | Forgejo HTTP port |
| `FORGEJO_SSH_PORT` | `2222` | Forgejo Git-over-SSH port |
| `FORGEJO_ROOT_URL` | `http://127.0.0.1:3000/` | External URL used by Forgejo |
| `RUSTFS_PORT` | `9000` | RustFS S3 API port |
| `RUSTFS_ACCESS_KEY` | `foundry` | RustFS S3 access key |
| `RUSTFS_SECRET_KEY` | `foundry-dev-secret` | RustFS S3 secret key |
| `RUSTFS_BUCKET` | `foundry` | Primary bucket name |
| `REGISTRY_MIRROR_PORT` | `5000` | Optional registry mirror port |
| `REGISTRY_PROXY_REMOTEURL` | `https://registry-1.docker.io` | Upstream registry for pull-through mirror |
| `GITEA_MCP_PORT` | `8080` | Optional Forgejo MCP HTTP port (`--profile mcp`) |
| `GITEA_MCP_TOOLS` | Production read + lifecycle write allowlist | Comma-separated `--tools` / `tool:method` allowlist for `gitea-mcp` |

## Local-Development Security Defaults

The defaults in `compose/compose.yaml` are intended for local development only:

- Ports bind to `127.0.0.1`.
- RustFS uses well-known credentials (`foundry` / `foundry-dev-secret`). Override `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY` before exposing the stack.
- Objects under `pages/` in the `foundry` bucket are readable without authentication. Never publish secrets there.
- `forgejo-runner` registers with the `self-hosted:host` label, so jobs run directly inside the runner container with no per-job container isolation. Only run trusted workflows.
