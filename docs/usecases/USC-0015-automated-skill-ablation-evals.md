# USC-0015: Automated Skill Ablation & New-Model Regression Evals

As new models ship every few weeks, teams need a model-agnostic way to answer two questions without rebuilding an eval platform:

1. **Does a skill still earn its tokens?** (Compare `baseline` vs. `skill` arms on the same prompts.)
2. **Does a newly released model pass our skills without regressions?** (Append the new model to the repository's model roster and re-run the same DAG.)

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

SELECT
  agent->>'$.model_name'                     AS model,
  extra->>'$.ablation_arm'                   AS arm,
  COUNT(*)                                   AS trials,
  AVG(CASE WHEN CAST(extra->>'$.oracle_passed' AS BOOLEAN) THEN 1.0 ELSE 0.0 END) AS pass_rate,
  AVG(CAST(final_metrics->>'$.total_prompt_tokens' AS DOUBLE)) AS avg_prompt_tokens
FROM read_json(
  's3://foundry/pages/**/skill-ablation/**/atif*.json',
  format = 'auto',
  columns = {agent: 'JSON', final_metrics: 'JSON', extra: 'JSON'}
)
GROUP BY 1, 2
ORDER BY 1, 2;
```

## Example DAG, S3 Layout & Playwright Proof

Every eval is anchored to a monotonic Forgejo issue (`#N` → `EV-NNNN`, per [`USC-0012`](USC-0012-monotonic-artifact-prefixes.md)) and writes to an append-only RustFS layout:

```text
s3://foundry/pages/<owner>/<repo>/evals/EV-NNNN/
├── runs/<wave>/<model>/{baseline,skill}/atif.json   # uncompressed ATIF-v1.8 per wave
├── EV-NNNN.json                                     # DuckDB (eval_id, wave, model) ablation-lift JSON written straight to S3
└── index.html                                       # static S3 review template that fetches ./EV-NNNN.json
```

*(Long-term multi-eval Parquet compaction lives in `lake/silver/` under [`USC-0013`](USC-0013-datalake-etl-repository.md); per-eval review pages read plain JSON directly.)*

- **Example DAG for Foundry's own skills:** [`examples/atif/foundry-skill-ablation.dag.json`](../../examples/atif/foundry-skill-ablation.dag.json)
- **End-to-end Playwright proof:** [`e2e/tests/skill-ablation-models.eval.spec.ts`](../../e2e/tests/skill-ablation-models.eval.spec.ts) — mints `EV-NNNN`, runs Wave 1 + Wave 2 across models, has DuckDB write `EV-NNNN.json` directly to RustFS S3 (`FORMAT JSON, ARRAY true`), publishes the static `index.html` review template, and verifies `index.html` fetches `EV-NNNN.json` live in Playwright:

![Published S3 EV-NNNN skill ablation proof rendered in Playwright](../assets/readme/eval-ablation-proof.png)

## Storage & Security Boundaries

- **Single bucket, uncompressed JSON:** Store ATIF traces uncompressed under `foundry/pages/` (or a private prefix for sensitive prompts) so DuckDB `httpfs` reads them without extraction. Never write secrets or raw credentials into ATIF payloads.
- **Read-only scoring apparatus:** Follow [`USC-0008`](USC-0008-constrained-hill-climbing-rsi.md) guardrails—keep the evaluation cases, validator (`scripts/validate-atif.mjs`), and DuckDB verification SQL read-only to any agent proposing skill edits.
- **Model-agnostic gateway contract:** Model calls use standard OpenAI/Anthropic HTTP endpoints with `Client-Name: evals` and `429`/`503` backoff so local GPUs and hosted frontier models share the exact same harness.

## Operational Value

- **Zero lock-in:** Adding a new model is a 1-line JSON diff in Git; querying results across months of model releases is a single DuckDB SQL query over S3.
- **Prunes dead skills:** When a newer frontier model already scores 100% on the `baseline` arm, the ablation table immediately shows the skill can be simplified or retired.
