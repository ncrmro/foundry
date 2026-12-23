# Contributing to Foundry

[`AGENTS.md`](AGENTS.md) is the single authoritative contract for repository rules, for people as well as coding agents. Read it first; this guide covers how to do the work.

## Development loop

1. Install the [README prerequisites](README.md#prerequisites), then run `pnpm install`.
2. Start the stack with `pnpm bootstrap`. It is safe to re-run.
3. Load credentials into your shell when you need the API or S3: `source .local/dev-auth.env`.
4. Make your change and run the matching checks below.
5. Open a pull request with a [Conventional Commits](https://www.conventionalcommits.org/) title, such as `fix(compose): …`, and list the checks you ran.

To stop or reset the stack, see [Stop or reset](README.md#4-stop-or-reset).

## Verification gates

| Command | Run it when you change | Needs the stack |
| --- | --- | --- |
| `pnpm images:check` | Any container image reference | No |
| `pnpm sql:check` | DuckDB macros (needs the `duckdb` CLI) | No |
| `pnpm validate:atif` | Trace examples or the validator | No |
| `pnpm act:all` | Workflows; use `pnpm act:<name>` for just one | No |
| `kubectl kustomize docs/runbooks/k8s/overlays/dev` | Kubernetes manifests or files they load | No |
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
3. To run it offline, link it and add an event fixture at `examples/act-events/<name>.json`:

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
