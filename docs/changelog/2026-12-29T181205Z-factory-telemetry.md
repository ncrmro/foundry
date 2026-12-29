# Factory replay and pilot telemetry

Observability: [Dashboard queries](../runbooks/grafana/foundry-observability-dashboard.json) cover runner demand, disk writes, mirror hits, gateway latency and pod slots. [Rules](../runbooks/grafana/foundry-reconciler-alerts.yaml) cover reconciler failures and lifecycle outcomes. [Annotation projection and panel links](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection) require operator configuration. No live annotation or deployment is performed.

Product metrics: [Factory SQL](../runbooks/duckdb/evals/35_factory.sql) deduplicates [Forgejo API extracts](../../scripts/factory-backfill.py) and measures author and reviewer share, turnaround, recovery and cache reuse. [Replay instructions](../runbooks/grafana/factory-replay.md#private-staging-and-replay) define fact grains, dimensions and source coverage.
