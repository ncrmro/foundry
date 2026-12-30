# Validate the RustFS vendor digest

Keep the Compose and Kubernetes image references aligned with the multi-platform
vendor index in the image manifest. No image was rebuilt or published locally.

Verified the amd64 and arm64 index entries, all 14 image references, both the
development overlay and the RustFS component render, and type checking.
All 13 browser scenarios passed against a fresh disposable Compose stack.
Production storage and upgrades of existing volumes were not tested.

## Observability

N/A

## Product metrics

N/A
