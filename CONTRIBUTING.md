# Contributing to Foundry

[`AGENTS.md`](AGENTS.md) is the single authoritative contract for repository rules, for people as well as coding agents. Read it first; this guide covers scope boundaries and how to do the work.

## Scope and Support Boundaries

Foundry stays intentionally narrow. Before opening an issue or pull request, respect the line between what this repository maintains and what it ships strictly as progressive-disclosure examples:

- **Committed and maintained:** **Forgejo + Docker Compose** (`compose/`, `compose/bootstrap.mjs`, `config/`, and the core Forgejo/RustFS E2E tests). Bugs, regressions, and upgrades here are first-class maintenance obligations.
- **Progressive disclosure / reference examples (NOT maintained as supported platforms):**
  - **DuckDB SQL** (`docs/runbooks/duckdb/`, `docs/usecases/`) — example queries showing how easily uncompressed files in RustFS can be queried directly. We do not maintain a DuckDB distribution, BI layer, or schema migration framework.
  - **Grafana** (`docs/runbooks/grafana/`) — a single reference dashboard JSON to copy and adapt. We do not maintain a Prometheus/Grafana stack or alert ruleset.
  - **`nektos/act`** (`scripts/run-act.sh`, `examples/act-events/`) — a convenience harness for local workflow smoke checks. Do not add `act`-specific workarounds or treat `act` parity as a product commitment.
  - **Kubernetes** (`docs/runbooks/k8s/`, `docs/kubernetes.services.md`) — portable reference Kustomize manifests. Production cluster plumbing lives downstream (for example, [`ks.systems/services`](https://github.com/keystone-systems/services)).
- **Out of scope:** Direct GitHub Actions runtime support, GitHub Apps, GitHub-only APIs (`type=gha`), custom Dockerfiles (retag only), and cluster-specific installers.

Do not expand the supported surface area in PRs unless the scope change is explicitly agreed upon first. Keep examples small, self-contained, and easy to copy or delete.

## Development loop

1. Install the [Quickstart prerequisites](docs/quickstart.md#prerequisites), then run `pnpm install`.
2. Start the stack with `pnpm bootstrap`. It is safe to re-run.
3. Load credentials into your shell when you need the API or S3: `source .local/dev-auth.env`.
4. Make your change and run the matching checks below.
5. Open a pull request using [Conventional Commits](https://www.conventionalcommits.org/) (`<type>(<scope>): <subject>`) and list the checks you ran. Pull requests trigger the repository's configured Forgejo Actions review workflow automatically.

To stop or reset the stack, see [Stop or reset](README.md#4-stop-or-reset).

## Conventional Commits & Scopes

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`) with one of the following scopes in both commit messages and PR titles:

| Scope | Covers | Example |
| --- | --- | --- |
| `core` | Docker Compose stack (`compose/`), `bootstrap.mjs`, `config/`, image pinning, and core E2E behavior | `fix(core): wait for rustfs healthcheck before bootstrap` |
| `actions-templates` | Workflow templates (`docs/runbooks/k8s/base/files/*.yaml`, `actions/workflows/`) | `feat(actions-templates): add release-images-bom workflow` |
| `action-runners` | Runner config (`compose/config/runner.yaml`), runner labels, runner image digests, and CI limits | `chore(action-runners): bump forgejo-runner digest to 13.0.0` |
| `examples` | Progressive-disclosure examples: `examples/`, DuckDB SQL macros, Grafana dashboard, Kubernetes runbooks, `act` fixtures | `docs(examples): add atif_sessions query snippet` |
| `usecases` | Use-case specifications (`docs/usecases/USC-NNNN-*.md`) and `README.md` index entries | `docs(usecases): add USC-0013 datalake ETL repository` |

## Verification gates

| Command | Run it when you change | Needs the stack |
| --- | --- | --- |
| `pnpm images:check` | Any container image reference | No |
| `pnpm sql:check` | Example DuckDB SQL macros (needs the `duckdb` CLI) | No |
| `pnpm validate:atif` | Trace examples or the validator | No |
| `pnpm validate:map-reduce` | `map-reduce` JSON Schema or payloads under `examples/map-reduce/` | No |
| `pnpm act:all` | Workflow examples; use `pnpm act:<name>` for just one | No |
| `kubectl kustomize docs/runbooks/k8s/overlays/dev` | Reference Kubernetes manifests or files they load | No |
| `pnpm typecheck` | Playwright tests | No |
| `pnpm test:e2e` | Compose, bootstrap, or Forgejo behavior | Yes |
| `pnpm smoke` | Cold-start behavior | Creates a new one |

> **`pnpm smoke` is destructive: it wipes Docker volumes and `.local/dev-auth.env`.** All local Forgejo and RustFS data is lost. It then rebuilds the stack and runs the browser tests.

## Recipes

### Add a use case

1. Find the highest ID in the [README use-case table](README.md#use-cases) and take the next unused one. Check open pull requests for a clash.
2. Create `docs/usecases/USC-NNNN-<slug>.md` with the heading `# USC-NNNN: <Title>`.
3. Describe the trigger and flow, the storage and security boundaries, and why it is useful.
4. Add a row to the README table.

### Add a workflow

Canonical files live in `docs/runbooks/k8s/base/files/` because Kustomize forbids `..` parent-directory traversal, so shared files are kept there and symlinked out to `actions/workflows/`, `config/`, and `scripts/`.

1. Create `docs/runbooks/k8s/base/files/<name>.yaml`, following the [portable workflow rules](docs/action-platforms.md).
2. To install it in a Forgejo repository, add it to that repository's `file_refs` in [`config/repos.json`](config/repos.json) and to `configMapGenerator` in [`docs/runbooks/k8s/base/kustomization.yaml`](docs/runbooks/k8s/base/kustomization.yaml).
3. To include an offline `act` example, link it and add an event fixture at `examples/act-events/<name>.json`:

   ```bash
   ln -s ../../docs/runbooks/k8s/base/files/<name>.yaml actions/workflows/<name>.yaml
   ```

4. Add a case to [`scripts/run-act.sh`](scripts/run-act.sh), then add an `act:<name>` script to `package.json` and include it in `act:all`.
5. Run `pnpm act:<name>` and document the use case.

### Add or update an image digest

1. Get the top-level multi-platform digest, not a per-platform one: `docker buildx imagetools inspect <image>:<tag>`.
2. Add or update the entry in [`config/images.json`](config/images.json). Keep `upstream`, `upstream_tag`, `digest`, and `pinned_ref` in agreement.
3. Copy `pinned_ref` exactly into every `image:` line that uses it.
4. Run `pnpm images:check`, then test the affected service.
