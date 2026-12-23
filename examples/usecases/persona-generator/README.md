# Use Case: Persona Generator (`product#N → personas → map-reduce`)

Demonstrates a `personas` repository generating contrasting reviewer personas in a Forgejo Action from a cross-repo product issue (`source_issue: "org/product#27"`), then passing the generated JSON persona array directly into Foundry's reusable [`map-reduce.yaml`](../../../actions/workflows/map-reduce.yaml) caller.

`workflow.yaml` **is** the DAG (no separate `dag.json`): stage 1 synthesizes and validates persona slugs from the upstream issue, and stage 2 invokes `map-reduce.yaml` with that JSON array.

## Files

- **Workflow (DAG):** [`workflow.yaml`](workflow.yaml)
- **Cross-repo trigger payload:** [`product-issue-dispatch.json`](product-issue-dispatch.json)
- **Snapshotted generated personas:** [`generated-personas.json`](generated-personas.json)
