# Use Case: Cross-Repo Forgejo Release Asset Pins (`LFS → Release → Product`)

Shows how an upstream repository (`workshop`) publishes a Git LFS-tracked render as an immutable **Forgejo Release asset** (`WSA-0043-v1.2.0/hero.png`), and how downstream `marketing` and `product` repos pin it by URL + `sha256` in [`sources.yaml`](sources.yaml) without submodules, custom pointer manifests, or binary duplication.

- **Workflow (DAG):** [`workflow.yaml`](workflow.yaml) — fetches a pinned Forgejo Release asset, verifies its `sha256`, and prepares the `CODEOWNERS`-gated pin update for `product`.
- **Pinned release reference:** [`sources.yaml`](sources.yaml)
- **Use-case contract:** [`USC-0018`](../../../docs/usecases/USC-0018-product-asset-pointer-release-pin.md)
