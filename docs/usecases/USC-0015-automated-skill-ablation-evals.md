# USC-0015: Document Ablation & New-Model Regression Evals

**Document ablation** is an agent evaluation technique that systematically removes or isolates document sections, rules (`AGENTS.md`), skills (`SKILL.md`), and context artifacts to measure their causal impact on agent **accuracy**, **token/context efficiency**, and **latency**. Executed by Foundry's **`code-reaper`** sub-product ([`USC-0010`](USC-0010-code-reaper.md)), it gives teams a model-agnostic way to answer two questions as new models ship every few weeks—without rebuilding an eval platform:

1. **Does a document or skill still earn its tokens?** (Compare `baseline` / ablated vs. `skill` / full arms on the same `fact-suite-v1` prompts.)
2. **Does a newly released model pass our docs and skills without regressions?** (Append the new model to the repository's model roster and re-run the same DAG.)

Foundry keeps this intentionally simple via progressive disclosure: workflows emit uncompressed **`ATIF-v1.8`** traces to RustFS (`s3://foundry/pages/...`), and **DuckDB** queries them directly in place over `httpfs`—no separate eval database required.

## Trigger & Flow

1. **Declarative model roster in Git:** A repository tracks its active evaluation models in a plain JSON file (e.g. `evals/models.json`: `["model-a", "model-b"]`). When a new model releases, a contributor or bot opens a PR adding `"model-c"`.
2. **Skill ablation DAG (`eval-dag-v1`):** For every model in the roster, the workflow runs two paired arms on the same test cases:
   - `baseline` — raw prompt without the skill instructions
   - `skill` — prompt with the target `SKILL.md` (for example Foundry's own [`skills/workflow-dispatch/SKILL.md`](../../skills/workflow-dispatch/SKILL.md))
3. **Uncompressed ATIF-v1.8 artifacts in RustFS:** Each `(model, arm)` cell emits a validated `ATIF-v1.8` JSON file to RustFS (`s3://foundry/pages/<owner>/<repo>/evals/<run_id>/<model>/<arm>/atif.json`) with `extra.ablation_arm`, `extra.skill`, and `extra.oracle_passed`.
4. **DuckDB verification over S3:** A lightweight DuckDB query reads every ATIF artifact across historical and newly added models directly from RustFS, verifying:
   - every model in the roster has complete `baseline` + `skill` coverage,
   - `skill` arm pass rate `>= baseline` (positive or non-regressing skill lift),
   - newly added models meet the deterministic pass threshold before promotion.

### Example DuckDB Query Over RustFS Artifacts

```sql
.read docs/runbooks/duckdb/evals/00_init.sql
.read docs/runbooks/duckdb/evals/20_evals.sql

COPY (
  SELECT * FROM ablation_lift('s3://foundry/pages/**/evals/EV-*/runs/**/atif.json')
) TO 's3://foundry/pages/foundry-admin/wiki/evals/EV-0001/EV-0001.json' (FORMAT JSON, ARRAY true);
```

## Example DAG, Standardized Static S3 Report & Playwright Proof

Every eval is anchored to a monotonic Forgejo issue (`#N` → `EV-NNNN`, per [`USC-0012`](USC-0012-monotonic-artifact-prefixes.md)) and writes to an append-only RustFS layout:

```text
s3://foundry/pages/<owner>/<repo>/evals/EV-NNNN/
├── runs/<wave>/<model>/{baseline,skill}/atif.json   # uncompressed ATIF-v1.8 per wave
├── EV-NNNN.json                                     # written directly by DuckDB ablation_lift()
├── meta.json                                        # eval_id, mode ("fixture"|"live"), skill, prompt
└── index.html                                       # copied untouched from examples/eval-report/index.html
```

*(Long-term multi-eval Parquet compaction lives in `lake/silver/` under [`USC-0013`](USC-0013-datalake-etl-repository.md); per-eval review pages read plain JSON directly.)*

- **Standardized static S3 template:** [`examples/eval-report/`](../../examples/eval-report/README.md)
- **Example DAG for Foundry's own skills:** [`examples/atif/foundry-skill-ablation.dag.json`](../../examples/atif/foundry-skill-ablation.dag.json)
- **End-to-end Playwright test:** [`e2e/tests/skill-ablation-models.eval.spec.ts`](../../e2e/tests/skill-ablation-models.eval.spec.ts) — mints `EV-NNNN`, runs `ablation_lift()` to write `EV-NNNN.json` directly to RustFS S3, copies `examples/eval-report/index.html`, and verifies the rendered report in Playwright:

![Published S3 EV-NNNN skill ablation proof rendered in Playwright](../assets/readme/eval-ablation-proof.png)

## Storage & Security Boundaries

- **Single bucket, uncompressed JSON:** Store ATIF traces uncompressed under `foundry/pages/` (or a private prefix for sensitive prompts) so DuckDB `httpfs` reads them without extraction. Never write secrets or raw credentials into ATIF payloads.
- **Read-only scoring apparatus:** Follow [`USC-0008`](USC-0008-constrained-hill-climbing-rsi.md) guardrails—keep the evaluation cases, validator (`scripts/validate-atif.mjs`), and DuckDB verification SQL read-only to any agent proposing skill edits.
- **Model-agnostic gateway contract:** Model calls use standard OpenAI/Anthropic HTTP endpoints with `Client-Name: evals` and `429`/`503` backoff so local GPUs and hosted frontier models share the exact same harness.

## Operational Value

- **Zero lock-in:** Adding a new model is a 1-line JSON diff in Git; querying results across months of model releases is a single DuckDB SQL query over S3.
- **Prunes dead skills:** When a newer frontier model already scores 100% on the `baseline` arm, the ablation table immediately shows the skill can be simplified or retired.
