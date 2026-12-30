# Audit a repository's single scheduled workflow

The reconciler can now report multiple `cron-*` files with the
`single_cron_workflow` policy. Counting filenames catches duplicate
`.yml` and `.yaml` definitions without guessing how to combine their jobs.
The starter workflow uses one schedule and a task selector for manual runs.

Opt-in pruning respects PR delivery and audit-only workflow settings. The
reconciler reports disallowed files under those settings so a maintainer
can migrate the jobs and preserve callers, required checks and credentials.

**Observability** — Reconciler warnings include
`workflow_multiple_cron_files`. Track reconciler readiness and failed jobs
in the [Foundry observability dashboard](../runbooks/grafana/foundry-observability-dashboard.json)
and [reconciler alert rules](../runbooks/grafana/foundry-reconciler-alerts.yaml).

**Product metrics** — N/A.
