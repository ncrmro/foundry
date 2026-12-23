# USC-0020: Monotonic Eval Issue Templates (`EV-NNNN`) & Tool-Surface Eval Matrix (`MCP` × `tea` × `fj`)

Provide a structured, JSON-Schema-validated Forgejo issue template in `foundry` so humans, resident agents, and ChatOps bots can launch monotonic **`EV-NNNN`** evaluations across **skills**, **new features**, and **research questions**—benchmarking `MCP`, `tea` CLI, and `fj` CLI tool surfaces side by side.

## Trigger & Flow

1. **Monotonic `EV-NNNN` intake:** A human or bot opens an issue using [`.forgejo/ISSUE_TEMPLATE/eval-run.yaml`](../../.forgejo/ISSUE_TEMPLATE/eval-run.yaml). The Forgejo issue number becomes the monotonic `EV-NNNN` identifier (`USC-0012`).
2. **Schema validation:** The request payload conforms to [`config/eval-request.schema.json`](../../config/eval-request.schema.json), specifying:
   - `target_type`: `skill` | `feature` | `research-question`
   - `target_ref`: `<owner>/<repo>@<sha>:<path>`
   - `tool_surfaces`: subset of `["mcp", "tea", "fj"]`
   - `arms`: `["baseline", "with-skill"]` and target models (`model-a`, `model-b`)
3. **Assignment-driven fan-out (downstream contract):** Assigning `EV-NNNN` to `@foundry-bot` hands off to `map-reduce.yaml` across the `(tool_surface × arm × model)` matrix, storing raw uncompressed `ATIF-v1.8` traces in RustFS (`foundry`), querying DuckDB `ablation_lift`, and posting the comparison table + `pages/` report link back onto `EV-NNNN`.

## Storage & Security Boundaries

- **Public/private separation:** Raw `ATIF-v1.8` traces stay in private RustFS prefixes; only sanitized summary metrics and charts publish under `pages/`.
- **Strict schema gate:** Missing `target_ref`, unknown `tool_surfaces`, or invalid `target_type` fail closed before dispatching any model calls.

## Reference Implementation & Verification

- **Schema & Template:** [`config/eval-request.schema.json`](../../config/eval-request.schema.json), [`.forgejo/ISSUE_TEMPLATE/eval-run.yaml`](../../.forgejo/ISSUE_TEMPLATE/eval-run.yaml).
- **Use-Case Example:** [`examples/usecases/eval-tool-surface-matrix/`](../../examples/usecases/eval-tool-surface-matrix/README.md).
- **E2E Verification:** Validated offline by `pnpm validate:usecases` and live on Forgejo by [`e2e/tests/agent-native-intake.spec.ts`](../../e2e/tests/agent-native-intake.spec.ts).
