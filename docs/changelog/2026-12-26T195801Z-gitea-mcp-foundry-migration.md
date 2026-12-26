# 2026-12-26T195801Z — Register `gitea-mcp` First-Party Container & Local Compose Profile

## Summary

- **First-party container registry (`config/images.json`):** Added `gitea-mcp` under `bucket: "containers"` (`oci_path: "containers/gitea-mcp"`, `policy: "first-party"`, `source_repo: "https://git.ncrmro.com/ncrmro/gitea-mcp"`, `target_repo: "git.ncrmro.com/ncrmro/containers/gitea-mcp"`), pinned to verified fork commit `752c6554b8ea03fd17505af908420bf7ad0eaac4` and digest `sha256:4b599abc5c450a67f1cf18f031fcbaab1e843604fd9ccb13e7dfa9fa132eff60`. Documented upstream base `b6f39a6` and our two Go patches:
  - `ea94e79eb023c0f28679079679d572da65257b75`: `--tools tool:method` allowlist selectors
  - `752c6554b8ea03fd17505af908420bf7ad0eaac4`: UTF-8 default text file decode (binary stays base64; `with_lines` opt-in)
- **Automated build & publish (`.forgejo/workflows/cron-update-images.yml`):** Added `build-gitea-mcp` job alongside `build-forgejo-job` (plus `config/images.json` push path trigger). Resolves `source_repo`, `source_rev`, and `target_repo` from `config/images.json`, checks out `ncrmro/gitea-mcp` at the exact pinned SHA, builds with BuildKit (`DOCKER_BUILDKIT=1`), verifies offline as non-root (`nonroot:nonroot` / UID `65532`, `-version` SHA match, and `-healthcheck` probing `/healthz` under `--read-only` + `/tmp` tmpfs), and publishes `<source_rev>`, `main`, and `alpha` tags to `git.ncrmro.com/ncrmro/containers/gitea-mcp`.
- **Local Rung 1 dev/E2E Compose service (`compose/compose.yaml`, `docs/docker-compose.services.md`):** Added optional `gitea-mcp` service gated behind `profiles: ["mcp"]` so default `compose/bootstrap.mjs` and unauthenticated `docker compose up -d` stacks remain unaffected. Runs non-root (`65532:65532`), read-only rootfs with 32 MiB `/tmp` tmpfs, `cap_drop: [ALL]`, `no-new-privileges:true`, pointing `--host=http://forgejo:3000` on loopback port `8080`, using the exact `config/images.json` `pinned_ref` and distroless `-healthcheck` (`/healthz`) probe.

## Validation

- `pnpm run images:check`
- `pnpm run images:bom`
- `pnpm run workflows:check`
- `pnpm run validate:usecases`
- `pnpm run typecheck:actions`
- `pnpm run test:actions`
- `docker compose -f compose/compose.yaml --profile mcp config` / `yq` YAML validation on `compose/compose.yaml` and `.forgejo/workflows/cron-update-images.yml`
