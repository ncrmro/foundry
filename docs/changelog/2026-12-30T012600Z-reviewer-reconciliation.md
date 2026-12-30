# Verify reviewer grants and retain partial reconciliation evidence

[FR-028 through FR-030 and SC-015](../../SPEC.md#requirements-mandatory) cover
least-privilege repair, segmented branch paths, failure isolation and review
routing. Verify required unit permissions, including pull access, and team writes against Forgejo before recording them. Preserve
completed actions on a later delivery failure so operators can distinguish a
missing grant from a failed policy PR. A failed repository still fails the run.

**Observability** — Compare the running script and policy revision with the
desired revision before retrying. A paused deployment controller does not
stop an existing scheduler. Inspect the per-repository actions and error fields
alongside [foundry-observability-v1](../runbooks/grafana/foundry-observability-dashboard.json).
No new series or alerts.

**Product metrics** — N/A. An assignment or workflow success is not review evidence.

Keep existing caller events and ownership intact during the workflow filename
migration. Managed CODEOWNERS rules supersede inherited seeds so a second
owner file cannot shadow them. Verify the new review actor before changing
the default route. The deployment owner must verify workflow protection.
