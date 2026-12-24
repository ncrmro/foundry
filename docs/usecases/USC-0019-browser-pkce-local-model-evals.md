# USC-0019: Browser PKCE Local-Model Evals & AI Gateway Auth

Enable reviewed browser applications (such as interactive evaluation workbenches, lineage explorers, and data-lake chat UIs) to call self-hosted `$0` local models through an Envoy AI Gateway / Agent Router using **OIDC Authorization Code + PKCE (`S256`)**—without static API keys, without exposing paid hosted providers, and without granting arbitrary agent-published static pages privileged gateway access.

## Trigger & Flow

1. **User opens a reviewed browser app on a dedicated origin** (for example `https://eval.example.com` or `https://lake.example.com`).
2. **Browser starts OIDC Authorization Code + PKCE (`S256`)** against the identity provider (`https://idp.example.com`) using a dedicated browser-only public client (`ai-gateway-web`), single-use `state`, and verified `nonce`, then immediately strips query/fragment parameters from the URL bar.
3. **Browser holds the short-lived token in memory only** (target `<= 5 minutes`, no refresh tokens issued to browser clients) and sends `Authorization: Bearer <token>` on `POST https://ai-gateway.example.com/v1/chat/completions`.
4. **Edge CORS preflight (`OPTIONS`)** answers before the inner JWT check for exact allowlisted origins only (no wildcards).
5. **Gateway JWT authentication & authorization (`SecurityPolicy`)** validates `iss`, `aud`, signature, and `exp`, strips spoofable attribution headers, stamps verified `Client-Id` / `Client-Issuer`, enforces an explicit **local-model allowlist** (`model-a`, `model-b`), assigns **server-derived priority** (`eval` / lowest tier), and applies per-subject rate, concurrency, body-size, and stream-duration caps.
6. **Deterministic verification & evidence:** Browser eval runs stay bounded to an explicit user click per batch; published ATIF or HAR evidence never contains bearer tokens, auth headers, or unredacted sensitive prompts.

## Paradigm Trade-Offs (PKCE vs. BFF vs. Subdomains)

| Pattern | Best For | Trust Boundary / Limitation |
| --- | --- | --- |
| **Browser PKCE on a dedicated reviewed origin (`eval.example.com`)** | Zero-backend interactive local-model chat and bounded evals with verified human attribution | Requires strict CSP and text-only ATIF rendering; XSS on that origin can use the in-memory token until expiry |
| **Thin Same-Origin BFF Proxy** | Blind human-judge workbenches, server-enforced token/prompt redaction, and paid-model mediation | Required whenever model IDs must stay hidden from browser DevTools Network logs; still unsafe on a shared untrusted origin |
| **Per-Slug Subdomain Isolation (`<slug>.pages.example.com`)** | Agent-published static HTML reports and untrusted previews | Isolates DOM, `localStorage`, and `sessionStorage` between publications; do **not** attach privileged PKCE clients to a shared apex `pages.example.com` origin |

## Simplified Ingress Topology Options

Choose **one** of these two clean ingress topologies—never mount untrusted agent-published HTML or raw user-uploaded objects on a token-bearing app origin:

- **Topology A (Dedicated Origin + Exact CORS — default in this spec):** `eval.example.com` calls `ai-gateway.example.com` with exact-origin CORS and a dedicated `ai-gateway-web` PKCE client.
- **Topology B (4-Hostname Path-Routed Workbench — zero browser CORS):**

| Hostname | Path-Routed Surfaces | Trust Boundary |
| --- | --- | --- |
| **`idp.example.com`** | OIDC / WebAuthn identity provider only | Isolated IdP cookie boundary; never mount under an app path |
| **`git.example.com`** | Forgejo UI, Git SSH/HTTPS, Actions OIDC | Keeps forge cookies and raw blob/release serving separate from JS eval apps |
| **`foundry.example.com`** | `/evals/*`, `/lake/*`, `/ai/*` (AI Gateway) | Same-origin reviewed workbench: zero browser CORS, single PKCE client |
| **`<slug>.pages.example.com`** & **`objects.example.com`** | Agent-published static HTML previews; presigned read-only Parquet/ATIF exports | Isolated origins; never serve untrusted HTML or raw user blobs on `foundry.example.com` |

## Storage & Security Boundaries

1. **Dedicated origin required (never shared uploaded pages):** Browser PKCE inference MUST be bound to a dedicated, code-reviewed origin (`eval.example.com`). Never share the same OIDC client or gateway allowlist with an apex origin hosting arbitrary agent-published HTML (`pages.example.com`), where any uploaded script shares storage and can silently initiate PKCE as the visitor.
2. **Separate OIDC client & audience per trust tier:** Browser apps MUST use a dedicated public client (`aud: ai-gateway-web`). Never reuse CLI/device clients (`pi-cli`), cluster ServiceAccount tokens, or Forgejo Actions OIDC tokens in a browser.
3. **Default-deny gateway authorization with explicit local-model allowlist:** `$0` local-only enforcement MUST live in gateway policy, never in browser UI code. Explicitly allow only named local models (`model-a`, `model-b`) and exact API paths (`/v1/models`, `/v1/chat/completions`); deny hosted providers, subscriptions, arbitrary `/upstream/*` paths, and on-demand model downloads.
4. **CORS is not authentication:** List exact origins in `SecurityPolicy.cors.allowOrigins` (never `*`, never `localhost` in production OIDC redirect registrations—use a separate dev client for `localhost`). Non-browser callers can forge `Origin`; JWT verification and authorization are the enforcement boundary.
5. **Short-lived, memory-only credentials:** Prefer API-scoped access tokens over ID tokens where the IdP supports them, target `<= 5 minutes` lifetime, disable browser refresh-token issuance, and keep tokens in JS memory—never in `localStorage`, URLs, ATIF traces, or HAR files (record HAR with `{ mode: "minimal", content: "omit" }` and strip `Authorization` headers).
6. **Server-derived priority & GPU quotas:** Derive traffic priority from the verified JWT `iss`/`aud` (force browser eval clients to `eval` / lowest priority; self-reported `Client-Name` headers may only reduce priority, never raise it). Enforce per-subject rate limits, concurrency caps, max request size, and finite stream deadlines so browser traffic cannot starve interactive sessions.
7. **Untrusted payload hygiene:** Render ATIF trajectories, lineage metadata, and model outputs strictly as escaped text (never raw `innerHTML`), disable model-triggered browser tools, and enforce CSP `connect-src` restricted to `https://ai-gateway.example.com` and `https://idp.example.com`.

## Blind Audit Contract

- Direct browser calls to `/v1/chat/completions` expose the `model` field in browser DevTools, which unblinds a human judge.
- For **blind human-judge evals** (such as Candidate A / B / C / D comparisons against deterministic ground truth), either:
  1. **Pre-compute candidate outputs** in CI / Forgejo Actions (`Client-Name: evals`, deterministic BFS + policy ground truth) and serve a static shuffled blind-judge workbench, **or**
  2. **Route live blind calls through a BFF** that holds the shuffled candidate-to-model map server-side until votes are locked.

## Operational Value

- Eliminates static bearer tokens pasted into browser chat/eval consoles while preserving verified per-user attribution in gateway logs and Prometheus/Grafana metrics.
- Unlocks `$0` local workstation/cluster models for interactive triage and eval exploration without exposing paid API spend or starving interactive developer sessions.
- Establishes a single four-tier caller matrix across Foundry deployments: **Device/CLI**, **Cluster Pods**, **Forgejo Actions OIDC**, and **Reviewed Browser PKCE**.

## Reference Example & Deterministic Verification

- **Reference Example:** [`examples/usecases/browser-pkce-local-evals/README.md`](../../examples/usecases/browser-pkce-local-evals/README.md) (generic Envoy Gateway `HTTPRoute` + `SecurityPolicy` CORS/JWT contract and browser PKCE checklist).
- **Required Deterministic Rejection Tests:** Before enabling a browser PKCE client on a live gateway, verify:
  1. `OPTIONS` preflight returns `200` with `Access-Control-Allow-Origin` for the exact allowed origin and omits it for disallowed origins.
  2. Missing, expired, or wrong-audience (`pi-cli` / `forgejo-actions`) tokens return `401`/`403`.
  3. Requesting a hosted/paid model or `/upstream/*` path with a browser token returns `403`.
  4. Spoofing `Client-Name: interactive` cannot elevate a browser eval token above `eval` priority.
  5. Quota/rate/stream-timeout exhaustion rejects cleanly (`429` / timeout) without wedging local GPU queues.
  6. Hostile ATIF strings (`<img onerror=...>`) render as inert text with zero script execution.
- **Offline Validator:** Verified via `pnpm validate:usecases` ([`scripts/validate-usecases.mjs`](../../scripts/validate-usecases.mjs)).
