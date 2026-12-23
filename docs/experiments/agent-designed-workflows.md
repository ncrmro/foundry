# Future Experiment: Agent-Designed Workflows

> **Status:** Deferred / Out of Scope for the supported Foundry runtime.  
> **Supported boundary today:** Human-authored, JSON-Schema-validated Lowest-Common-Denominator (LCD) workflow primitives (`map-reduce.yaml`, `research-dag.yaml`) triggered via `workflow_dispatch` or `workflow_call`.

## Context & Meta-Lesson

The hardware-to-marketing trajectory (`workshop` CAD exploration → deterministic DFA assembly linting & Blender ray-traced studio renders → multi-wave hardware & judge-calibration evals) demonstrated a clear separation of concerns:

1. **Deterministic pipelines win on trust and repeatability.** Once a domain stabilizes (CAD preflight, Blender studio rendering, Persona Panel Review, skill ablation), encoding the DAG in a small, human-reviewed YAML template with strict JSON-Schema inputs makes every run auditable, fail-closed, and queryable in DuckDB.
2. **Dynamic agentic work belongs *inside* bounded cells, not mutating the orchestration graph.** Letting an agent author or self-modify Forgejo Actions YAML introduces supply-chain, secret-exfiltration, and non-reproducibility risks that outweigh the benefit for day-to-day production work.

## What This Experiment Would Test Later

When revisited as a dedicated Research Question (`RQ-NNNN`) in a sandboxed repo:

- **Input:** A high-level goal + repository catalog + allowed primitive list (`map-reduce.yaml`, `pages-publish.yaml`).
- **Output:** A proposed `.forgejo/workflows/*.yaml` Pull Request (never direct push to `main`) validated by:
  1. Static schema & permission linting (no unpinned actions, no `pull_request_target`, no secret exfiltration paths).
  2. Offline execution via `nektos/act` against synthetic fixtures.
  3. Human `CODEOWNERS` approval before the workflow can ever run with repository secrets.
- **Success metric:** Whether agent-authored workflows reduce setup time without increasing CI failure rates or security-gate rejections compared to composing Foundry's existing parameterized primitives.

## What We Ship Instead Today

Cross-repo automation uses **typed, schema-validated `workflow_dispatch` handoffs** between existing human-authored workflows—for example, `workshop` (`WSA-NNNN`) publishing a staged render and dispatching its immutable SHA-256 reference to `marketing` (`MKT-NNNN`) for a multi-wave Persona Panel Review tracked under `EV-NNNN` (see [`examples/usecases/persona-panel-review/`](../../examples/usecases/persona-panel-review/README.md)).
