# Factory replay and lifecycle signals

Operators own the Grafana origin, repository enrollment and credential grants. Import the [dashboard](foundry-observability-dashboard.json) and [rules](foundry-reconciler-alerts.yaml) through the deployment’s normal review process. Link investigations with `/d/foundry-observability-v1?from=<utc-ms>&to=<utc-ms>&viewPanel=<id>`. The deployment runbook supplies the private origin. Panels 2 and 3 use the same runner namespace for measured and requested resources. Panels 5–6 distinguish physical and container writes. Read panel 9 with its denominator on 18. Panels 11–12 require a model label. A missing tier stays unknown. Panels 13–16 cover scheduling, Flux and load health.

## Private staging and replay

Use a read-only tea login for the intended forge. Export into a new directory outside the checkout. The extractor only projects IDs, actors, times, workflow names, states and revision keys. Protect even this projection as repository data. It never needs an admin token.

```sh
set -eu
umask 077
stage=$(mktemp -d)
python3 scripts/factory-backfill.py --since 2026-11-29T18:00:00Z --until 2026-12-29T18:00:00Z org/app > "$stage/source.tmp"
mv "$stage/source.tmp" "$stage/source.jsonl"
duckdb -c ".read docs/runbooks/duckdb/evals/35_factory.sql" -c "
  SELECT * FROM factory_cutover('$stage/*.jsonl',
    TIMESTAMPTZ '2026-11-29 18:00:00+00', TIMESTAMPTZ '2026-12-14 18:00:00+00',
    TIMESTAMPTZ '2026-12-29 18:00:00+00', 'builder-a', 'judge-b');"
```

Replace the example midpoint with verified policy activation and pass the enrolled author and reviewer logins as the last two arguments. Use factory_reviewers(files, window_start, window_end) for the full reviewer breakdown. Scope each run to one forge. Keep a manifest of successful intervals and SHA-256 digests. Discard incomplete extracts. Read all run and PR pages. For PRs updated during or after the window include every prior verdict before the cutoff, so an incremental export retains the true first verdict. SQL filters verdict counts to the requested interval. Supply all overlapping extracts covering the reporting window. Record issue openings separately. A PR row may predate the window. Re-read overlapping days to pick up late changes. The [factory macros](../duckdb/evals/35_factory.sql) collapse repeated IDs by latest capture. Compare distinct IDs with source counts and report unavailable periods. An empty interval has no denominator. Deleted records, missing permissions and retention gaps cannot be reconstructed from the latest API state.

Materialize event kinds as fct_issue, fct_pull_request, fct_action_run, fct_review and terminal fct_recovery. Each row identifies one source object in a repository. For recovery, supply a single terminal receipt per episode with kind recovery, id, repo, at and state recovered, exhausted or escalated. Keep the complete transition log separately. Split by effective activation time, use dim_date in UTC and join dim_org, dim_repo, dim_user, dim_host and dim_model only on verified keys. Do not infer a host from a runner label. Unknown actors are excluded from share denominators. First verdict latency excludes PRs opened before the window. Count stale verdicts for historical workload only.

Read [snapshot and usage macros](../duckdb/evals/10_macros.sql) and [Actions macros](../duckdb/evals/30_ops.sql) against one dated Parquet snapshot at a time, never by summing snapshot totals. Cross-check API counts with the same creation window. For a private checkout of the state branch use `factory_preflight('/private/state/issues/*/receipt.json','org/app')`. Reject multiple distinct base/ref pairs per issue. Keep pending, claim, recovery and started markers private. They do not prove provider execution.

Read [scoped ATIF](../duckdb/evals/45_atif_lineage.sql) with [workflow_ledger](../duckdb/evals/40_workflows.sql), one session per digest. Use `factory_cache` on deduplicated recorder summaries of one provenance class only. Keep measured cache tokens separate from simulated prefix matches. The owner lake retains one request per ID and one token total per model-hour. Relate the two only after aggregating requests to the same hour and resolving aliases. Missing cost is unknown.

## Annotation and metric projection

Feed [factory-events.py](../../../scripts/factory-events.py) an append-only stream of trusted transitions. One example follows.

```json
{"repo":"org/app","kind":"cutover","state":"codeowners","id":"wave-1","at":"2026-12-29T18:00:00Z"}
```

The default output is newline-delimited Grafana annotation payloads. A single authorized operator process checks existing annotations by all four identity tags (foundry, repo, event, receipt), time-bounded around the source instant. Create only missing events via POST /api/annotations. Compare existing payloads and stop on conflict. Store the returned ID and private evidence URL in the import ledger. Re-read before retrying an uncertain write. Use only on a Grafana organization with matching readership. The dashboard queries the foundry tag. It cannot grant access to private evidence.

For panel 17 run `python3 scripts/factory-events.py --metrics < events.jsonl > factory.prom.tmp && mv factory.prom.tmp factory.prom` in a dedicated textfile collector directory. Supply the complete deduplicated history on every refresh. Bootstrap once before live collection. Replaying old events into a running counter would look like new failures. Keep one collector per disjoint event stream. Alert on failed preflight, repeated stale reviews and exhausted recovery only after verifying the scrape. Importing the dashboard alone does not install an emitter. Missing samples are unknown.

Before importing the reference dashboard, set the constant variables runner_namespace, gateway_namespace,
gateway_job, etl_namespace and etl_jobs to the local scrape selectors. The last value is a job-name
regular expression. Use one authoritative scrape per model. Panel 14 matches both scheduled and
bootstrap jobs so each failing job in the alert can be located by name.
