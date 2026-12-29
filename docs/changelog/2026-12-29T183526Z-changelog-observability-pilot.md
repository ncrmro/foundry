# Rebuild a review dashboard from four changelogs

[USC-0033](../usecases/USC-0033-changelog-observability.md) documents [the offline compiler](../../scripts/changelog-observability.mjs) and [regression tests](../../scripts/changelog-observability.test.mjs). Four append-only amendments preserve the original evidence. The pilot covers storage, reconciler health, review and model traffic, and research retries. Other records remain out of scope.

## Observability

[Reference dashboard](../runbooks/grafana/foundry-observability-dashboard.json) panels now retain gaps explicitly. Generated panel 7 replays [FoundryRepoReconcileFailed](../runbooks/grafana/foundry-reconciler-alerts.yaml). The point observation at 2026-12-29 18:22 UTC contained four failed Jobs, including three scheduled Jobs. It cannot establish a success rate without all attempts. No activation or comparison window is verified. [Annotation projection](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection) remains pending. The pilot writes no Grafana events.

```promql
# measure=failed-jobs datasource=prometheus panel=foundry-changelog/7
max by(namespace,job_name)(kube_job_failed{namespace="foundry",condition="true",job_name=~"foundry-repo-reconcile(-scheduled-[0-9]+)?"}) > 0
```

## Product metrics

[Cutover and reviewer queries](2026-12-28T141200Z-pr-review-and-grafana-observability-contract.md#amended-observability-annotations--links) aggregate [immutable Forgejo events](../runbooks/duckdb/evals/35_factory.sql) by repository, UTC period and user. [Search steps](2026-12-29T014200Z-ddgs-mcp-429-retry-and-telemetry.md#amended-observability-annotations--links) join [ATIF sessions](../runbooks/duckdb/evals/40_workflows.sql) by session ID. Use the [private replay procedure](../runbooks/grafana/factory-replay.md#private-staging-and-replay). No production data was imported.
