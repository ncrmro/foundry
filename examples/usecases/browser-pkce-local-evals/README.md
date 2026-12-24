# Browser PKCE Local-Model Evals (Reference Example)

Reference configuration for [`USC-0019`](../../../docs/usecases/USC-0019-browser-pkce-local-model-evals.md): allowing a reviewed browser app on a dedicated origin (`https://eval.example.com`) to call `$0` local models (`model-a`, `model-b`) through an Envoy AI Gateway using OIDC Authorization Code + PKCE (`S256`).

> All hostnames, issuers, and model IDs below are generic placeholders. Adapt them in your downstream cluster overlay.

## 1. Edge CORS (`HTTPRoute` + `SecurityPolicy`)

Attach CORS to the public `HTTPRoute` so `OPTIONS` preflights succeed before the inner JWT check, listing **exact origins only** (never `*`, never a shared untrusted static-pages apex):

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: ai-gateway-browser-cors
  namespace: ai-gateway
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      name: ai-gateway-public
  cors:
    allowOrigins:
      - https://eval.example.com
    allowMethods: [GET, POST, OPTIONS]
    allowHeaders: [Authorization, Content-Type, Client-Name, Task-Id]
    maxAge: 600s
```

## 2. Default-Deny JWT & Local-Model Allowlist (`SecurityPolicy`)

Keep browser tokens on a separate OIDC client (`ai-gateway-web`) with an explicit allowlist of local models and exact paths:

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: ai-gateway-browser-jwt
  namespace: ai-gateway
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: ai-gateway
      sectionName: tokens
  jwt:
    providers:
      - name: browser-pkce
        issuer: https://idp.example.com/oauth2/openid/ai-gateway-web
        audiences: [ai-gateway-web]
        remoteJWKS:
          uri: https://idp.example.com/oauth2/openid/ai-gateway-web/public_key.jwk
        claimToHeaders:
          - { claim: iss, header: Client-Issuer }
          - { claim: preferred_username, header: Client-Id }
  authorization:
    defaultAction: Deny
    rules:
      - name: browser-local-models-only
        action: Allow
        cel: >-
          request.url_path in ['/v1/models', '/v1/chat/completions']
        principal:
          jwt:
            provider: browser-pkce
            claims:
              - { name: iss, values: ["https://idp.example.com/oauth2/openid/ai-gateway-web"] }
          headers:
            - name: x-ai-eg-model
              values:
                - local/workstation/model-a
                - local/workstation/model-b
```

## 3. Browser App Security Checklist

- Use PKCE `S256`, exact production redirect URI (`https://eval.example.com/auth/callback`), single-use `state`, verified `nonce`, and immediate `history.replaceState` URL cleanup.
- Hold the short-lived token (`<= 5m`, no refresh token) in JS memory only—never `localStorage`, URLs, ATIF artifacts, or HAR recordings.
- Enforce strict CSP (`connect-src https://ai-gateway.example.com https://idp.example.com`), escape all ATIF/LLM output as text, and require an explicit click per bounded eval batch.
- For blind human-judge workbenches, pre-compute candidate outputs in CI or proxy through a BFF so browser DevTools cannot reveal model IDs.
