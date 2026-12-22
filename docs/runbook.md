# Foundry Observability & Operations Runbook (Grafana / Mimir OTEL)

This runbook defines the exact OpenTelemetry (OTEL) GenAI, Forgejo Actions, and Supervisor metrics used in Grafana / Mimir to measure Foundry throughput, local GPU (DGX Spark / Workstation) utilization, and DAG eval performance.

---

## 1. Confirmed Metric Catalog

### A. OTEL GenAI Inference Metrics (`ai-gateway` → Mimir)
| Metric | Type | Key Labels | What It Measures |
| --- | --- | --- | --- |
| `gen_ai_server_request_duration_seconds_bucket` / `_count` | Histogram | `gen_ai_request_model`, `gen_ai_response_model`, `gen_ai_provider_name` | End-to-end inference request latency (p50 / p95) and request rate |
| `gen_ai_server_time_to_first_token_seconds_bucket` | Histogram | `gen_ai_request_model`, `gen_ai_provider_name` | Time to First Token (TTFT) — catches cold model swaps & queue stalls on DGX Spark / `llama-swap` |
| `gen_ai_server_time_per_output_token_seconds_bucket` | Histogram | `gen_ai_request_model`, `gen_ai_provider_name` | Time Per Output Token (TPOT); `1 / TPOT` gives decode tokens/sec |
| `gen_ai_client_token_usage_sum` | Counter | `gen_ai_request_model`, `gen_ai_token_type` (`input` / `output`) | Prompt vs. completion token volume for cost & succinctness tracking |

### B. Forgejo Actions Queue & Runner Health (`forgejo-actions-exporter` → Mimir)
| Metric | Type | What It Measures |
| --- | --- | --- |
| `forgejo_actions_jobs_count` | Gauge | Active, queued, and waiting jobs per runner tier |
| `forgejo_actions_oldest_waiting_job_age_seconds` | Gauge | Worst-case queue wait time — primary starvation signal for serialized DGX Spark / GPU lanes |
| `forgejo_actions_jobs` | Gauge | Per-job status breakdown |
| `forgejo_actions_collection_success` | Gauge | Exporter health (`1` = healthy) |

### C. Control-Plane Supervisor Metrics (`supervisor_*` → Mimir)
| Metric | Type | What It Measures |
| --- | --- | --- |
| `supervisor_sweep_duration_seconds_bucket` / `_count` | Histogram | Reconciler / supervisor sweep latency |
| `supervisor_dispatches_total` | Counter | Automated `workflow_dispatch` triggers |
| `supervisor_recovery_runs_total` | Counter | Bounded retry / recovery runs |
| `supervisor_policy_blocks_total` | Counter | Actions blocked by merge holds, branch protection, or policy guards |
| `supervisor_circuit_breaker_open` | Gauge | `1` when a repo's failure streak halts further automated retries |
| `supervisor_work_queue_items` | Gauge | Pending work items awaiting dispatch |

---

## 2. Grafana PromQL Queries

### 1. DGX Spark vs. Hosted Request Latency (p50 / p95)
```promql
histogram_quantile(
  0.95,
  sum by (le, gen_ai_request_model, gen_ai_provider_name) (
    rate(gen_ai_server_request_duration_seconds_bucket[15m])
  )
)
```

### 2. Time to First Token (TTFT p95 — Model-Swap & Queue-Wait Detector)
```promql
histogram_quantile(
  0.95,
  sum by (le, gen_ai_request_model) (
    rate(gen_ai_server_time_to_first_token_seconds_bucket[15m])
  )
)
```

### 3. Effective Decode Throughput (Tokens / sec, p50)
```promql
1 / histogram_quantile(
  0.50,
  sum by (le, gen_ai_request_model) (
    rate(gen_ai_server_time_per_output_token_seconds_bucket[15m])
  )
)
```

### 4. Token Volume by Model & Direction (`input` vs. `output`)
```promql
sum by (gen_ai_request_model, gen_ai_token_type) (
  increase(gen_ai_client_token_usage_sum[1h])
)
```

### 5. Forgejo Actions Queue Starvation (Alert Threshold: `> 300s` on GPU Lanes)
```promql
max(forgejo_actions_oldest_waiting_job_age_seconds)
```

### 6. Supervisor Circuit Breaker & Policy Blocks
```promql
max by (repo) (supervisor_circuit_breaker_open)
```
```promql
sum by (reason) (increase(supervisor_policy_blocks_total[1h]))
```

---

## 3. Operational Triage Checklist (DGX Spark / Local GPU Lanes)

1. **High TTFT (`> 30s`) with normal TPOT:** Model-swapping thrash or priority contention on DGX Spark / `llama-swap`. Verify `max-parallel: 1` on local GPU matrix jobs and sort fan-out by `model`.
2. **Rising `forgejo_actions_oldest_waiting_job_age_seconds`:** Check whether lightweight CPU tasks (`classify`, `reduce`, `review-pr`, `reconcile`) are accidentally scheduled onto GPU runners instead of `ubuntu-slim` / `self-hosted`.
3. **Repeated timeouts at `240s` on local models:** Route constrained single-component extraction (`Wave 1`) to `$0` local models, and reserve long-form code/CAD generation (`Wave 3`) for frontier/hosted models or increase the local timeout with an iterative build-repair loop.
4. **`supervisor_circuit_breaker_open == 1`:** Inspect the last 3 failed runs on the repo before re-enabling automated recovery dispatches.
