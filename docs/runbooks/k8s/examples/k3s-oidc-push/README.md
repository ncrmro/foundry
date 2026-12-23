# Generic K3s OIDC Push-to-Cluster Example

Reference Kubernetes manifests for [`USC-0016`](../../../usecases/USC-0016-k3s-oidc-push-deploy.md).

This example configures a generic K3s cluster to accept short-lived Forgejo Actions OIDC JWTs for namespace-scoped `kubectl apply` without storing any static `KUBECONFIG` secret in Forgejo.

## 1. Enable Forgejo OIDC on K3s (`kube-apiserver`)

Copy [`auth-config.example.yaml`](auth-config.example.yaml) to `/etc/rancher/k3s/oidc-auth-config.yaml`, replace `https://forgejo.example.com` and `k3s-deploy.example.com` with your Forgejo URL and cluster audience, and add to `/etc/rancher/k3s/config.yaml`:

```yaml
kube-apiserver-arg:
  - "authentication-config=/etc/rancher/k3s/oidc-auth-config.yaml"
```

Restart K3s (`systemctl restart k3s`).

> **Note:** `auth-config.example.yaml` is a host-level `kube-apiserver` config file, so it is intentionally excluded from `kustomization.yaml`.

## 2. Render & Apply Namespace + Least-Privilege RBAC

Update the `RoleBinding` subject in [`rbac.yaml`](rbac.yaml) from `example-org/example-app` to your repository, then render and apply:

```bash
kubectl kustomize docs/runbooks/k8s/examples/k3s-oidc-push
kubectl apply -k docs/runbooks/k8s/examples/k3s-oidc-push
```

## 3. Run the Workflow

See [`docs/runbooks/k8s/base/files/k3s-oidc-deploy.yaml`](../../base/files/k3s-oidc-deploy.yaml) (test locally offline with `pnpm act:k3s-oidc-deploy`).
