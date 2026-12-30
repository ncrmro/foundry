# Preserve closed reconciliation branches

A leftover delivery branch can carry obsolete workflows into a fresh proposal.
Create a replacement from the default branch commit and leave the old ref alone.
Recognize one open proposal on the same repository and base. Fail before writing
on ambiguous proposals or a branch creation collision.

Validation passed for 135 action tests and type checking. The new regression
uses a simulated Forgejo client. No live branches were reset or deleted.

## Observability

N/A

## Product metrics

N/A
