# Sovereign Cosign OCI Signing (OpenBao Transit KMS)

Foundry signs first-party container images and Flux OCI release artifacts
**exclusively inside private Foundry** using OpenBao Transit KMS and short-lived
Forgejo OIDC JWTs. Private signing keys never leave OpenBao, no static signing
secrets exist in Forgejo or GitHub, and verification is completely offline
(`--tlog-upload=false` — zero Rekor transparency log dependency).

## Architecture & Trust Flow

```text
Forgejo Actions job (enable-openid-connect: true)
  │
  ├─ 1. Request short-lived OIDC JWT (aud=openbao-foundry-*-oci-sign)
  │
  ├─ 2. POST ${OPENBAO_ADDR}/v1/auth/jwt-forgejo/login
  │       → short-lived OpenBao token (2m TTL, transit/sign only)
  │
  ├─ 3. cosign sign --yes --tlog-upload=false \
  │       --key hashivault://foundry-oci-signer "$DIGEST"
  │       (attaches OCI .sig artifact in private Foundry registry)
  │
  ├─ 4. [Public releases] cosign copy <foundry-ref>@<digest> <ghcr-ref>:<tag>
  │       (copies artifact + signature outbound to GHCR without re-signing)
  │
  └─ 5. Downstream Flux OCIRepository verifies against
        Secret/flux-system:keystone-oci-cosign-pub (offline ECDSA P-256)
```

## 1. OpenBao Transit KMS Key

The root signing key is provisioned in OpenBao Transit:

| Property | Value |
| --- | --- |
| Mount & Key | `transit/keys/foundry-oci-signer` |
| Cosign URI | `hashivault://foundry-oci-signer` |
| Key Type | `ecdsa-p256` |
| Exportable | `false` (`exportable=false`, `allow_plaintext_backup=false`, `derived=false`) |
| Transparency Log | Disabled (`--tlog-upload=false`) |

All signing policies grant **only** `read` on `transit/keys/foundry-oci-signer`
and `update` on `transit/sign/foundry-oci-signer` (and
`transit/sign/foundry-oci-signer/*`). CI roles cannot rotate, export, or delete
the key.

## 2. Forgejo OIDC JWT Exchange Roles

Signing jobs declare `enable-openid-connect: true` and exchange their Forgejo
OIDC JWT at `${OPENBAO_ADDR}/v1/auth/jwt-forgejo/login`. Each publishing
repository is bound to a dedicated JWT role and audience:

| OpenBao Role (`auth/jwt-forgejo/role/*`) | OIDC Audience (`aud`) | Bound Repository / Scope | Artifacts Signed |
| --- | --- | --- | --- |
| `foundry-oci-sign` | `openbao-foundry-oci-sign` | `ncrmro/foundry` | First-party runner/job containers (`containers/forgejo-job`, `containers/forgejo-runner-k8s-pilot`) |
| `foundry-services-oci-sign` | `openbao-foundry-services-oci-sign` | `ks/services` | Signed Flux OCI service manifests (`flux/services`) |
| `foundry-data-lake-oci-sign` | `openbao-foundry-data-lake-oci-sign` | Data lake pipelines | Signed data-lake OCI images and artifacts |

### Minimal Workflow Signing Step

```yaml
- name: Sign published image digest with OpenBao Transit KMS
  if: ${{ vars.OPENBAO_ADDR != '' }}
  env:
    OPENBAO_ADDR: ${{ vars.OPENBAO_ADDR }}
    DIGEST: ${{ steps.push.outputs.digest }}
  run: |
    set -euo pipefail
    oidc_url="$(node -e 'const u = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL); u.searchParams.set("audience", "openbao-foundry-oci-sign"); process.stdout.write(u.toString());')"
    oidc_jwt="$(curl --fail --silent --show-error --max-time 20 \
      --header "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
      "$oidc_url" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!d.value) process.exit(1); process.stdout.write(d.value);')"

    bao_token="$(curl --fail --silent --show-error --max-time 20 \
      --request POST --header "Content-Type: application/json" \
      --data "$(node -e 'process.stdout.write(JSON.stringify({role:"foundry-oci-sign",jwt:process.argv[1]}))' "$oidc_jwt")" \
      "${OPENBAO_ADDR%/}/v1/auth/jwt-forgejo/login" \
      | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!d.auth?.client_token) process.exit(1); process.stdout.write(d.auth.client_token);')"
    echo "::add-mask::${bao_token}"

    export VAULT_ADDR="${OPENBAO_ADDR%/}"
    export VAULT_TOKEN="${bao_token}"
    cosign sign --yes --tlog-upload=false --key hashivault://foundry-oci-signer "$DIGEST"
```

## 3. Outbound GHCR Mirroring (`cosign copy`)

Public release artifacts (such as `oci://ghcr.io/keystone-systems/flux/services`)
are built and signed inside private Foundry first, then copied outbound to GHCR
with `cosign copy`:

```bash
cosign copy \
  "git.ncrmro.com/ks/flux/services@${DIGEST}" \
  "ghcr.io/keystone-systems/flux/services:${TAG}"
```

`cosign copy` preserves the exact manifest digest and transfers both the OCI
artifact and its `.sig` signature layer atomically. GitHub Actions never holds
signing credentials and is never trusted to sign releases.

## 4. Downstream Flux `OCIRepository` Verification

Consuming clusters verify OCI artifacts offline against the pinned ECDSA P-256
public key stored in `Secret/flux-system:keystone-oci-cosign-pub` (key
`cosign.pub`), enforced by Kubernetes CEL `ValidatingAdmissionPolicy`:

```yaml
spec:
  verify:
    provider: cosign
    secretRef:
      name: keystone-oci-cosign-pub
```

How `Secret/flux-system:keystone-oci-cosign-pub` is provisioned depends on the
cluster profile:

- **Operator Fleets (OpenBao-hosted):** Automated via External Secrets Operator
  (ESO), syncing `cosign.pub` from OpenBao KV v2 at `platform/flux-oci-cosign`
  into `Secret/flux-system:keystone-oci-cosign-pub`.
- **Single-Node NAS Appliances:** Baked offline into the cluster image/seed
  (zero OpenBao, zero private Foundry access, and zero Rekor/GitHub trust
  required at runtime).

## 5. Key Export & Rotation

Export the current public key from OpenBao Transit using a short-lived human
admin token:

```bash
VAULT_ADDR="https://openbao.<domain>" \
VAULT_TOKEN="<short-lived-admin-token>" \
cosign public-key --key hashivault://foundry-oci-signer > /tmp/cosign.pub
```

To rotate without breaking in-flight reconciliations:

1. Run `bao write -f transit/keys/foundry-oci-signer/rotate`.
2. Publish a dual-key `cosign.pub` (previous + new public key) to OpenBao
   `platform/flux-oci-cosign` (propagated by ESO to Operator Fleets) and into
   the next NAS appliance release.
3. Once all active releases are signed with the new key version, prune the old
   public key.
