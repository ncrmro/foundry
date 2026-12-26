# Standalone Foundry Repo Reconciler Base (Flux / Kustomize)

Reference Kustomize base that packages **only** `reconcile-repos.mjs`, an instant-on-deploy `Job` (`foundry-repo-reconcile`), and a scheduled drift-healing `CronJob` (`foundry-repo-reconcile-scheduled`) — without pulling in the Forgejo `StatefulSet`.

## 1. Start Read-Only (`--mode audit`)

Before deploying mutating cluster jobs, run a read-only drift audit locally against your Forgejo instance and `repos.yaml`:

```bash
FORGEJO_URL="https://git.example.com" \
FORGEJO_TOKEN="<forgejo-token>" \
node scripts/reconcile-repos.mjs --spec docs/runbooks/k8s/reconciler/repos.example.yaml --mode audit
```

Exit codes: `0` (in sync), `2` (drift detected), `1` (error).

## 2. Cluster Prerequisites & Mutation Behavior

The supplied Kubernetes `Job` (`foundry-repo-reconcile`) and `CronJob` (`foundry-repo-reconcile-scheduled`) run in **mutating `--mode reconcile`** (they create missing repositories and reconcile declared settings, branch/tag protections, labels, and Actions variables). Workflow file edits (`workflow_concurrency` and `pinned_workflows`) remain **audit-only by default** (`reconcile_workflow_files: false` in `repos.example.yaml`) until you explicitly set `reconcile_workflow_files: true`.

Required runtime inputs in the target namespace:

- **`FORGEJO_URL`** — defaults to `http://foundry-forgejo:3000` in the base manifests; patch the env var in your overlay if Forgejo runs at another URL.
- **`Secret/foundry-secrets` (key `FORGEJO_TOKEN`)** — Forgejo API token with permission to read (audit) or manage (reconcile) the declared repositories.

## 3. Cohesive Flux Overlay Example

Keep your cluster's `repos.yaml` and Kustomize overlay in your cluster Git repository, and point a single Flux `GitRepository` + `Kustomization` pair at that overlay directory:

1. In your cluster repo at `clusters/prod/foundry-reconciler/kustomization.yaml`, reference this base, replace `foundry-repos-spec` with your own `repos.yaml`, and patch `FORGEJO_URL` if needed:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - https://git.example.com/<owner>/foundry.git//docs/runbooks/k8s/reconciler?ref=main
configMapGenerator:
  - name: foundry-repos-spec
    behavior: replace
    files:
      - repos.yaml=repos.yaml
```

2. Point Flux at your cluster repository and overlay path (`spec.force: true` recreates `Job/foundry-repo-reconcile` whenever the hashed `foundry-reconciler-script` or `foundry-repos-spec` ConfigMap changes):

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: cluster-config
  namespace: flux-system
spec:
  interval: 2m
  url: https://git.example.com/<owner>/<cluster-repo>.git
  ref:
    branch: main
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: foundry-reconciler
  namespace: flux-system
spec:
  interval: 10m
  force: true
  sourceRef:
    kind: GitRepository
    name: cluster-config
  path: ./clusters/prod/foundry-reconciler
  targetNamespace: foundry
  prune: true
```

## Supported Workflow Governance Policies

In `repos.yaml` (`defaults`, `profiles.<name>`, or per-repo entries):

- **`allowed_workflows` / `extra_allowed_workflows`:** Allowlist workflow filenames (exact stems or `cron-*` globs) under `.forgejo/workflows/`.
- **`workflow_concurrency`:** Enforce top-level `concurrency:` blocks on matching workflows (use `false` to opt a specific repo out).
- **`pinned_workflows`:** Audit or pin `uses: <target>@<ref>` references across `.forgejo/workflows/*.{yaml,yml}` to strict 40-character lowercase hex commit SHAs for both reusable workflows (`jobs.<id>.uses: <owner>/<repo>/.forgejo/workflows/<workflow>.yaml@<40-hex-sha>`) and composite actions (`steps[].uses: <owner>/<repo>/<action>@<40-hex-sha>`). (Widening to 40- or 64-character hex pins for SHA-256 Git repositories is planned; see [`docs/git-sha256.md`](../../../git-sha256.md).) Bare `<owner>/<repo>` pin keys match bare local references and hostnames explicitly trusted via `FORGEJO_URL` or `trusted_workflow_hosts`; unrelated external hostnames and `uses:` strings inside multiline YAML block scalars (`run: |`, `run: >-`, etc.) are never rewritten. Set an entry to `false` on a repo to opt out of a default pin. Keep `reconcile_workflow_files: false` for audit-only warnings, or set `reconcile_workflow_files: true` to auto-remediate workflow drift.
