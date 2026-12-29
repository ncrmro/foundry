# Factory specification

[The root specification](../../SPEC.md) extends the existing acceptance scenarios with separate author and reviewer roles, deterministic issue branches, task handoff and background research. The README and the original specification link to it. No repository is enrolled by this documentation change.

Observability: [Dashboard panels](../../docs/runbooks/grafana/foundry-observability-dashboard.json), [alerts](../../docs/runbooks/grafana/foundry-reconciler-alerts.yaml) and [PromQL, LogQL and annotation tags](../../SPEC.md#live-cluster-metrics-and-slis).

Product metrics: [Fact grain and backfill](../../SPEC.md#kimball-analytics-and-historical-backfill), [usage and issues](../runbooks/duckdb/evals/10_macros.sql), [Actions](../runbooks/duckdb/evals/30_ops.sql).

The [pilot baseline and backfill contract](../../SPEC.md#observability-metrics-annotations--backfill) defines panel queries, lifecycle annotations, fact grain and replay checks. The measurements precede activation.

The [changelog fields](../../SPEC.md#changelog-evidence) distinguish source definitions from live panels. This documentation update has no activation event.
