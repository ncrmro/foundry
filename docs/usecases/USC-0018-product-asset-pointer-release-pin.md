# USC-0018: Cross-Repo Forgejo Release Asset Pins (`LFS → Release → Product`)

Keep product PRDs, release checklists, and marketing campaigns stably pinned to upstream hardware renders (`workshop`) and deliverables (`marketing`) using **Forgejo Releases + SHA-256 digests**—without Git submodules, custom pointer servers, or copying binaries across repositories.

## Why Forgejo Releases (Not Submodules or Raw LFS Copies)

- **Git LFS pointers don't cross repo boundaries:** Forgejo scopes LFS authorization per repository, so copying an LFS pointer file into another repo breaks `git lfs pull`.
- **Git submodules are overkill for 2–3 renders:** Submodules force `--recurse-submodules` and pull the full upstream tree into every downstream CI job and clone.
- **Forgejo Releases already use RustFS underneath** and give you both:
  - **Immutable pin:** `/<owner>/<repo>/releases/download/<ID>-vX.Y.Z/<file>` + `sha256`
  - **Floating latest bookmark:** `/<owner>/<repo>/releases/latest/download/<file>`

## Trigger & Flow

1. **Upstream repo (`workshop`):** Keeps the source CAD and Blender studio render in Git LFS. Cutting a release tag (`WSA-0043-v1.2.0`) attaches the rendered asset (`hero.png`) and its `.sha256` checksum to the **Forgejo Release**.
2. **Downstream consumer (`marketing`):** Pins the exact release URL and `sha256` in `sources.yaml` (see [`examples/usecases/product-asset-pin-sync/sources.yaml`](../../examples/usecases/product-asset-pin-sync/sources.yaml)). Its CI downloads the release asset with a read-scoped Forgejo token, verifies the `sha256` digest, and builds the static `pages/` preview.
3. **Product release gate (`product`):** `PRD-NNNN` and `releases/<product>/release.md` link the live preview for design partners and pin the immutable release tags (`WSA-0043-v1.2.0`, `MKT-0045-v1.0.0`) via a `CODEOWNERS`-gated PR when a new tag is cut.

## Storage & Security Boundaries

- **Forgejo is the system of record:** Issues, PRs, `CODEOWNERS`, release tags, and `sha256` pins live in Git/Forgejo; RustFS serves strictly as Forgejo's transparent object backend plus live HTML previews (`pages/`) and DuckDB trace analytics.
- **Integrity verified on fetch:** Downstream CI checks `sha256sum` against the pinned digest before publishing; mismatched or missing assets fail closed.
- **No binary duplication:** Downstream repos commit only text references (`sources.yaml` / `release.md`).

## Reference Implementation & Verification

- **Use-Case Example:** [`examples/usecases/product-asset-pin-sync/`](../../examples/usecases/product-asset-pin-sync/README.md) (`workflow.yaml` + `sources.yaml`).
- **E2E Verification:** Validated and injected into Forgejo by [`e2e/tests/usecase-folders.spec.ts`](../../e2e/tests/usecase-folders.spec.ts).
