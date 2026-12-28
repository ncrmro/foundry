# Foundry Agent Instructions

This is the authoritative contract for repository invariants. Setup and step-by-step recipes are in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## 1. Scope

- **Supported:** Forgejo + Docker Compose (`compose/`).
- **Progressive disclosure / reference examples only:** `nektos/act` (`scripts/run-act.sh`), DuckDB SQL macros (`docs/runbooks/duckdb/`), Grafana (`docs/runbooks/grafana/`), and Kubernetes (`docs/runbooks/k8s/`). Keep them small, portable, and easy to adapt; do NOT treat them as supported platform commitments or build cluster-specific installers.
- **No direct GitHub support:** Do NOT add GitHub Apps, GitHub-only APIs, or GitHub-only features such as `type=gha` caching. `.github/` is optional release automation only, never a runtime dependency.
- **Lowest-common-denominator (LCD) workflows:** Use `workflow_dispatch`, POSIX shell, `type=s3` Buildx caching, and OCI standards. Follow [`docs/action-platforms.md`](docs/action-platforms.md).

## 2. Use Case & Workflow Contract

Every capability MUST meet all four rules:

1. **One workflow source:** Author workflows in `docs/runbooks/k8s/base/files/<name>.yaml`. For `act`, add a relative symlink at `actions/workflows/<name>.yaml`, a fixture at `examples/act-events/<name>.json`, and a case in `scripts/run-act.sh`. Edit canonical files; never replace a symlink with a copy.
2. **One use-case ID:** Create `docs/usecases/USC-NNNN-<slug>.md`, headed `# USC-NNNN: <Title>`, with the next unused ID. Cover trigger/flow, storage/security boundaries, and operational value. Register it in the `README.md` table. Never renumber or reuse an ID.
3. **No private identifiers:** Never commit personal domains, hostnames, cluster names, private IPs, secrets, or downstream overlay details. Use generic placeholders such as `example.com` and `model-a`.
4. **Deterministic verification:** Run every gate that matches the change and report the results.

| Change | Gate |
| --- | --- |
| Container images | `pnpm images:check` |
| DuckDB SQL | `pnpm sql:check` |
| ATIF or DAG examples, validator | `pnpm validate:atif` |
| Workflows | `pnpm act:<name>` or `pnpm act:all` |
| Kubernetes manifests | `kubectl kustomize docs/runbooks/k8s/overlays/dev` |
| E2E code | `pnpm typecheck` and `pnpm test:e2e` |
| Compose or bootstrap | `pnpm test:e2e` |

**Destructive:** `pnpm smoke` wipes Docker volumes and `.local/dev-auth.env`. Do NOT run it without explicit user approval.

## 3. Container Images

- **Retag, never rebuild:** Do NOT add Dockerfiles. Copy upstream images unchanged and preserve their digests.
- Pin every image in `compose/`, `docs/runbooks/k8s/`, and `examples/` to a multi-arch `@sha256:` digest. The reference MUST exactly match a `pinned_ref` in [`config/images.json`](config/images.json).
- Mirror naming, BOM, signing, and attestation rules: [`USC-0011`](docs/usecases/USC-0011-retag-image-bom-attestation.md). Private signing MUST NOT write to public transparency logs.

## 4. Storage & Analytics

- Store Forgejo assets and evidence in the single RustFS bucket `foundry`. The optional registry mirror is the only exception (`foundry-mirror`).
- Store ATIF, HAR, HTML, and PNG evidence **uncompressed** so DuckDB `httpfs` can read it directly. Leave compression to the filesystem and HTTP edge.
- Record HAR with `{ mode: "minimal", content: "omit" }`. Objects under `pages/` are publicly readable; never write secrets there.
- Keep reusable DuckDB queries as macros in `docs/runbooks/duckdb/evals/*.sql`.

## 5. Changelog & Observability Documentation

- Every pull request MUST include a UTC changelog record at `docs/changelog/YYYY-MM-DDTHHMMSSZ-<slug>.md`.
- Every changelog entry MUST document all relevant Grafana metrics, dashboard panels, and alert or event annotations with clickable links to their canonical definitions (such as [`docs/runbooks/grafana/foundry-observability-dashboard.json`](docs/runbooks/grafana/foundry-observability-dashboard.json) and [`docs/runbooks/grafana/foundry-reconciler-alerts.yaml`](docs/runbooks/grafana/foundry-reconciler-alerts.yaml)) and dashboard UIDs/paths (using generic placeholders where external URLs are referenced, per §2 rule 3).
