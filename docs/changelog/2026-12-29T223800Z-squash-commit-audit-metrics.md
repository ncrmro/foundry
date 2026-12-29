# Squash-Default Merge Policy & Linear-History Metrics (`FR-026`, `SC-013`)

- **Timestamp (UTC):** 2026-12-29T22:38:00Z
- **Scope:** `docs/runbooks/duckdb/evals/35_factory.sql`, `scripts/check-sql.mjs`, `SPEC.md` (`FR-026`, `SC-013`), `docs/runbooks/k8s/reconciler/examples/00-profiles.spec.yaml`

## Summary

Added end-to-end platform observability and Kimball product-metric definitions for **FR-026** (squash-default repository merge policy with `milestone/*` fast-forward opt-in) and recorded the verified production fleet audit baseline:

- **Foundry / Platform metric:** Tracks reconciler execution health and policy convergence jobs (`foundry-repo-reconcile*`) via [foundry-observability-dashboard.json](../runbooks/grafana/foundry-observability-dashboard.json) (`foundry-observability-v1`) and [foundry-reconciler-alerts.yaml](../runbooks/grafana/foundry-reconciler-alerts.yaml), paired with `FR-024` Grafana event annotations for policy convergence milestones.
- **Foundry Product & KS Foundry Product metrics (Kimball / DuckDB):** Added `factory_squash_policy`, `factory_linear_history`, and `factory_squash_summary` macros to [35_factory.sql](../runbooks/duckdb/evals/35_factory.sql) with smoke-test coverage in [check-sql.mjs](../../scripts/check-sql.mjs).

## Observability

Canonical dashboard: [foundry-observability-dashboard.json](../runbooks/grafana/foundry-observability-dashboard.json) (UID `foundry-observability-v1`). Canonical alert rules: [foundry-reconciler-alerts.yaml](../runbooks/grafana/foundry-reconciler-alerts.yaml) (`FoundryRepoReconcileFailed`, `FoundryReconcilerNotReady`, `FoundryReconcilerMetricsAbsent`). Annotation contract: [factory-replay.md](../runbooks/grafana/factory-replay.md#annotation-and-metric-projection).

**Verified production audit snapshot (2026-12-29 22:28–22:29 UTC):**
- **Enrolled fleet:** `21/21` (`100%`) squash-default compliant (`allow_squash_merge=true`, `default_merge_style="squash"`, `allow_merge_commits=false`); `4/21` already enabled for `milestone/*` fast-forward (`allow_fast_forward_only_merge=true`).
- **Active unenrolled repositories:** `11/11` drifted repositories converged to squash-default + `allow_fast_forward_only_merge=true` at `2026-12-29T22:28:57Z`, bringing total active & enrolled compliance to **`32/32` (`100%`, `drift=0`)**.
- **Linear-history baseline (`main`, 30 recent commits per core repository, `382` sampled commits):** `379/382` (`99.21%`) linear commits; `3` historical 2-parent merge commits identified and blocked going forward (`merge=false` + hardened `open` profile in [00-profiles.spec.yaml](../runbooks/k8s/reconciler/examples/00-profiles.spec.yaml)).

<!-- foundry-annotation {"repo":"fleet/active-repos","event":"squash-policy-remediation","receipt":"fr026-prod-audit-20261229","outcome":"converged","time":1798583337000,"verified":true,"text":"Converged 11 active Forgejo repos to FR-026 squash-default (32/32 compliant, drift=0)"} -->
<!-- foundry-annotation {"repo":"ncrmro/foundry","event":"spec-fr026-merge","receipt":"86082a4","outcome":"merged","time":1798583358000,"verified":true,"text":"Merged FR-026/SC-013 squash-default & milestone fast-forward spec (#53)"} -->

```promql
# measure=reconciler-job-failures datasource=prometheus panel=foundry-changelog/11
max by(namespace,job_name)(kube_job_failed{namespace="foundry",condition="true",job_name=~"foundry-repo-reconcile(-scheduled-[0-9]+)?"}) > 0
```

```promql
# measure=reconciler-job-completions datasource=prometheus panel=foundry-changelog/12
sum(increase(kube_job_status_succeeded{namespace="foundry",job_name=~"foundry-repo-reconcile(-scheduled-[0-9]+)?"}[24h]))
```

## Product metrics

Canonical Kimball definitions: [35_factory.sql](../runbooks/duckdb/evals/35_factory.sql) (`factory_squash_policy`, `factory_linear_history`, `factory_squash_summary`).

| Metric | Layer | Atomic Grain | Conformed Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `squash_policy_compliance_rate` | KS Foundry Product / Platform | 1 row per `(date_utc, repo)` | `dim_date`, `dim_org`, `dim_repo` | Share of active/enrolled repos with `allow_squash_merge=true`, `default_merge_style='squash'`, and `allow_merge_commits=false` |
| `repos_milestone_ff_ready` | KS Foundry Product | 1 row per `(date_utc, repo)` | `dim_date`, `dim_org`, `dim_repo` | Count of squash-compliant repos opted in to `allow_fast_forward_only_merge=true` for `milestone/*` promotion |
| `linear_history_rate` | Foundry Product | 1 row per `(repo, commit_sha)` | `dim_date`, `dim_org`, `dim_repo` | `1 - merge_commits / sampled_commits` on `main` over UTC half-open `[window_start, window_end)` (`parent_count > 1` counts merge commits) |

```sql
-- measure=squash-policy-compliance grain=date-repo macro=factory_squash_policy
SELECT date_utc, org, repo, enrolled, profile, squash_compliant, milestone_ff_ready
FROM factory_squash_policy('squash_policy.jsonl')
```

```sql
-- measure=linear-history-rate grain=org-repo macro=factory_linear_history
SELECT org, repo, sampled_commits, merge_commits, linear_history_rate
FROM factory_linear_history('commit_history.jsonl',
  TIMESTAMPTZ '2026-11-29 00:00:00+00', TIMESTAMPTZ '2026-12-30 00:00:00+00')
```

```sql
-- measure=ks-foundry-squash-kpi grain=org-enrolled macro=factory_squash_summary
SELECT * FROM factory_squash_summary('squash_policy.jsonl', 'commit_history.jsonl',
  TIMESTAMPTZ '2026-11-29 00:00:00+00', TIMESTAMPTZ '2026-12-30 00:00:00+00')
```
