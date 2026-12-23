# USC-0003: Research DAG Map-Reduce as a "Free Eval" (Anonymized DGX Spark Study)

### Why the Research DAG Doubles as an Eval Harness
Because [research-dag.yaml](../../docs/runbooks/k8s/base/files/research-dag.yaml) already emits strict `eval-dag-v1` (`dag.json`) and `ATIF-v1.8` (`evidence/atif.json`) across a `strategy.matrix` fan-out and routes results through an independent verifier (`foundry-reviewer`), **any real research question can act as a zero-extra-harness model evaluation** when desirable:

1. **Swap or expand the Stage 2 matrix:** Fan out over `subquestion × model` (with `max-parallel: 1` / `flock` serialization per local GPU lane so VRAM is not thrashed).
2. **Deterministic + blinded Phase-2 grading:** `foundry-reviewer` validates schema compliance, URL liveness, unit normalization, and optional blinded cross-family judging without mutating Phase-1 `ATIF-v1.8` steps.
3. **Boundary:** Production runs give free comparative telemetry on latency, `$0` local vs. hosted cost, timeout rate, and deterministic gate pass rates. Formal benchmark claims still require pre-registered hypotheses, `k >= 3` trials, and `oracle`/`nop` discriminability checks.

### Anonymized Reference Study: Local DGX Spark vs. Workstation GPU vs. Hosted Models
Observed from a 5-wave map-reduce `nektos/act` DAG study (`oracle = 98/100`, `nop = 0/100`, 35 jobs, `n = 1` per arm) evaluating structured component research (Wave 1–2, 4 parallel tasks, 15 pts) and single-shot parametric CAD authoring (Wave 3–4, 240 s cap, 75 pts) on an anonymized hardware enclosure fixture:

| Model Tier (Anonymized) | Wave 1–2 Map Research ( / 15) | Wave 1–2 Wall Time | Wave 1–2 Est. Cost | Wave 3–4 Single-Shot CAD ( / 75) | Wave 3–4 Wall Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Hosted Mid-Tier A** (`claude-sonnet-5-5`) | **15.0** | `31.0 s` | `$0.31` | 63 | `136.4 s` |
| **Hosted Fast B** (`gpt-6-luna`) | **15.0** | `38.8 s` | subscription | 58 | `34.8 s` |
| **Hosted Mid-Tier C** (`gpt-6.1-terra`) | **15.0** | `43.9 s` | subscription | 64 | `52.3 s` |
| **Local Workstation 9B** (`nemotron-nano-9b-v2`, `$0`) | **15.0** | `295.4 s` | `$0.00` | — | — |
| **Local Workstation 14B** (`qwen3-14b`, `$0`) | **12.5** | `273.2 s` | `$0.00` | 0 (timeout) | `240.1 s` |
| **Local DGX Spark** (`GLM-5.3-Flash-EXL3`, `$0`) | **2.5** | `420.3 s` | `$0.00` | 0 (timeout) | `240.1 s` |

**Measurable Routing Takeaways (DGX Spark & Local GPU Lanes):**
- **Constrained map-extraction fits `$0` local models, but queue priority matters:** Under low-priority eval queuing (`priority 10`), the DGX Spark lane hit multi-turn tool-loop timeouts (`420.3 s` on Wave 1, `240.1 s` on Wave 3) whereas a dedicated workstation 9B model matched hosted frontier accuracy (`15.0/15`, zero hallucinations) at `$0` in `295.4 s`.
- **Serialize local GPU lanes (`capacity: 1`):** Never interleave concurrent matrix jobs on a single local GPU or DGX Spark queue; sort fan-out by model and enforce `max-parallel: 1` per local GPU lane.
- **Pair with Grafana/Mimir OTEL telemetry:** See [runbook.md](../runbook.md) for the exact PromQL queries tracking TTFT, TPOT, request duration, token burn, and queue starvation across DGX Spark, workstation, and hosted tiers.
