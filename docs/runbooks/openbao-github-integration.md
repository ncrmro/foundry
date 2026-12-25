# Runbook: Foundry ↔ OpenBao & GitHub Integration (Mirroring, Attested Releases & Webhooks)

This runbook defines the host-agnostic secret, OIDC, mirroring, and webhook contract between a self-hosted **Foundry** (Forgejo + Actions) instance, **OpenBao**, and **GitHub** (`github.com` / `ghcr.io`).

---

## 1. Architectural Boundary: Forgejo vs. GitHub Actions

Foundry separates **inner-loop PR validation & Tier-1 internal builds** from **Tier-0 public OCI publishing & supply-chain attestation** by directory and trust boundary:

| Concern | Forgejo Actions (`.forgejo/workflows/`) | GitHub Actions (`.github/workflows/`) |
| --- | --- | --- |
| **Role** | PR validation, fast local builds, Tier-1 internal images/charts, `main`/`v*` GitHub mirroring | Tier-0 public OCI publishing (`ghcr.io`), SLSA build provenance, SPDX/CycloneDX SBOMs |
| **Triggers** | `pull_request` + `push` (`main`, `v*`) | `push` to `main` (mirrored from Forgejo) + `workflow_dispatch` |
| **Credentials** | Forgejo OIDC → OpenBao (`auth/jwt-forgejo`) — **zero static GitHub PATs in Forgejo** | Ephemeral `GITHUB_TOKEN` (`packages: write`, `id-token: write`, `attestations: write`) — **zero Foundry secrets** |
| **Branch exposure** | Feature/agent branches stay private on Foundry | Only reviewed `main` commits and `v*` release tags are mirrored |

---

## 2. Foundry application credentials

Store outbound GitHub credentials in `secret/data/apps/foundry/github-mirror`.
Use `auth_mode=pat` with `pat`, or `auth_mode=app` with `app_id`,
`installation_id` and `private_key_pem`. Keep the inbound `webhook_secret`
in `secret/data/apps/foundry/github-webhook` under a separate reader policy.
Tenant-specific automation uses `apps/foundry/<tenant>/agent` and
`apps/foundry/<tenant>/release`. Each role reads only its own credential.

### Why per-fleet credentials instead of one shared GitHub App?
A GitHub App has a single private key and a single webhook URL. Sharing one GitHub App across independent self-hosted Foundry fleets would either require distributing a shared private key (cross-fleet token forgery) or routing every fleet's webhooks through a central broker (breaking self-sovereignty). Storing either a single fleet PAT (`auth_mode=pat`) or a fleet-owned GitHub App (`auth_mode=app`) in the fleet's own OpenBao keeps every deployment autonomous.

### Required GitHub Permissions
Scope access to the target repositories. For the combined Git and GHCR workflow, a classic PAT needs `repo`, `workflow` and `write:packages`. For Git mirroring, grant the following repository permissions.
- **Contents:** Read & write (push `main` and `v*` tags)
- **Workflows:** Read & write (required by GitHub when mirrored commits touch `.github/workflows/*.yaml`)
- **Webhooks:** Read & write (optional, for automated GitHub → Foundry webhook registration)

---

## 3. OpenBao Configuration (`auth/jwt-forgejo`)

1. **Mount Forgejo JWT auth** pointing at Foundry's OIDC discovery endpoint:
   ```bash
   bao auth enable -path=jwt-forgejo jwt
   bao write auth/jwt-forgejo/config \
     oidc_discovery_url="https://git.example.com/api/actions"
   ```

2. **Create least-privilege ACL policy** (`foundry-github-mirror`):
   ```hcl
   path "secret/data/apps/foundry/github-mirror" {
     capabilities = ["read"]
   }
   ```

3. **Bind the JWT role strictly to protected refs (`main` and `v*` tags):**
   ```bash
   bao write auth/jwt-forgejo/role/foundry-github-mirror \
     role_type="jwt" \
     user_claim="sub" \
     bound_audiences="openbao-foundry-mirror" \
     bound_claims_type="glob" \
     bound_claims='{"repository_owner":["ks","ks.systems"],"ref":["refs/heads/main","refs/tags/v*"]}' \
     token_policies="foundry-github-mirror" \
     token_ttl="2m" \
     token_max_ttl="5m"
   ```
   > **Security invariant:** Pull requests and feature branches (`refs/pull/*`, `refs/heads/feat/*`) fail closed at OpenBao login and can never obtain a GitHub token.

---

## 4. Upstream Mirroring Flow (`main` & `v*` Tags)

1. A human merges a reviewed PR into `main` (or pushes a `v*` tag) on Foundry.
2. `.forgejo/workflows/mirror-github.yaml` requests a short-lived Forgejo OIDC JWT (`audience=openbao-foundry-mirror`), logs into OpenBao (`POST /v1/auth/jwt-forgejo/login`), and reads `secret/data/apps/foundry/github-mirror`.
3. If `auth_mode == "pat"`, it uses `pat`; if `auth_mode == "app"`, it signs a 60-second RS256 App JWT and exchanges it for a 1-hour installation token scoped to the single target repository.
4. It pushes atomically (`git push --atomic`) via `http.https://github.com/.extraheader` (masked in logs, never written to `.git/config`).
5. GitHub receives `main` and automatically runs `.github/workflows/*.yaml` to build, push to `ghcr.io`, and attach SLSA build provenance + SBOM attestations.

---

## 5. Inbound GitHub → Foundry Webhooks

For future GitHub → Foundry integrations (e.g. mirroring external PRs, issues, or release events into Foundry):

1. Generate a 32-byte random hex secret and store it as `webhook_secret` in `secret/data/apps/foundry/github-webhook`.
2. Sync `webhook_secret` into the webhook receiver's namespace via External Secrets Operator (`ExternalSecret` with a dedicated read-only Kubernetes SA role — never expose `pat` or `private_key_pem` to the webhook receiver).
3. Verify every inbound GitHub delivery's `X-Hub-Signature-256` header (`hmac.compare_digest`) before dispatching any Foundry API call or `workflow_dispatch` event.
4. Expose only the dedicated webhook path through Envoy Gateway with strict method (`POST`) and rate-limit policies; never expose Foundry's admin API or runner namespaces publicly.

---

## 6. Upgrading from Single PAT to Per-Fleet GitHub App (Zero Workflow Changes)

When graduating a fleet from `auth_mode=pat` to a self-hosted GitHub App:

1. Create the fleet's own GitHub App using the [GitHub App Manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) (or manually under org **Settings → Developer settings → GitHub Apps**) with `Contents: R/W`, `Workflows: R/W`, and optional `Webhooks: R/W`.
2. Install the App on the target GitHub organization and record `app_id`, `installation_id`, and the downloaded `private_key_pem`.
3. Update `secret/data/apps/foundry/github-mirror` in OpenBao with `auth_mode="app"`, `app_id`, `installation_id`, and `private_key_pem`, then revoke the old PAT.
4. No repository workflows need to change.

---

## 7. Verification

```bash
# 1. Verify OpenBao secret shape (never print secret values)
bao kv metadata get secret/apps/foundry/github-mirror

# 2. Verify Forgejo JWT role configuration
bao read auth/jwt-forgejo/role/foundry-github-mirror

# 3. Verify published Tier-0 GHCR artifact provenance
gh attestation verify oci://ghcr.io/<org>/<image>@sha256:<digest> --owner <org>
```
