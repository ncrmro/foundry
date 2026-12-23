# Map-Reduce Use-Case Payloads

Every JSON file in this directory validates against [`config/map-reduce.schema.json`](../../config/map-reduce.schema.json) and drives the **exact same unchanged workflow template** ([`actions/workflows/map-reduce.yaml`](../../actions/workflows/map-reduce.yaml)):

| File | `use_case` | What `items` Fans Out Over |
| --- | --- | --- |
| [`persona-review.json`](persona-review.json) | `persona-review` | Contrasting personas (public recommendation panel / private resident-agent stand-up) |
| [`code-review.json`](code-review.json) | `code-review` | Adversarial review lenses (`security`, `simplification`, `correctness`) |
| [`cots-research.json`](cots-research.json) | `cots-research` | Candidate COTS hardware parts (`WCT-0042`) |
| [`marketing-pages.json`](marketing-pages.json) | `marketing-pages` | Parallel landing-page variants (`developer`, `founder`, `enterprise`) |
| [`skill-ablation.json`](skill-ablation.json) | `skill-ablation` | Model roster (`model-a`, `model-b`, `model-c`) |

Validate all payloads against the JSON Schema:

```bash
pnpm validate:map-reduce
```

Run the template locally via `nektos/act`:

```bash
pnpm act:map-reduce
```
