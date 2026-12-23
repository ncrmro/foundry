# Use Case: Automated COTS Eval → Persona Panel Review Gate

Chains two `map-reduce.yaml` invocations into one automated end-to-end eval pipeline:

1. **Stage 1 (`cots_eval`):** Runs the multi-harness / multi-model COTS implementation eval (`use_case: cots-research`) and publishes candidate previews + geometry checks to RustFS `pages/`.
2. **Stage 2 (`panel_review`):** Automatically invokes `map-reduce.yaml` again (`use_case: persona-review`, `needs: [cots_eval]`) so contrasting personas (`design-critic`, `principal-engineer`, `skeptical-buyer`) review the COTS outputs and produce a single fail-closed promotion verdict.

- **Workflow:** [`workflow.yaml`](workflow.yaml)
- **Validated JSON payload:** [`payload.json`](payload.json)
- **DAG manifest:** [`dag.json`](dag.json)
