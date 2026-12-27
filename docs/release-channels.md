# Release Channels & Immutable SHA-256 Pins

Foundry separates **moving release channels** (human-friendly discovery and progressive promotion) from **immutable cryptographic pins** (deterministic, auditable execution across Flux OCI manifests, Forgejo Releases, and downstream Actions workflows).

> **Core Rule:** Discover and promote by channel (`alpha`, `nightly`, `beta`, `rc`, `latest`); deploy and execute by immutable digest (`@sha256:<64-hex>`) or 40-character Git commit SHA.

## 1. Moving Release Channels

Every publishable Foundry artifact—container images, Flux OCI bundles, Forgejo Releases, and reusable Actions—maps onto five moving channels:

| Channel | Stability | Typical Trigger | Mutable? | Intended Consumers |
| --- | --- | --- | --- | --- |
| `alpha` | Rolling tip of `main` | Every verified push to `main` | Yes (re-tagged on push) | Local dev, ephemeral sandboxes, fast smoke loops |
| `nightly` | Daily verified snapshot | Scheduled daily cron after full BOM + eval check | Yes (re-tagged daily) | Overnight model/skill eval matrices, soak environments |
| `beta` | Feature-complete prerelease | SemVer prerelease (`vX.Y.Z-beta.N`) | Channel moves; `vX.Y.Z-beta.N` is immutable | Design partners, pre-production integration clusters |
| `rc` | Release candidate | SemVer prerelease (`vX.Y.Z-rc.N`) | Channel moves; `vX.Y.Z-rc.N` is immutable | Production canary and pre-cutover verification |
| `latest` | Latest human-approved stable | Human-merged `release/next` → `vX.Y.Z` | Channel moves; `vX.Y.Z` is immutable | Discovery for stable upgrades (pin `vX.Y.Z` + digest in prod) |

### Retag, Never Rebuild

When promoting a verified build across channels (`sha-<12>` → `alpha` → `nightly` → `beta` → `rc` → `vX.Y.Z` / `latest`), **resolve one immutable digest once and retag that exact digest** instead of rebuilding:

```bash
# Resolve the immutable multi-arch manifest digest from a tested commit tag
DIGEST="$(crane digest registry.example.com/org/foundry-job:sha-0123456789ab)"

# Promote the exact same digest across channels without rebuilding
crane tag "registry.example.com/org/foundry-job@${DIGEST}" rc
crane tag "registry.example.com/org/foundry-job@${DIGEST}" v1.4.0
crane tag "registry.example.com/org/foundry-job@${DIGEST}" latest
```

Every container image reference in `compose/`, `docs/runbooks/k8s/`, and `examples/` MUST remain pinned to a multi-arch `@sha256:` digest registered in [`config/images.json`](../config/images.json) and enforced by `pnpm images:check` ([`USC-0011`](usecases/USC-0011-retag-image-bom-attestation.md)).

## 2. Flux OCI Manifests (`OCIRepository` & Kustomize)

Use moving channels only in non-production overlays where continuous drift tracking is desired, and pin immutable `sha256` digests in production overlays:

### Dev / Staging Overlay (Tracks Moving `alpha` Channel)

```yaml
apiVersion: source.toolkit.fluxcd.io/v1beta2
kind: OCIRepository
metadata:
  name: foundry-manifests
  namespace: foundry-system
spec:
  interval: 5m
  url: oci://registry.example.com/org/foundry-manifests
  ref:
    tag: alpha
```

### Production Overlay (Pinned to Immutable `sha256` Digest)

```yaml
apiVersion: source.toolkit.fluxcd.io/v1beta2
kind: OCIRepository
metadata:
  name: foundry-manifests
  namespace: foundry-system
spec:
  interval: 10m
  url: oci://registry.example.com/org/foundry-manifests
  ref:
    digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  verify:
    provider: cosign
    secretRef:
      name: foundry-cosign-pub
```

**Rollback:** Revert the single `digest:` line in Git via PR. Because the previous OCI manifest digest is immutable in the registry, Flux restores the exact prior state with zero rebuilds.

## 3. Forgejo Releases (`LFS → Release → Product`, `USC-0018`)

Cross-repo assets (`workshop` CAD/renders → `marketing` previews → `product` releases) follow the same two-layer rule documented in [`USC-0018`](usecases/USC-0018-product-asset-pointer-release-pin.md):

- **Channel discovery URLs (mutable, never committed to production manifests):**
  - `/<owner>/<repo>/releases/download/alpha/<asset>`
  - `/<owner>/<repo>/releases/download/nightly/<asset>`
  - `/<owner>/<repo>/releases/latest/download/<asset>`
- **Immutable production pins (committed to `sources.yaml` and verified fail-closed):**
  - `/<owner>/<repo>/releases/download/<ID>-vX.Y.Z/<asset>` paired with a 64-character lowercase hex `sha256` digest.

```yaml
assets:
  - name: hero-render
    release_url: https://git.example.com/org/workshop/releases/download/WSA-0043-v1.2.0/hero.png
    sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
```

Protect moving channel tags (`alpha`, `nightly`, `beta`, `rc`, `latest`) and immutable release tags (`v*`, `*-v*`, `*-rev*`) declaratively through [`scripts/reconcile-repos.mjs`](../scripts/reconcile-repos.mjs) so only whitelisted maintainers and OIDC-bound release automation can create or move tags.

## 4. Downstream Actions References (`pinned_workflows`)

Reusable workflows and composite actions follow the exact same channel-vs-pin separation:

- **Prototyping / local `act` runs:** Moving branch or channel ref (`@main`, `@alpha`).
- **Production downstream repositories:** 40-character Git commit SHA pin with a trailing channel/version comment, reconciled declaratively via `pinned_workflows` in [`scripts/reconcile-repos.mjs`](../scripts/reconcile-repos.mjs):

```yaml
jobs:
  panel:
    # Forgejo 17 job-level workflow_call requires shorthand <owner>/<repo>/... (no https:// prefix)
    uses: org/foundry/.forgejo/workflows/map-reduce.yaml@0123456789abcdef0123456789abcdef01234567 # v1.4.0
    with:
      use_case: persona-review
      max_parallel: "3"
      data_boundary: public
```

Step-level actions use full pinned URLs:

```yaml
steps:
  - uses: https://data.forgejo.org/actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
  - uses: https://data.forgejo.org/forgejo/upload-artifact@16871d9e8cfcf27ff31822cac382bbb5450f1e1e # v4
```

## 5. Verification Gates

| Surface | Gate Command | What It Verifies |
| --- | --- | --- |
| Container image digests | `pnpm images:check` | Every image in `compose/`, `docs/runbooks/k8s/`, and `examples/` matches an immutable `@sha256:` `pinned_ref` in `config/images.json` |
| Forgejo Release asset pins | `pnpm validate:usecases` | Every `sources.yaml` pairs `/releases/download/<tag>/<file>` with a 64-hex `sha256` |
| Reusable workflow mirrors | `pnpm workflows:check` | `.forgejo/workflows/map-reduce.yaml` and `docs/runbooks/k8s/base/files/map-reduce.yaml` are regular files and byte-identical |
| Reconciler SHA pinning | `pnpm test:actions` | `reconcilePinnedWorkflowsContent` enforces 40-hex commit SHAs on reusable workflows and composite actions |

## 6. OpenBao OIDC Automerge, GitHub Mirroring & Flux Delivery

Foundry's own host-agnostic delivery pipeline connects Forgejo Actions, OpenBao OIDC (`auth/jwt-forgejo`, `token_ttl: 2m–5m`, zero static repo secrets), CODEOWNERS-gated automerge, GitHub mirroring, and Flux reconciliation. Each privileged workflow requires explicit administrator opt-in (`FOUNDRY_AUTOMERGE_ENABLED`, `FOUNDRY_RELEASE_ENABLED`, or `FOUNDRY_MIRROR_ENABLED`):

1. **OpenBao OIDC CODEOWNERS Automerge (`.forgejo/workflows/agents.yml`):** Exchanges a job-level Forgejo OIDC JWT (bound strictly to `refs/heads/main` and exact `workflow_ref`) for a non-admin Forgejo token, then enables native `merge_when_checks_succeed: true` with `head_commit_id` and `force_merge: false` (explicitly skipping `release/next`).
2. **Human-Gated Semantic Release (`.forgejo/workflows/release.yaml`):** Opens/updates `release/next` via `git-cliff`; when a human in `vars.RELEASE_HUMANS` merges `release/next`, creates the `vX.Y.Z` tag and Forgejo Release.
3. **Upstream GitHub Mirroring (`.forgejo/workflows/mirror-github.yaml`):** Mirrors only `refs/heads/main` and protected `refs/tags/v*` atomically to GitHub via OpenBao OIDC (`foundry-github-mirror`) and publishes the matching GitHub Release.
4. **Flux Automated Deployment:** Downstream cluster overlays consume Foundry via a namespace-scoped Flux `Kustomization` + least-privilege `foundry-reconciler` ServiceAccount (`prune: false`, zero `v1/Secret` or cluster-scoped RBAC).
