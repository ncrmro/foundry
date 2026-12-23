# Use Case: Multi-Harness / Multi-Model COTS Implementation Eval

Evaluates implementing the same COTS hardware part (`WCT-0042`) across multiple agent harnesses and models (`harness-a-model-a`, `harness-b-model-b`, `harness-a-model-c`) via Foundry's reusable `map-reduce.yaml` primitive. Each cell runs deterministic geometry/spec checks and emits an `ATIF-v1.8` trace to RustFS for DuckDB comparison.

- **Workflow:** [`workflow.yaml`](workflow.yaml)
- **Validated JSON payload:** [`payload.json`](payload.json)
- **DAG manifest:** [`dag.json`](dag.json)
