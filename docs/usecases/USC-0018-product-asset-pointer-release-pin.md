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

## Release Tag, Hotfix & Revision Convention (Declaratively Enforced)

Foundry's declarative repository reconciler ([`scripts/reconcile-repos.mjs`](../../scripts/reconcile-repos.mjs) + [`config/repos.json`](../../config/repos.json)) enforces both **branch protections** and **tag protections** at bootstrap and during scheduled drift audits (`repos-audit.yaml`):

| Surface | Pattern | Purpose & Examples | Policy |
| --- | --- | --- | --- |
| Default branch | `main` | Primary integration branch | `required_approvals >= 1`, merge whitelist, direct push limited to whitelisted maintainers |
| Release / revision branches | `release/*` | Stabilization & hardware revision backports (`release/v1.2`, `release/WSA-0043-rev2`) | `required_approvals >= 1`, merge whitelist, direct push limited to whitelisted maintainers |
| Hotfix branches | `hotfix/*` | Urgent production or hardware errata patches (`hotfix/v1.2.1`, `hotfix/WSA-0043-v1.2.1`) | `required_approvals >= 1`, maintainer push/merge whitelist for rapid patches & cherry-picks |
| SemVer & hotfix tags | `v*` | Repo-wide releases & hotfixes (`v1.2.0`, `v1.2.1`, `v1.2.0-hotfix.1`) | Tag protection: only whitelisted maintainers/release bots can create, move, or delete |
| Artifact-scoped release tags | `*-v*` | Issue-anchored drops (`WSA-0043-v1.2.0`, `WSA-0043-v1.2.0-rev2`, `MKT-0045-v1.0.0`) | Tag protection + `sha256` pin in `sources.yaml` (digest verification catches any unexpected change) |
| Standalone revision tags | `*-rev*` | Hardware/CAD/BOM revisions out of `workshop` (`WSA-0043-rev2`) | Tag protection: restricted to whitelisted maintainers/release bots |

### Granular Security Postures (`profiles`)

Different repositories have different security postures. [`config/repos.json`](../../config/repos.json) layers policies in three steps: **`defaults` → `profiles[repo.profile]` → `repo`** (unknown profile names fail closed):

| Posture (`profile`) | `apply_to_admins` | `protected_file_patterns` | `enable_status_check` (`status_check_contexts`) | `require_signed_commits` |
| --- | --- | --- | --- | --- |
| `knowledge` (`wiki`, `research`) | `false` | `CODEOWNERS` | `false` | `false` |
| `release` (org / release repos) | `true` (`main`, `release/*`), `false` (`hotfix/*`) | `CODEOWNERS;.forgejo/workflows/*;sources.yaml;releases/*` | `true` (`PR Policy Gate / conventional-commits (pull_request)`, `PR Policy Gate / release-pins (pull_request)`) + auto-seeds `pr-policy-gate.yaml` | `true` |

The reference PR gate workflow lives at [`docs/runbooks/k8s/base/files/pr-policy-gate.yaml`](../runbooks/k8s/base/files/pr-policy-gate.yaml) (`pnpm act:pr-policy-gate`).

### Signing Bot-Generated Commits (`require_signed_commits: true`)

Never copy a human's long-lived master GPG/SSH key into CI—that destroys human non-repudiation and turns CI compromise into human identity compromise. When `require_signed_commits: true` is active on `main`, `release/*`, or `hotfix/*`, choose one of four sound patterns:

1. **Dedicated Bot Signing Key (Recommended for Automation):** Issue an Ed25519 SSH signing key (`git config gpg.format ssh`) for `foundry-bot`, register its public key as a Verified Signing Key on the bot's Forgejo account, and inject the private key from OpenBao/Actions secrets. Forgejo marks bot commits `Verified` while keeping bot vs. human authorship distinct.
2. **Human-Approved Forgejo Merge Signing:** Bot opens an unsigned (or bot-signed) PR; a human reviews and approves (`required_approvals >= 1`), and Forgejo signs the merge/squash commit on `main` via `[repository.signing]` in `app.ini`.
3. **Scoped Short-Lived Delegated Key (YubiKey / OpenBao SSH CA):** If policy requires commits chained to a human authority, issue a short-lived, repo-scoped SSH certificate or dedicated GPG signing subkey (independently revocable from the hardware YubiKey master key).
4. **Local Human Re-Sign for High-Assurance Releases/Hotfixes:** Maintainer checks out the bot's PR branch, reviews the diff, and signs commits locally with a hardware key (`git rebase --exec 'git commit --amend --no-edit -S'`) before pushing/merging.

## Storage & Security Boundaries

- **Forgejo is the system of record:** Issues, PRs, `CODEOWNERS`, release tags, and `sha256` pins live in Git/Forgejo; RustFS serves strictly as Forgejo's transparent object backend plus live HTML previews (`pages/`) and DuckDB trace analytics.
- **Integrity verified on fetch:** Downstream CI checks `sha256sum` against the pinned digest before publishing; mismatched or missing assets fail closed.
- **No binary duplication:** Downstream repos commit only text references (`sources.yaml` / `release.md`).

## Release Channels (`alpha`, `nightly`, `beta`, `rc`, `latest`) & Immutable Pins

Foundry pairs five moving release channels (`alpha`, `nightly`, `beta`, `rc`, `latest`) for discovery and progressive promotion with immutable `sha256` / 40-hex commit SHA pins for execution across Flux `OCIRepository` manifests, Forgejo Releases (`LFS → Release → Product`), and downstream Actions (`pinned_workflows`). See [`docs/release-channels.md`](../release-channels.md) for the full channel stability matrix, `crane tag` single-digest promotion commands, and Flux/Actions pinning examples.

## Reference Implementation & Verification

- **Release Channel & Pinning Guide:** [`docs/release-channels.md`](../release-channels.md) (`alpha`, `nightly`, `beta`, `rc`, `latest` + immutable `sha256` / SHA pins).
- **Use-Case Example:** [`examples/usecases/product-asset-pin-sync/`](../../examples/usecases/product-asset-pin-sync/README.md) (`workflow.yaml` + `sources.yaml`).
- **E2E Verification:** Validated offline by `pnpm validate:usecases` ([`scripts/validate-usecases.mjs`](../../scripts/validate-usecases.mjs)) and live on Forgejo by [`e2e/tests/repo-governance.spec.ts`](../../e2e/tests/repo-governance.spec.ts).
