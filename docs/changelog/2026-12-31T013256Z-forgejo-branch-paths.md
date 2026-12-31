# Preserve slashes in Forgejo branch API paths

Build branch paths one segment at a time for issue preflight, preview cleanup,
and review artifact retrieval. This preserves slash-delimited branch names
through gateways that reject encoded slashes. The reconciler already uses
segment encoding. Its delivery regression now exercises a default branch with
a slash and reserved characters and checks that the contents API still receives
the full ref as an encoded query value.

## Observability

Track deployed reconciler job failures with the
[Foundry observability dashboard](../runbooks/grafana/foundry-observability-dashboard.json)
(`foundry-observability-v1`).

## Product metrics

N/A
