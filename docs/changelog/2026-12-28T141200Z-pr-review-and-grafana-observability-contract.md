# 2026-12-28 — Automated PR Review Note & Grafana Observability Changelog Contract

## Context

- Documented in [`CONTRIBUTING.md`](../../CONTRIBUTING.md) that pull requests automatically trigger the repository's configured Forgejo Actions review workflow.
- Added §5 (`Changelog & Observability Documentation`) to [`AGENTS.md`](../../AGENTS.md) requiring every PR to include a UTC changelog record (`docs/changelog/YYYY-MM-DDTHHMMSSZ-<slug>.md`) and requiring changelog entries to document all Grafana metrics, dashboard panels, and alert/event annotations with clickable links to their canonical definitions.

## Grafana Metrics & Dashboard Panels

Canonical dashboard definition: [`docs/runbooks/grafana/foundry-observability-dashboard.json`](../runbooks/grafana/foundry-observability-dashboard.json) (UID: `foundry-observability-v1`, path: `/d/foundry-observability-v1`).

| Section | Panel | Metric(s) | Source |
| --- | --- | --- | --- |
| 1. CI Runner Utilization & Right-Sizing | CI Runner Working Set RAM vs. Requested RAM | `container_memory_working_set_bytes`, `kube_pod_container_resource_requests` (`resource="memory"`) | [Panel 2](../runbooks/grafana/foundry-observability-dashboard.json#L18-L35) |
| 1. CI Runner Utilization & Right-Sizing | CI Runner & Forgejo CPU Usage vs. Requests | `container_cpu_usage_seconds_total`, `kube_pod_container_resource_requests` (`resource="cpu"`) | [Panel 3](../runbooks/grafana/foundry-observability-dashboard.json#L37-L54) |
| 2. Disk Writes, NVMe TBW & ZFS Block Efficiency | NVMe Daily Bytes Written (TBW Burn Rate) | `node_disk_written_bytes_total` (`device=~"nvme.*"`) | [Panel 5](../runbooks/grafana/foundry-observability-dashboard.json#L62-L74) |
| 2. Disk Writes, NVMe TBW & ZFS Block Efficiency | CI & RustFS Container Filesystem Writes (24h) | `container_fs_writes_bytes_total` | [Panel 6](../runbooks/grafana/foundry-observability-dashboard.json#L76-L88) |
| 3. Envoy Gateway Edge Compression & RustFS Latency | Envoy Compression Filter Bytes (Uncompressed vs. Compressed) | `envoy_http_compressor_total_uncompressed_bytes`, `envoy_http_compressor_total_compressed_bytes` | [Panel 8](../runbooks/grafana/foundry-observability-dashboard.json#L96-L113) |
| 3. Envoy Gateway Edge Compression & RustFS Latency | OCI Registry & Spegel Peer Layer Hit Rate | `spegel_mirror_requests_total` (`cache="hit"`, `cache="miss"`) | [Panel 9](../runbooks/grafana/foundry-observability-dashboard.json#L115-L132) |
| 4. AI Gateway & Presence-Aware Eval Economics | AI Gateway Tokens/s by Model & Presence Tier | `gen_ai_client_token_usage_sum` (by `gen_ai_request_model`) | [Panel 11](../runbooks/grafana/foundry-observability-dashboard.json#L140-L152) |
| 4. AI Gateway & Presence-Aware Eval Economics | AI Gateway p95 Request Latency by Model | `gen_ai_server_request_duration_seconds_bucket` (by `le`, `gen_ai_request_model`) | [Panel 12](../runbooks/grafana/foundry-observability-dashboard.json#L154-L166) |

## Grafana / Prometheus Alert Rules & Annotations

Canonical alert definitions: [`docs/runbooks/grafana/foundry-reconciler-alerts.yaml`](../runbooks/grafana/foundry-reconciler-alerts.yaml).

| Alert | Severity | Metric Expression | Annotations (`summary` / `description`) | Source |
| --- | --- | --- | --- | --- |
| `FoundryRepoReconcileFailed` | `critical` | `kube_job_failed{namespace="foundry",condition="true",job_name=~"foundry-repo-reconcile(-scheduled-[0-9]+)?"}` | `summary`: Repository reconciliation failed for `{{ $labels.namespace }}/{{ $labels.job_name }}` · `description`: Inspect the failed Job logs for repository errors and Forgejo HTTP responses. | [Lines 5-13](../runbooks/grafana/foundry-reconciler-alerts.yaml#L5-L13) |
| `FoundryReconcilerNotReady` | `critical` | `gotk_reconcile_condition{kind="Kustomization",name="foundry-reconciler",type="Ready",status="False"}` | `summary`: Flux reports that the Foundry reconciler is not ready · `description`: Check the Kustomization conditions and events for apply or health check failures. | [Lines 14-22](../runbooks/grafana/foundry-reconciler-alerts.yaml#L14-L22) |
| `FoundryReconcilerMetricsAbsent` | `warning` | `absent(gotk_reconcile_condition{kind="Kustomization",name="foundry-reconciler",type="Ready"})` | `summary`: Foundry reconciler readiness metrics are missing · `description`: Verify the Kustomization exists and check the Flux metrics scrape target. | [Lines 23-31](../runbooks/grafana/foundry-reconciler-alerts.yaml#L23-L31) |

## Amended: Observability, Annotations & Links

**Observability.** For the 24 hours ending 2026-12-29 18:22 UTC fleet gzip reduced reported bytes by 77.2% with positive uncompressed volume. The [panel 8 correction](2026-12-29T182400Z-gzip-panel.md) uses emitted gzip counters. This does not establish route-specific savings. Select the original gateway route before grouping output traffic by normalized model. Over the final hour one subscription route served about 10.72 output tokens/s. This measures aggregate traffic. Subscription token cost and physical placement remain unknown. The full window contained 1,811 matching batch HTTP 200 responses. Compare log counts within traffic class and HTTP status. Use the operator register for deployment-specific stream selectors.

**Product metrics.** [Factory SQL](../runbooks/duckdb/evals/35_factory.sql) deduplicates by repository, event kind and immutable ID. Use UTC date, repository and effective user role. Count native verdicts by reviewer, including unknown actors. Compute share over attributed verdicts, first verdict seconds from PR opening and recovery over terminal episodes. The following [private replay](../runbooks/grafana/factory-replay.md#private-staging-and-replay) uses a synthetic split and identities. Replace them with a verified cutover and pinned snapshot before interpreting any difference. No historical bot activation can be inferred.

Annotations — `event:codeowners-activation` is pending. No verified activation receipt or comparison window exists. The repository below is a placeholder. See the [receipt and link contract](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection).

<!-- foundry-annotation {"repo":"example/project","event":"codeowners-activation","receipt":"pending","outcome":"pending","time":"pending","verified":false,"text":"Reviewer ownership activation"} -->

```promql
# measure=gzip-savings datasource=prometheus panel=foundry-changelog/8
1 - sum(increase(envoy_http_compressor_envoy_compression_gzip_compressor_gzip_total_compressed_bytes[24h])) / (sum(increase(envoy_http_compressor_envoy_compression_gzip_compressor_gzip_total_uncompressed_bytes[24h])) > 0)
```

```promql
# measure=subscription-output datasource=prometheus panel=foundry-changelog/9
sum by(gen_ai_original_model,gen_ai_request_model)(rate(gen_ai_client_token_usage_sum{gen_ai_original_model=~".*codex-subscription/.*",gen_ai_token_type="output"}[1h]))
```

```logql
# measure=subscription-status datasource=loki panel=foundry-changelog/10
sum by(traffic_class,model,status)(count_over_time({container="envoy"} | json | __error__="" | model=~".*codex-subscription/.*" [24h]))
```

```sql
-- measure=cutover grain=repo-period macro=factory_cutover
SELECT * FROM factory_cutover('source.jsonl',
  TIMESTAMPTZ '2026-11-29 18:00:00+00', TIMESTAMPTZ '2026-12-14 18:00:00+00',
  TIMESTAMPTZ '2026-12-29 18:00:00+00', 'builder-a', 'judge-b')
```

```sql
-- measure=reviewers grain=repo-reviewer macro=factory_reviewers
SELECT * FROM factory_reviewers('source.jsonl',
  TIMESTAMPTZ '2026-11-29 18:00:00+00', TIMESTAMPTZ '2026-12-29 18:00:00+00')
```
