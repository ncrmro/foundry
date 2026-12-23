# Monotonic Eval Matrix (`MCP` × `tea` × `fj` CLI)

Self-contained use case for [`USC-0020`](../../../docs/usecases/USC-0020-monotonic-eval-issue-tool-matrix.md) and [`USC-0019`](../../../docs/usecases/USC-0019-assignment-driven-agent-intake.md).

## Flow

1. File a monotonic **`EV-NNNN`** issue using [`.forgejo/ISSUE_TEMPLATE/eval-run.yaml`](../../../.forgejo/ISSUE_TEMPLATE/eval-run.yaml) and assign it to **`@foundry-bot`** (default work-acceptance contract).
2. Validate the request against [`config/eval-request.schema.json`](../../../config/eval-request.schema.json) (`pnpm validate:eval-request`).
3. Fan out across `tool_surfaces` (`mcp`, `tea`, `fj`) × `arms` (`baseline`, `with-skill`) × `models` (`model-a`, `model-b`), emit uncompressed `ATIF-v1.8` traces to RustFS, and publish the DuckDB comparison report to `pages/`.
