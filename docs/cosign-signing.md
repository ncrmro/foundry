# Sovereign Cosign OCI Signing (OpenBao Transit KMS)

Foundry signs first-party Flux OCI release artifacts and container images
**exclusively inside private Foundry** using OpenBao Transit KMS and short-lived
Forgejo OIDC JWTs. Private signing keys never leave OpenBao, no static signing
secrets exist in Forgejo or external mirrors, and verification is completely
offline (`--tlog-upload=false` — zero Rekor transparency log dependency).

## Architecture & Trust Flow

```text
Forgejo Actions job (enable-openid-connect: true)
  │
  ├─ 1. Request short-lived OIDC JWT (aud=openbao-foundry-*-sign)
  │
  ├─ 2. POST ${OPENBAO_ADDR}/v1/auth/jwt-forgejo/login
  │       → short-lived OpenBao token (2m TTL, transit/sign only)
  │
  ├─ 3. cosign sign --yes --tlog-upload=false \
  │       --key hashivault://<transit-key> "$DIGEST"
  │       (attaches OCI .sig artifact in private Foundry registry)
  │
  ├─ 4. [Optional public mirrors] cosign copy <foundry-ref>@<digest> <public-ref>:<tag>
  │       (copies artifact + signature outbound without re-signing)
  │
  └─ 5. Downstream Flux OCIRepository verifies manifest bundles against
        Secret/flux-system:foundry-oci-cosign-pub (offline ECDSA P-256)
```

## 1. OpenBao Transit KMS Keys (Strict Key Isolation)

Manifest bundles and container images **MUST** use separate OpenBao Transit keys
so a container build workflow cannot sign cluster deployment manifests (and vice
versa):

| Transit Key | Cosign URI | Key Type | Scope & Export Policy |
| --- | --- | --- | --- |
| `transit/keys/foundry-oci-signer` | `hashivault://foundry-oci-signer` | `ecdsa-p256` | **Flux OCI manifest bundles only** (`exportable=false`, `allow_plaintext_backup=false`, `derived=false`, `--tlog-upload=false`) |
| `transit/keys/foundry-container-signer` | `hashivault://foundry-container-signer` | `ecdsa-p256` | **Container images only** (e.g. `containers/forgejo-job`, `containers/forgejo-runner-k8s-pilot`, `containers/gitea-mcp` with a `workflow_ref`-pinned OIDC role; `exportable=false`, `--tlog-upload=false`) |

All CI signing policies grant **only** `read` on the single bound
`transit/keys/<key>` and `update` on `transit/sign/<key>` (and
`transit/sign/<key>/*`). CI roles cannot rotate, export, or delete keys.

## 2. Forgejo OIDC JWT Exchange Roles

Signing jobs declare `enable-openid-connect: true` and exchange their Forgejo
OIDC JWT at `${OPENBAO_ADDR}/v1/auth/jwt-forgejo/login`. Each publishing
repository is bound to a dedicated JWT role, audience, `workflow_ref`, and
single Transit key:

| OpenBao Role (`auth/jwt-forgejo/role/*`) | OIDC Audience (`aud`) | Transit Key | Bound Repository / Artifacts |
| --- | --- | --- | --- |
| `foundry-manifests-oci-sign` | `openbao-foundry-manifests-oci-sign` | `foundry-oci-signer` | `example-org/platform-manifests` — signed Flux OCI manifest bundles (`flux/services`) |
| `foundry-data-oci-sign` | `openbao-foundry-data-oci-sign` | `foundry-oci-signer` | `example-org/data-pipelines` — signed Flux OCI data-pipeline manifests |
| `foundry-container-sign` | `openbao-foundry-container-sign` | `foundry-container-signer` | `example-org/foundry` (`workflow_ref`-pinned) — runner/job/MCP containers (`containers/forgejo-job`, `containers/forgejo-runner-k8s-pilot`, `containers/gitea-mcp`) |

### Minimal Workflow Signing Step (Manifest Bundle Example)

```yaml
- name: Sign published OCI manifest digest with OpenBao Transit KMS
  if: ${{ vars.OPENBAO_ADDR != '' }}
  env:
    OPENBAO_ADDR: ${{ vars.OPENBAO_ADDR }}
    DIGEST: ${{ steps.push.outputs.digest }}
  run: |
    set -euo pipefail
    oidc_url="$(node -e 'const u = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL); u.searchParams.set("audience", "openbao-foundry-manifests-oci-sign"); process.stdout.write(u.toString());')"
    oidc_jwt="$(curl --fail --silent --show-error --max-time 20 \
      --header "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
      "$oidc_url" | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!d.value) process.exit(1); process.stdout.write(d.value);')"

    bao_token="$(curl --fail --silent --show-error --max-time 20 \
      --request POST --header "Content-Type: application/json" \
      --data "$(node -e 'process.stdout.write(JSON.stringify({role:"foundry-manifests-oci-sign",jwt:process.argv[1]}))' "$oidc_jwt")" \
      "${OPENBAO_ADDR%/}/v1/auth/jwt-forgejo/login" \
      | node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!d.auth?.client_token) process.exit(1); process.stdout.write(d.auth.client_token);')"
    echo "::add-mask::${bao_token}"

    export VAULT_ADDR="${OPENBAO_ADDR%/}"
    export VAULT_TOKEN="${bao_token}"
    cosign sign --yes --tlog-upload=false --key hashivault://foundry-oci-signer "$DIGEST"
```

For container image workflows, substitute role `foundry-container-sign`,
audience `openbao-foundry-container-sign`, and
`--key hashivault://foundry-container-signer`.

## 3. Outbound Registry Mirroring (`cosign copy`)

Public release artifacts (such as `oci://ghcr.io/example-org/flux/services`)
are built and signed inside private Foundry first, then copied outbound to a
public registry with `cosign copy`:

```bash
cosign copy \
  "git.example.com/example-org/flux/services@${DIGEST}" \
  "ghcr.io/example-org/flux/services:${TAG}"
```

`cosign copy` preserves the exact manifest digest and transfers both the OCI
artifact and its `.sig` signature layer atomically. External mirrors never hold
signing credentials and are never trusted to sign releases.

## 4. Downstream Flux `OCIRepository` Verification

Consuming clusters verify OCI manifest artifacts offline against the pinned
ECDSA P-256 public key(s) stored in `Secret/flux-system:foundry-oci-cosign-pub`
(one `.pub` entry per Transit key version, e.g. `v1.pub`, `v2.pub` — Flux
`source-controller` parses one PEM block per `*.pub` Secret entry). Kubernetes
CEL `ValidatingAdmissionPolicy` enforces that every `OCIRepository` specifies:

```yaml
spec:
  verify:
    provider: cosign
    secretRef:
      name: foundry-oci-cosign-pub
```

Because public keys are not secrets, committing
`Secret/flux-system:foundry-oci-cosign-pub` directly next to `OCIRepository`
manifests (and baking it offline into single-node appliances) eliminates
OpenBao/ESO bootstrap ordering cycles and makes trust-root rotations
PR-reviewable. Operators who want automated multi-version rotation can
optionally sync `v<N>.pub` keys via External Secrets Operator
`dataFrom.extract`.

## 5. Key Export & Rotation

Export the current public key from OpenBao Transit using a short-lived human
admin token:

```bash
BAO_ADDR="https://openbao.example.com" \
bao read -format=json transit/keys/foundry-oci-signer | jq -r '.data.keys["1"].public_key'
```

To rotate without breaking in-flight reconciliations:

1. Run `bao write -f transit/keys/foundry-oci-signer/rotate`.
2. Add the new public key as `v2.pub` alongside `v1.pub` in
   `Secret/flux-system:foundry-oci-cosign-pub` (never concatenate two PEM
   blocks into one key — Sigstore's `UnmarshalPEMToPublicKey` ignores blocks
   after the first).
3. Once all active OCI artifacts are signed with v2, remove `v1.pub` in a
   follow-up PR.
