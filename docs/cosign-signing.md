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
| `foundry-oci-sign` | `openbao-foundry-oci-sign` | `ncrmro/foundry` | First-party runner/job/MCP containers (`containers/forgejo-job`, `containers/forgejo-runner-k8s-pilot`, `containers/gitea-mcp`) |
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

Consuming clusters verify OCI manifest artifacts offline against the pinned
ECDSA P-256 public key(s) stored in `Secret/flux-system:keystone-oci-cosign-pub`
(one `.pub` entry per Transit key version, e.g. `v1.pub`, `v2.pub` — Flux
`source-controller` parses one PEM block per `*.pub` Secret entry). Kubernetes
CEL `ValidatingAdmissionPolicy` enforces that every `OCIRepository` specifies:

```yaml
spec:
  verify:
    provider: cosign
    secretRef:
      name: keystone-oci-cosign-pub
```

Because public keys are not secrets, committing `Secret/flux-system:keystone-oci-cosign-pub`
directly next to `OCIRepository` manifests (and baking it offline into
single-node NAS appliances) eliminates OpenBao/ESO bootstrap ordering cycles
and makes trust-root rotations PR-reviewable. Operators who want automated
multi-version rotation can optionally sync `v<N>.pub` keys via External Secrets
Operator `dataFrom.extract`.

> **Key isolation:** `foundry-oci-signer` is reserved exclusively for Flux
> manifest publishers (`ks/services`, `ncrmro/data-lake`). Future container
> image signing (e.g. `containers/forgejo-job` once Kyverno / Policy Controller
> verifies image signatures in-cluster) MUST use a separate Transit key
> (`foundry-container-signer`) and a `workflow_ref`-pinned OIDC role.

## 5. Key Export & Rotation

Export the current public key from OpenBao Transit using a short-lived human
admin token:

```bash
BAO_ADDR="https://openbao.<domain>" \
bao read -format=json transit/keys/foundry-oci-signer | jq -r '.data.keys["1"].public_key'
```

To rotate without breaking in-flight reconciliations:

1. Run `bao write -f transit/keys/foundry-oci-signer/rotate`.
2. Add the new public key as `v2.pub` alongside `v1.pub` in
   `Secret/flux-system:keystone-oci-cosign-pub` (never concatenate two PEM
   blocks into one key — Sigstore's `UnmarshalPEMToPublicKey` ignores blocks
   after the first).
3. Once all active OCI artifacts are signed with v2, remove `v1.pub` in a
   follow-up PR.
