# Preserve concurrent governance regression coverage

Resolve the test conflict with the current reconciler by retaining both
the approval guard tests and the newer CODEOWNERS and workflow cases.
All 47 reconciler tests passed locally. No live rules changed.

## Observability

No runtime change in this integration. Existing dashboard foundry-observability-v1.

## Product metrics

N/A
