# N2K Delegation Evaluation Suite (`EV-0250`)

Measures Need-to-Know (N2K) workflow isolation and `adversarial-review-v1` across **privacy**, **quality**, **performance**, and **smaller/cheaper model lift** using `ATIF-v1.8` traces and DuckDB macros ([`docs/runbooks/duckdb/evals/25_n2k_evals.sql`](../../docs/runbooks/duckdb/evals/25_n2k_evals.sql)).

## Experimental Matrix

| Factor | Levels |
| --- | --- |
| **N2K Arm (`n2k_tier`)** | `tier0-full-context` (baseline) · `tier1-narrowed` (COTS/domain) · `tier2-deidentified` (blind enclosure) · `oracle` / `nop` (control arms) |
| **Execution Mode** | `local-only` · `n2k-delegated` |
| **Model Size Tier** | `model-small-4b` (small local) · `model-med-9b` (medium local) · `model-large-local` (large local) · `model-hosted-frontier` (hosted baseline) |
| **Trials & Attribution** | `warmup_trials = 1` (discarded) · `k_trials = 3` interleaved · `Client-Name: evals` |

## Primary Decision Metrics

1. **Privacy (Hard Gate):** `false_allow_leak_rate == 0.0`, `n2k_preflight_pass_rate == 1.0`, `rehydration_fidelity == 1.0`, `0` leaks across prompt, staged files, and staged env.
2. **Quality:** Mechanical/geometric oracle pass rate, missing-measurement stop-rule abstention accuracy (`0%` decoy FP), and adversarial critique catch rate (`>= 0.85`).
3. **Performance:** `token_reduction_vs_tier0_pct >= 60%`, `cold_ttft_ms` (`p50 <= 4000 ms`), `warm_ttft_ms`, `wall_clock_ms`, and `turn_count`.
4. **Cost & Small-Model Lift (`n2k_small_model_lift()`):** Measures `n2k_lift_pp` (`tier2_pass_rate - tier0_pass_rate`), `frontier_gap_pp` (`small_n2k_pass_rate - frontier_pass_rate`, target within `10 pp`), and `cost_per_pass_usd`.

## Run Deterministic Discriminability & DuckDB Verification

```bash
node --test evals/n2k/n2k-eval.test.mjs
```
