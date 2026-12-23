# Use Case: Persona Generator (`product#N → Full Personas → map-reduce`)

Demonstrates a `personas` repository generating **complete, bio-grounded reviewer personas** in a Forgejo Action from a cross-repo product issue (`source_issue: "org/product#27"`), then passing the generated persona slugs into Foundry's reusable [`map-reduce.yaml`](../../../actions/workflows/map-reduce.yaml) caller.

## High-Quality Persona Contract

Each generated persona in [`generated-personas.json`](generated-personas.json) follows the 3-axis (`persona` / `role` / `org`) + bio-frontmatter convention shown to prevent voice collapse and improve review recall & willingness-to-pay calibration:

- **Bio frontmatter:** `name`, `default_role`, `default_org`, `birthday`, `hometown`, `income`, `education` (with any hidden `facsimile` / `facsimile_years` fields stripped during blind reviews: `blind_node_stripped: true`).
- **Structured body:** `archetype`, `voice_and_stance[]`, `evaluation_checklist[]`, and `anti_patterns[]`.

`workflow.yaml` **is** the DAG (no separate `dag.json`).

## Files

- **Workflow (DAG):** [`workflow.yaml`](workflow.yaml)
- **Cross-repo trigger payload:** [`product-issue-dispatch.json`](product-issue-dispatch.json)
- **Full generated personas snapshot:** [`generated-personas.json`](generated-personas.json)
