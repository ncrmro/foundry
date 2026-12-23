# USC-0012: Issue-Anchored Monotonic Artifact IDs

Every engineering team already relies on three proven conventions:

1. **Forge issue & PR numbers (`#42`):** GitHub and Forgejo assign every issue and pull request from a single, strictly monotonic per-repository integer sequence.
2. **Jira-style typed IDs (`PROJ-1234`, `ENG-0042`):** Short uppercase prefixes make an identifier's domain and artifact type obvious at a glance.
3. **Conventional commits (`feat(WSA-0043): ...`, `Refs #43`, `Closes #42`):** Scoped commit subjects and issue trailers tie code changes, reviews, releases, and artifacts together in plain Git history.

Foundry combines these three patterns into one zero-coordination convention: **`<PREFIX>-NNNN`**, where `NNNN` is the zero-padded Forgejo issue (or PR) number from the owning repository.

## Trigger & Flow

1. **Mint via Forgejo issue or PR:** Opening an issue in a repository atomically reserves the next integer (`#42`, `#43`, …). No central counter file, spreadsheet, or lock service is needed, and parallel branches never collide on the next ID.
2. **Attach a typed prefix:** Pair the zero-padded integer with the repository's artifact prefix (`0042`, expanding naturally past `9999`) so file trees, S3 keys, and SQL results sort lexically.
3. **Share one sequence across multiple prefixes in a repo:** Because all issues and PRs in a repository draw from the same monotonic counter, one repository can publish multiple distinct artifact types without ever colliding. For example, in `workshop`:
   - Issue `#42` (a COTS component request) mints **`WCT-0042`**.
   - Issue `#43` (a custom mechanical assembly) mints **`WSA-0043`**.
   - Non-contiguous numbers within a single prefix are expected—uniqueness is guaranteed by the forge counter, not by manual renumbering.

## Per-Repository Prefix Map

Each repository owns its own counter and one or more typed prefixes:

| Repository  | Prefix(es)     | Artifact Type                                      | Example IDs            |
| ----------- | -------------- | -------------------------------------------------- | ---------------------- |
| `foundry`   | `USC-`         | Reference use-case specifications                  | `USC-0012`             |
| `research`  | `RQ-`          | Research questions & evidence bundles              | `RQ-0018`              |
| `wiki`      | `WK-`          | Canonical knowledge-base & ontology entries        | `WK-0104`              |
| `product`   | `PRD-`         | Product requirements & feature specifications      | `PRD-0027`             |
| `workshop`  | `WSA-`, `WCT-` | Hardware assemblies (`WSA-`) & COTS parts (`WCT-`) | `WCT-0042`, `WSA-0043` |
| `evals`     | `EV-`          | Benchmark suites, rubrics & evaluation runs        | `EV-0055`              |
| `marketing` | `MKT-`         | Campaign briefs, launches & creative deliverables  | `MKT-0019`             |
| `website`   | `WEB-`         | Site releases, landing pages & content drops       | `WEB-0031`             |

## End-to-End Artifact Mapping

Using the same `<PREFIX>-NNNN` token from issue creation through analytics eliminates translation tables between tools:

- **Git paths & conventional commits:** Directories and commit scopes embed the ID directly (`library/WCT-0042-m3-insert/`, `projects/WSA-0043-enclosure/`):
  ```text
  feat(WCT-0042): model M3 heat-set brass insert (Closes #42)
  feat(WSA-0043): mount enclosure lid with WCT-0042 bosses (Refs #42, Closes #43)
  ```
- **Immutable Git LFS & Forgejo Release Assets:** Heavy binaries (STEP/STL meshes, rendered media, datasets) are published once under tagged releases—such as `releases/download/WSA-0043-v1.0.0/assembly.step`—or tracked in Git LFS, then referenced by immutable URL and digest from downstream repositories instead of duplicating binaries across Git histories.
- **Static preview pages & OIDC write scoping:** Forgejo Actions publishes rendered HTML/PNG previews to the single RustFS `foundry` bucket at two predictable paths:
  - `pages/<owner>/<repo>/<PREFIX>-NNNN/` — latest preview for a specific artifact.
  - `pages/<owner>/<repo>/runs/<run_id>/` — immutable per-run snapshot.
  Per-repository OIDC claims scope credentials to `pages/<owner>/<repo>/*`, preventing any workflow from overwriting another repository's artifacts.
- **Direct DuckDB `httpfs` analytics:** Because `ATIF-v1.8` traces (`atif*.json`) are stored uncompressed in RustFS under those same prefixes, DuckDB queries them directly over S3 with zero ETL or decompression flags:
  ```sql
  SELECT artifact_id, status, duration_ms
  FROM read_json_auto('s3://foundry/pages/*/*/EV-*/atif*.json')
  ORDER BY artifact_id;
  ```

## Operational Value

- **Zero coordination overhead:** Forgejo's native issue/PR sequence eliminates manual numbering conflicts across parallel contributors and agents.
- **Single join key everywhere:** One readable token (`WSA-0043`) links Forgejo issues, `git log` history, immutable release assets, RustFS preview URLs, and DuckDB SQL queries.
- **Clear security boundaries:** Prefixing object keys with `<owner>/<repo>/<PREFIX>-NNNN/` aligns human navigation directly with per-repo OIDC write policies.
- **No external tracker required:** Teams get Jira-style typed traceability using only Forgejo, Git, RustFS, and DuckDB.
