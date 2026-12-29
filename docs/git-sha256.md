# Git SHA-256 Repositories (Known Limitation & Roadmap)

Foundry currently defaults to **SHA-1** Git repositories. Support for native **SHA-256** Git repositories (`--object-format=sha256`)—across repository reconciliation, release automation, and optional GitHub/Flux integrations—is planned for a future release once remaining upstream ecosystem blockers land in tagged releases.

## Current Status

| Layer | Status | Upstream Reference |
| --- | --- | --- |
| **Forgejo & Runner** | Supported for creation (`CreateRepoOption.object_format_name: "sha256"`, `forgejo-runner:13.0.0` `ProbeObjectFormat`); `/api/v1/repos/migrate` does not convert object format in flight | Forgejo 17+ |
| **GitHub Mirrors** | Public preview (`hash_algorithm: "sha256"` at creation only; immutable afterward; no in-place conversion) | GitHub REST API (`POST /repos` / `GET /hash-algorithm`) |
| **Git `compatObjectFormat`** | No wire-level push/fetch bridge yet (`git 2.56.0` still rejects fetching a SHA-1 remote into a `sha256` + `compatObjectFormat=sha1` repo) | Git hash-function transition |
| **Git LFS** | Ready — LFS pointers are already SHA-256 content-addressed (`oid sha256:...`); objects transfer via `git lfs fetch --all` → `git lfs push --all` | `git-lfs` |
| **Changelog / Releases (`git-cliff`)** | **Unblocked upstream, awaiting release** — `libgit2 v2.0.0` (Dec 19, 2026) and `git2 0.22.0` ([`rust-lang/git2-rs#1258`](https://github.com/rust-lang/git2-rs/issues/1258)) released; awaiting `git-cliff` bump from `git2 0.21` → `0.22` | [`orhun/git-cliff#1025`](https://github.com/orhun/git-cliff/issues/1025), [`#1659`](https://github.com/orhun/git-cliff/issues/1659) |
| **Nix Flakes (optional downstream)** | **Merged on `master`, awaiting release** — [`NixOS/nix#16997`](https://github.com/NixOS/nix/pull/16997) (closing `#9980`) merged for upcoming **Nix `2.37.0`**; `pkgs.fetchgit` / `nix-prefetch-git` still open | [`NixOS/nixpkgs#584087`](https://github.com/NixOS/nixpkgs/issues/584087), [`#567918`](https://github.com/NixOS/nixpkgs/issues/567918), [`NixOS/nix#6496`](https://github.com/NixOS/nix/issues/6496) |
| **Flux `source-controller` (optional K8s)** | **Longest pole** — awaiting `go-git v6.0.0` GA + `fluxcd/pkg/git` integration (`OCIRepository` already uses SHA-256 container digests independently) | [`fluxcd/source-controller#2085`](https://github.com/fluxcd/source-controller/issues/2085), [`go-git/go-git#1831`](https://github.com/go-git/go-git/issues/1831), [`#1863`](https://github.com/go-git/go-git/issues/1863) |
| **Actions Checkout** | Requires validation against pinned `data.forgejo.org/actions/checkout` and 64-hex `uses:` pins | [`actions/checkout#1843`](https://github.com/actions/checkout/issues/1843) |
| **`libgit2` (`compatObjectFormat`)** | Open if mixing `extensions.compatObjectFormat = sha1` with `libgit2` tools | [`libgit2/libgit2#7456`](https://github.com/libgit2/libgit2/issues/7456) |

## Planned Foundry Readiness Work

1. **Widen 40-hex commit SHA validators to 40 or 64 hex** (`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`):
   - `scripts/reconcile-repos.mjs` and `docs/runbooks/k8s/reconciler/files/reconcile-repos.mjs` (`FULL_COMMIT_SHA_RE`)
   - Downstream consumer schemas, lineage/ATIF parsers, and eval validators that assume 40-character SHAs
2. **Declarative creation option:** Support optional `object_format_name: "sha1" | "sha256"` in `reconcile-repos.mjs` (`CreateRepoOption`) for net-new SHA-256 repositories.
3. **Disposable end-to-end spike:** Validate `fast-export` → `fast-import` conversion, Forgejo 17 + `forgejo-runner:13.0.0`, 64-hex `uses:` pinning, LFS transfers, `require_signed_commits` cutover ordering, and outbound GitHub SHA-256 mirroring before migrating any production repository.

## Migrating Existing SHA-1 Repositories (Summary & Gotchas)

Because neither Forgejo nor GitHub supports in-place hash conversion, existing repositories migrate via **archive-and-recreate**:

1. **Freeze & archive:** Drain open PRs, rename `<owner>/<repo>` → `<owner>/<repo>-sha1`, and archive it (`archived: true`) to preserve PR diffs, historical URLs, and valid SHA-1 signatures.
2. **Convert locally:**
   ```bash
   git init --bare --initial-branch=main --object-format=sha256 dst-sha256.git
   git -C src-sha1.git fast-export --all \
     --signed-commits=strip --signed-tags=strip --mark-tags \
     --export-marks=sha1.marks \
     | git -C dst-sha256.git fast-import --export-marks=sha256.marks
   ```
   - **Strip historical signatures:** Copying SHA-1 `gpgsig` headers verbatim onto SHA-256 commits produces invalid (`BAD signature`) objects; keep original signatures verifiable in `<repo>-sha1` and land one SSH-signed cutover attestation commit on the new `main`.
   - **Verify tree parity:** Compare `git archive <ref>^{tree} | sha256sum` (not `git archive <ref>`, whose PAX header embeds the commit OID) plus `git fsck --full`.
   - **Preserve provenance:** Join `sha1.marks` and `sha256.marks` into `sha1-to-sha256.tsv` in object storage alongside the archived `<repo>-sha1` repo so historical ATIF traces, evals, and release pointers remain auditable.
3. **Recreate & push before enforcing signed commits:** Create the new repository with `object_format_name: "sha256"` (`auto_init: false`), push converted branches/tags and LFS objects **before** enabling `require_signed_commits: true` (otherwise the pre-receive hook rejects stripped historical commits), commit the signed cutover attestation, and then apply branch protections.
4. **Re-clone existing checkouts:** Existing SHA-1 clones and worktrees cannot fetch from the recreated SHA-256 remote and must be freshly cloned. If mirrored to GitHub, archive and rename the SHA-1 GitHub mirror before creating a fresh `hash_algorithm: "sha256"` mirror.

## Disposable compatibility experiment

Deferred pending the upstream releases above. Use synthetic history with a tag, a note and one LFS object. Keep production repositories out of the experiment.

1. Verify converted trees, refs, notes, LFS contents, object mapping and a signed cutover commit against the migration procedure.
2. In a disposable Forgejo repository, verify signing enforcement after import, a signed PR and the server merge signature.
3. Exercise checkout and a 64-character action pin. Record runner, Git and changelog tool versions and outcomes.
4. If a mirror is required, verify the disposable mirror format, tag and release workflow separately.
5. Run the [reconciler audit](runbooks/k8s/reconciler/README.md) and check commit and PR lookup with full object IDs. The [reconciler tests](../scripts/reconcile-repos.test.mjs) cover pin validation only.
6. Record evidence and blockers for each gate, retire the disposable resources and require a separate pilot decision. An untested gate stays open in the report.
