# EV-0001: Persona Marketing Map-Reduce Eval (Phase 1)

- **Issue:** `ncrmro/foundry#3`
- **Workflow:** `actions/workflows/marketing-map-reduce.yaml` (`workflow_dispatch`)
- **Data Boundary:** `public-synthetic` (zero partner PII)
- **Phase-1 Image Policy:** Smallest available local image model only (`personal/workstation/flux1-dev` at `512x512`, `billing: local`, `cost_usd: 0`)

## Objective

Run the `workflow_dispatch` map-reduce marketing DAG (`plan` → `map-image` + 4 parallel `map-persona` cells → `reduce-synthesize`) and verify:

1. **Image constraint:** Only `personal/workstation/flux1-dev` at `512x512` is used in Phase 1, emitting a valid PNG and SHA-256 `image-receipt.json`.
2. **Narrative discriminability (`oracle` vs. `nop`):**
   - `oracle` (`arm=oracle`) achieves reward `1.0` across all 4 canonical personas (`EV-0001.A`–`EV-0001.D`).
   - `nop` (`arm=nop`) achieves reward `0.0` across all 4 canonical personas.
3. **Strict telemetry:** Both `dag.json` (`eval-dag-v1`) and `atif.json` (`ATIF-v1.8` with two-phase `extra.foundry` stamping) pass `scripts/validate-atif.mjs`.

## Local Execution

```bash
./scripts/run-act.sh persona-marketing
./scripts/run-act.sh persona-marketing-nop
node evals/EV-0001-persona-marketing/tests/grade.mjs .act-out/persona-marketing
```
