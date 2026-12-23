# Use Case: Persona Panel Review (`workshop → marketing` Handoff)

Standardizes how an upstream repository (for example, `workshop` finishing a CAD/Blender studio render for `WSA-0043`) dispatches a **staged image + immutable SHA-256 digest** to `marketing` (`MKT-0031`), which runs Foundry's reusable [`map-reduce.yaml`](../../../actions/workflows/map-reduce.yaml) primitive (`use_case: persona-review`) and tracks wave-over-wave improvement under a single longitudinal eval (`EV-0044`).

## Convention Precedent ([`USC-0012`](../../../docs/usecases/USC-0012-monotonic-artifact-prefixes.md))

| Repo | Prefix | Role |
| --- | --- | --- |
| `workshop` | `WCT-NNNN` / `WSA-NNNN` | Produces CAD assembly + staged render (`asset_path` + `asset_sha256`). |
| `marketing` | `MKT-NNNN` | Receives `workflow_dispatch` referencing the staged render (never copies binaries), runs the Persona Panel. |
| `evals` | `EV-NNNN` | Tracks multi-wave panel verdicts, scores, and human-vs-LLM judge calibration in DuckDB. |

## Files in This Folder

- **JSON Schema:** [`config/persona-panel-review.schema.json`](../../../config/persona-panel-review.schema.json)
- **Workflow:** [`workflow.yaml`](workflow.yaml)
- **Wave 1 (initial CAD preview → `REQUEST_CHANGES`, `0.62`):** [`staged-render-v1.svg`](staged-render-v1.svg), [`wave1-dispatch.json`](wave1-dispatch.json), [`atif/wave1-panel.atif.json`](atif/wave1-panel.atif.json)
- **Wave 2 (revised studio render → `APPROVE`, `0.91`, `+29 pp`):** [`staged-render-v2.svg`](staged-render-v2.svg), [`wave2-dispatch.json`](wave2-dispatch.json), [`atif/wave2-panel.atif.json`](atif/wave2-panel.atif.json)
- **Human calibration labels:** [`human-labels.jsonl`](human-labels.jsonl)
- **Base map-reduce payload & DAG:** [`payload.json`](payload.json), [`dag.json`](dag.json)

## Validate & Query with DuckDB

```bash
pnpm validate:persona-panel
node scripts/validate-atif.mjs examples/usecases/persona-panel-review/atif/*.atif.json

duckdb \
  -c ".read docs/runbooks/duckdb/evals/20_evals.sql" \
  -c "SELECT session_id, verdict, score FROM atif_sessions('examples/usecases/persona-panel-review/atif/*.atif.json') ORDER BY started_at;" \
  -c "SELECT * FROM judge_vs_human_calibration('examples/usecases/persona-panel-review/human-labels.jsonl', 'examples/usecases/persona-panel-review/atif/*.atif.json');"
```

> **Scope boundary:** Agent-designed / self-mutating workflows are intentionally deferred to [`docs/experiments/agent-designed-workflows.md`](../../../docs/experiments/agent-designed-workflows.md); production handoffs compose human-authored, schema-validated primitives.
