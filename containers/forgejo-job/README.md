# containers/forgejo-job

Shared Forgejo Actions job container image (`git.ncrmro.com/ncrmro/containers/forgejo-job`) used across general, slim, and resident-agent runner pools.

## Included Runtime

- pnpm 12.28.0, installed directly in the image and verified offline as UID 1000
- Ubuntu base + Node.js, Python 3, Git, `jq`, `ripgrep`, Docker CLI + Buildx/Compose plugins
- `@earendil-works/pi-coding-agent@1.7.0`, `@anthropic-ai/claude-code@2.1.353`, and `@openai/codex@0.179.0`
- `@ncrmro/pi-atif` native Pi ATIF-v1.7 extension (`/opt/pi-atif/src/index.ts`) and CLI (`/usr/local/bin/pi-atif`)
- Single-user Nix store with pinned runner tools (`kubectl`, `yq-go`, `helm`, `yamlfmt`, `forgejo-runner`, `shellcheck`, and `antigravity-cli` as `agy`) from `runner-tools.nix` + `flake.lock`

The image defaults to `HOME=/tmp`, where Codex skips creating its helper aliases. Jobs that need those aliases can set a writable Codex home before running `codex` as UID 1000.

```bash
export CODEX_HOME=/home/ubuntu/.codex
mkdir -m 700 -p "$CODEX_HOME"
```

## Publishing

Pushing changes under `containers/forgejo-job/` to `main`, running the weekly Sunday 03:00 UTC schedule, or triggering `workflow_dispatch` on [`.forgejo/workflows/cron-update-images.yml`](../../.forgejo/workflows/cron-update-images.yml) builds with `DOCKER_BUILDKIT=0`, verifies offline as UID 1000, and publishes `git.ncrmro.com/ncrmro/containers/forgejo-job:<sha>`, `:main`, and `:alpha` using Forgejo's ephemeral `GITHUB_TOKEN`.

For local operator builds with Podman:

```bash
./containers/forgejo-job/publish-job-image
```
