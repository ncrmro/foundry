# EV-0001 Persona Marketing Map-Reduce Workflow & Phase-1 Eval

## Summary
- Pre-registered `EV-0001-persona-marketing` on `ncrmro/foundry#3` and branched `eval/persona-marketing` from `alpha`.
- Added `actions/workflows/marketing-map-reduce.yaml`: a `workflow_dispatch` map-reduce DAG (`plan` → parallel `map-image` + 4-persona matrix `map-persona` → `reduce-synthesize`) emitting `campaign-manifest.json`, `preview.html`, `dag.json` (`eval-dag-v1`), and `atif.json` (`ATIF-v1.8` with two-phase `extra.foundry` stamping).
- Enforced the Phase-1 smallest-image-model guardrail (`personal/workstation/flux1-dev` at `512x512`, `billing: local`, `$0`) with SHA-256 `image-receipt.json` and hermetic offline PNG generation under `nektos/act`.
- Added `evals/EV-0001-persona-marketing/` (`instruction.md`, `dag.json`, `oracle`/`nop` fixtures, and `tests/grade.mjs`) and wired `./scripts/run-act.sh persona-marketing` + `persona-marketing-nop`.
