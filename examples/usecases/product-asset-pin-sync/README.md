# Use Case: Product Asset Pointer & Release Pin Sync (`latest.json` → `product`)

Demonstrates the two-layer asset-linking pattern for design-partner pilots (for example, a hardware pilot PRD and release sheet in `product` tracking live `workshop` renders, `marketing` landing pages, and `evals` calibration reports without ever copying binaries across repos):

1. **Live Bookmark (`pages/<owner>/<repo>/<ID>/latest.json`):** Each downstream publish writes a schema-validated [`latest.json`](latest.json) (`foundry-asset-pointer-v1`) alongside its canonical preview URL so design partners always see the latest approved revision at one stable link.
2. **Immutable Release Pin (`product/releases/.../release.md`):** On a new release tag (`WSA-0043-v1.2.0` or `MKT-0045-v1.0.0`), [`workflow.yaml`](workflow.yaml) emits `latest.json` and opens a `CODEOWNERS`-gated pin-update PR in `product` recording the exact `version_tag`, `commit_sha`, and `asset_sha256`.

## Files

- **JSON Schema:** [`config/asset-pointer.schema.json`](../../../config/asset-pointer.schema.json)
- **Workflow (DAG):** [`workflow.yaml`](workflow.yaml)
- **Example pointer manifest:** [`latest.json`](latest.json)

## Validate

```bash
pnpm validate:asset-pointer
```
