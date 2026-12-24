# USC-0017: Composable Workflow Primitives — Persona Panel Map-Reduce & Freshness Hooks

Instead of authoring a bespoke workflow for every review, stand-up, research refresh, or campaign check, Foundry distills multi-stage workflows into **one core pattern (`plan → map → reduce`)** plus an optional **freshness check hook**, shipped as a single reusable workflow template (`panel-map-reduce.yaml`).

- **Public framing:** Ask a panel of contrasting personas for their recommendation given an input artifact and context.
- **Private / downstream symmetry:** Run that **exact same workflow** for resident agents' daily or quarterly stand-ups, governance panel reviews, or one-off Chatto dispatches on a manually pushed Pages preview.

## Three Clean Inputs (Human-Friendly + Variable-Length JSON)

Rather than forcing humans to hand-type a nested JSON blob, `panel-map-reduce.yaml` takes three typed inputs—using JSON **only** for the variable-length persona list:

| Input | Type | Default | Purpose |
| --- | --- | --- | --- |
| `page` | `string` | `wiki/preview/index.html` | Repo-scoped Pages object path (never an arbitrary URL—eliminates SSRF and `127.0.0.1` container-loopback traps) |
| `personas` | `string` (JSON array) | `["skeptical-buyer","design-critic","principal-engineer"]` | 1–8 allowlisted persona IDs; change the JSON, not the YAML, and the job graph changes |
| `issue` | `string` (optional int) | `""` | Same-repo Forgejo issue number to receive the reduced conclusion comment |

*(Persona → rubric/model mappings live in reviewed repository config so callers cannot pick arbitrary models or bypass budgets.)*

## How `plan → map → reduce` Works

1. **`plan` (validate & gate):** Reads inputs strictly via `env:` (never interpolating `${{ inputs.* }}` inside `run:`), rejects `..` path traversal, external URLs, empty `[]`, `>8` cells, or shell metacharacters, and emits a clean JSON array `personas` + `expected_count`. If `plan` fails, Forgejo fails closed and schedules zero `map` jobs.
2. **`map` (dynamic matrix fan-out):** Uses a **named** matrix dimension (`matrix: { persona: ${{ fromJSON(needs.plan.outputs.personas) }} }`) with `fail-fast: false`. Each cell runs independently (note: default local Compose runner capacity is `2`, so `>2` cells queue cleanly), records expected cell errors as structured data, and exits `0` so sibling outputs survive.
3. **`reduce` (fail-closed verdict):** Runs with `needs: [plan, map]` and `if: always() && needs.plan.result == 'success'`. Verifies every expected cell reported a valid verdict, synthesizes `conclusion.json` + validated `ATIF-v1.8`, and exits non-zero unless the verdict is `APPROVE`. Any missing, corrupt, or failed cell produces **`INCOMPLETE`** (never `APPROVE`).
4. **Optional freshness check hook:** Before running expensive work (contemporary research, wiki updates, or Gold ETL materialization), a lightweight `freshness.check` stage compares `_cursor.json` against `max_age_hours` and reuses fresh immutable artifacts instead of re-running.

## Empirically Verified Forgejo 17 vs. `nektos/act` Invariants

Verified directly against Forgejo `17.0.2` + `forgejo-runner:13.0.0` and `act 0.2.97`:

| Quirk | Behavior | Contract Rule |
| --- | --- | --- |
| Empty matrix `[]` | Forgejo hangs `reduce` in `blocked` forever; `act` runs 1 empty cell | `plan` MUST exit non-zero unless `1 <= cells <= 8` |
| Top-level `matrix: ${{ fromJSON(...) }}` | Silently runs 1 empty cell (`MATRIX={}`) on both Forgejo and `act` | Always use a named dimension: `matrix: { persona: ${{ fromJSON(...) }} }` |
| Failed `plan` + `if: always()` | Forgejo fails pending jobs without running `reduce` | Treat `plan` failure as fail-closed; never assume `conclusion.json` exists on rejected input |
| Failed `map` cell + job outputs | A non-zero cell exit can drop sibling job outputs on Forgejo | Cells record errors as structured data and exit `0`; `reduce` enforces `INCOMPLETE` and exits `1` |
| Minimal Compose runner (`self-hosted:host`) | No `node`, `jq`, `curl`, `python3`, or `wget --method=PUT` | Use pure POSIX `sh` + `case` allowlists in core templates; use a pinned job image when S3 PUT / Node is needed |
| Cross-repo `workflow_call` | Works only when the target repo is public on the same instance | Use `workflow_call` inside one trust boundary; use `workflow_dispatch` with a scoped bot PAT + immutable digests across repos |
| Job-level `workflow_call` `uses:` URL | Prepending `https://<host>/` (e.g. `uses: https://git.example.com/org/foundry/.forgejo/workflows/map-reduce.yaml@main`) silently leaves the caller job unexpanded in `waiting` (`labels: None`) | Always write job-level `workflow_call` as `<owner>/<repo>/.forgejo/workflows/<file>@<ref>` (no `https://` prefix), even though step-level `uses:` accepts full `https://` URLs |
| Ephemeral K8s runners (`ubuntu-slim`) + `shared-disk` | Separate pods do not share `/tmp`, so `reduce` returns `INCOMPLETE (found=0/N)` when `artifact_transport=auto` falls back to `shared-disk` | Pass `runner: ${{ inputs.runner || vars.CI_RUNNER || 'ubuntu-slim' }}` and configure RustFS `s3-presigned` secrets (or, as an optional online-only fallback when RustFS secrets are unavailable, `actions/upload-artifact` with `compression-level: 0` — note this fallback is not offline-`act` compatible) on ephemeral runner fleets |

## When to Use Each Composition Primitive

| Primitive | Use When | Avoid When |
| --- | --- | --- |
| **`strategy.matrix`** | Independent, homogeneous cells (personas, models, pages) | Cells push to the same Git branch or depend on sibling order |
| **Sequential `needs:`** | Strict intra-run data dependency (`plan` → `map` → `reduce`) | Sharing local filesystem state across separate runners |
| **`workflow_call`** | Synchronous quality gate inside the caller's trust boundary | Crossing repo ownership or secret-isolation boundaries |
| **Cross-repo `workflow_dispatch`** | Async handoff across repos (`workshop` → `marketing` → `product`) or from Chatto resident agents | Needing synchronous return values without a correlation ID |

## Reference Template, JSON Schema & Use-Case Payloads

- **Reusable primitive template:** [`docs/runbooks/k8s/base/files/map-reduce.yaml`](../runbooks/k8s/base/files/map-reduce.yaml) (`workflow_dispatch` + `workflow_call`, symlinked at [`actions/workflows/map-reduce.yaml`](../../actions/workflows/map-reduce.yaml), offline smoke via `pnpm act:map-reduce`).
- **JSON Schema & validator:** [`config/map-reduce.schema.json`](../../config/map-reduce.schema.json) validated via `pnpm validate:map-reduce`.
- **5 JSON-validated use-case payloads driving the exact same template:** [`examples/map-reduce/`](../../examples/map-reduce/README.md) (`persona-review`, `code-review`, `cots-research`, `marketing-pages`, `skill-ablation`).
- **Self-contained use-case folders (YAML + JSON + DAG side-by-side):** [`examples/usecases/`](../../examples/usecases/README.md) (`deep-research`, `persona-panel-review`, `cots-multi-harness-eval`, and chained `cots-eval-to-panel-gate`), injected directly into Forgejo by [`e2e/tests/usecase-folders.spec.ts`](../../e2e/tests/usecase-folders.spec.ts).
- **Example downstream caller:** [`examples/usecases/persona-panel-review/`](../../examples/usecases/persona-panel-review/README.md) and stage DAG [`examples/atif/panel-map-reduce.dag.json`](../../examples/atif/panel-map-reduce.dag.json).
