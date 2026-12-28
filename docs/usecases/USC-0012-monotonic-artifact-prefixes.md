# USC-0012: Issue-Anchored Monotonic Artifact IDs

Give every durable artifact (a document, a CAD assembly, an eval, a campaign) a short, permanent ID by opening an issue and putting a typed prefix in front of its number: issue `#43` becomes `WSA-0043`. There is no ID registry or custom allocator.

## Three patterns you already know

| Habit | Example | What it contributes |
| --- | --- | --- |
| GitHub / Forgejo issue numbers | `#42` | Issues and pull requests share one increasing integer sequence per repo |
| Jira-style typed ticket IDs | `PROJ-1234`, `ENG-0042` | Short, scannable, memorable name that carries an artifact type |
| Conventional Commits & trailers | `feat(WSA-0043): ...`, `Refs #43`, `Closes #42` | Permanent link from plain Git history back to the work |

Combined, they give one rule:

```text
<PREFIX>-NNNN  =  artifact type  +  zero-padded issue number
WSA-0043       =  workshop assembly, tracked in issue #43
```

The forge allocates the number when the issue opens, so parallel branches, people, and agents never race for "the next ID".

## Many prefixes, one sequence

A repository can use several prefixes because they all share its issue/PR counter. In `workshop`, `WCT-` marks commercial off-the-shelf (COTS) parts and `WSA-` marks assemblies:

| Forge number | What it is | Artifact ID |
| --- | --- | --- |
| `#42` | Issue: add a linear bearing to the parts library | `WCT-0042` |
| `#43` | Issue: design a camera slider using that bearing | `WSA-0043` |
| `#44` | PR: add the bearing model (`Closes #42`) | none |
| `#45` | Issue: design a wall bracket | `WSA-0045` |

`WCT-0043` and `WSA-0042` are never issued: each number belongs to one issue, and each issue names at most one artifact. Implementing PRs mint no ID. Gaps such as `0044` are normal—IDs increase monotonically, but they are not consecutive.

## Prefixes by repository

| Repository | Prefix | Artifact | Example |
| --- | --- | --- | --- |
| `wiki` | `WIK-` | Concept or reference entry | `WIK-0018` |
| `product` | `PRD-` | Product requirements document | `PRD-0027` |
| `marketing` | `MKT-` | Campaign or launch brief | `MKT-0031` |
| `workshop` | `WCT-` | COTS part | `WCT-0042` |
| `workshop` | `WSA-` | Assembly | `WSA-0043` |
| `website` | `WEB-` | Page or post | `WEB-0056` |
| `research` | `RQ-` | Research question | `RQ-0012` |
| `evals` | `EV-` | Evaluation | `EV-0064` |
| `foundry` | `USC-` | Use case | `USC-0012` |

Prefixes other than `USC-`, `WSA-`, and `WCT-` are suggestions; list the ones you choose once in each repo's `README.md`. Distinct prefixes keep short IDs unambiguous across repos; if two repos share a prefix, qualify with `<owner>/<repo>` (e.g., `org/workshop` `WSA-0043`).

Foundry's `USC-` series uses the same format but takes the next number in its documentation index, so `USC-0012` does not imply issue `#12`. A repo with an existing hand-numbered series can keep it, or perform a one-time cutover to issue-anchored numbering only after confirming its next issue number is strictly above the highest ID in use.

## Flow

1. **Open an issue** and note its number, for example `#43`.
2. **Derive the ID** with `printf 'WSA-%04d\n' 43` (minimum width 4; `#12345` becomes `WSA-12345`).
3. **Create the path and commit** using the ID:

   ```text
   library/WCT-0042-linear-bearing/
   projects/WSA-0043-camera-slider/

   feat(WSA-0043): add camera slider assembly

   Uses WCT-0042 for the carriage bearing.
   Refs #43
   ```

4. **Merge with `Closes #43`** when the artifact is complete. Later revisions keep the same ID.

Keep `#43` alongside the typed ID: forges auto-link `#43`, while `WSA-0043` is what people read and search (`git log --grep='WSA-0043'` works in any clone of the repo).

## Where the ID goes

| Surface | Location | Lifetime |
| --- | --- | --- |
| Git source | `projects/WSA-0043-<slug>/` or `library/WCT-0042-<slug>/` | Versioned |
| Large source files | Git LFS objects, addressed by SHA-256 | Immutable per object |
| Release assets | `releases/download/WSA-0043-v1.0.0/<file>` | Immutable by convention |
| Artifact preview | `pages/<owner>/<repo>/WSA-0043/` | Updated in place |

- **Reference binaries instead of copying them.** Downstream documents or web pages link to the `WSA-0043-v1.0.0` release asset and record its `sha256`. Publish fixes as `WSA-0043-v1.0.1`; never replace a published asset.
- **Scope writes by repository.** A workflow exchanges its OIDC identity for short-lived credentials limited to `pages/<owner>/<repo>/*` (covering both artifact previews and per-run evidence under `pages/<owner>/<repo>/runs/<run_id>/`). A `workshop` job cannot write to another repo's pages—the ID is a name, not a permission.

## Query by ID

Use one minimal, accept-wide regex across local files, RustFS paths, and free-text logs, then restrict declaratively in SQL:

```regex
\b[A-Z]{2,5}-[0-9]{1,6}\b
```

- **Accept wide, return restricted:** join `split_part(id, '-', 1)` against a registered prefix table so noise like `GPT-5`, `SHA-256`, or `ISO-8601` is excluded without growing the regex.
- **Widened digit width (`1–6`):** zero-pad short legacy IDs (`< 4` digits, e.g. `MAIN-14`, `MKT-21`) to 4 digits (`CASE WHEN len(num) < 4 THEN lpad(num, 4, '0') ELSE num END`) while preserving 5–6 digit IDs (`MAIN-10249`) verbatim.

`ATIF-v1.8` traces are stored uncompressed in the single RustFS bucket, `foundry`. With `httpfs` and S3 credentials configured, DuckDB recovers both repository and artifact ID in a single pass:

```sql
SELECT
  regexp_extract(filename, 'pages/([^/]+/[^/]+)/', 1) AS repo,
  regexp_extract(filename, '/([A-Z]{2,5}-[0-9]{1,6})/', 1) AS artifact_id,
  count(*) AS traces
FROM read_json_auto(
  's3://foundry/pages/**/atif*.json',
  filename = true, union_by_name = true
)
WHERE regexp_matches(filename, '/[A-Z]{2,5}-[0-9]{1,6}/')
GROUP BY repo, artifact_id
ORDER BY repo, artifact_id;
```

Traces under `pages/<owner>/<repo>/runs/<run_id>/` have no artifact ID in their path; attribute them by recording `extra.artifact_id` inside the trace or linking from the artifact preview page.

## Rules that keep IDs stable

- **One issue, one artifact.** If the work splits, open another issue.
- **Never renumber or reuse.** Mark retired artifacts as superseded and link to the replacement.
- **Keep the ID when titles change.** Slugs can change; `WSA-0043` cannot.
- **Preserve IDs across moves.** Transferring an issue may assign a new number; keep the original artifact ID and link both issues.

## Operational Value

Given any single issue, commit, release asset, preview page, or trace carrying the ID, every other artifact is one plain search away. A new repository joins simply by listing its prefix in `README.md`—with nothing to install or register centrally.
