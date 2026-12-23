# Example Downstream Caller: Persona Recommendation Panel

This example shows how any downstream repository invokes Foundry's reusable [`panel-map-reduce.yaml`](../../actions/workflows/panel-map-reduce.yaml) template without duplicating `plan → map → reduce` logic.

- **Public use:** Ask a panel of contrasting personas for their recommendation given an input page/RFC and context.
- **Private / fleet use:** Run the exact same template on a daily or quarterly schedule for resident-agent stand-ups and governance panel reviews.

See [`caller-workflow.yaml`](caller-workflow.yaml) for the minimal downstream workflow and [`../atif/panel-map-reduce.dag.json`](../atif/panel-map-reduce.dag.json) for the corresponding `eval-dag-v1` stage manifest.
