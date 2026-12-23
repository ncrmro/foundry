# Standalone Foundry Repo Reconciler Base (Flux / Kustomize)

Reference Kustomize base that packages **only** `reconcile-repos.mjs`, a mandatory instant-on-deploy `Job` (`foundry-repo-reconcile`), and a scheduled drift-healing `CronJob` (`foundry-repo-reconcile-scheduled`) — without pulling in the Forgejo `StatefulSet`.

## Watching `foundry` `main` (or SemVer tags) from a Downstream Cluster Repo

1. Add a Flux `GitRepository` pointing at your Foundry repository:

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: foundry
  namespace: flux-system
spec:
  interval: 2m
  url: https://git.example.com/org/foundry.git
  ref:
    branch: main # or semver: ">=0.1.0"
```

2. Point a Flux `Kustomization` (`force: true` so the `Job` recreates on every script or `repos.yaml` hash change) at an overlay in your cluster repo that references `docs/runbooks/k8s/reconciler` and replaces `foundry-repos-spec` with your own human-friendly `repos.yaml`:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - https://git.example.com/org/foundry.git//docs/runbooks/k8s/reconciler?ref=main
configMapGenerator:
  - name: foundry-repos-spec
    behavior: replace
    files:
      - repos.yaml=repos.yaml
```
