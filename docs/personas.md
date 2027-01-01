# Personas

Foundry (`ncrmro/foundry`) is a portable, open-source software factory maintained around **Forgejo 17 + Forgejo Actions + RustFS (`ATIF-v1.8`) on Docker Compose**. It deliberately carries zero Kubernetes, NixOS, Kanidm, OpenBao, or Flux dependencies.

## Upstream Persona — Solo Builder / Small Engineering Team

- **Who:** An independent developer, AI researcher, or small engineering team running on a single Linux/macOS workstation, home server, or VPS who wants durable, auditable async context for people and coding agents without cloud lock-in.
- **Install & Day-0 loop:** `docker compose -f compose/compose.yaml up -d` followed by `./compose/bootstrap.mjs` — working Forgejo + Actions runner + RustFS bucket in under 5 minutes with any OpenAI-compatible API (`OPENAI_API_KEY`) or local Ollama/vLLM endpoint.
- **Core use cases:**
  - **Issues as durable memory (`USC-0001`, `USC-0012`, `USC-0027`):** Requests, decisions, PRs, and reviews live in Git/Forgejo; chat stays a thin trigger (`USC-0014`), never a second control plane.
  - **Outcome-first agentic DAGs (`USC-0003`, `USC-0017`, `USC-0025`, `USC-0026`):** Grounded research digests, parallel persona review panels, and schema-first repo contracts (`USC-0022`).
  - **Verifiable model & skill ablations (`USC-0015`):** Uncompressed `ATIF-v1.8` traces in RustFS queried directly by DuckDB (`ablation_lift()`).
  - **Portable OIDC / JWT contracts:** Forgejo 17 Actions OIDC and Generic JWT Authorized Integrations (`forgejo admin user create-authorized-integration`) so teams can adopt zero-static-PAT auth with any OIDC issuer.
- **Hard constraints:**
  - Everything in the maintained core MUST run cleanly on single-host Docker Compose without Kubernetes, NixOS, Kanidm, or OpenBao.
  - Reference runbooks (`docs/runbooks/k8s/`, Grafana, `nektos/act`) remain progressive-disclosure examples to copy and adapt ([`CONTRIBUTING.md`](../CONTRIBUTING.md)).

## Downstream Keystone Personas (Separate Control Plane)

When operators outgrow single-host Compose and want multi-host NixOS, Kanidm SSO, OpenBao Identity JWTs, Flux GitOps, Envoy A2A meshes, Kueue `v1beta2`, and Kata microVMs, Keystone composes `ncrmro/foundry` downstream across `ks/services`, `ks/foundry-actions`, `ks/resident-agents`, and `ks/os`. Those downstream personas live in **`ks/os/docs/personas.md`**:

- **User 1 — Sovereign Fleet / Foundry Operator (`PRD-0012`, `PRD-0016`):** Operates the full Keystone Foundry sovereign stack (NixOS + K3s + Kanidm + OpenBao + Flux + Kueue/Kata + multi-resident A2A).
- **User 2 — Home NAS Appliance User (`PRD-0010`):** Zero-CLI homeowner running Immich, Trip Stories, Kanidm Passkey SSO, and an optional single lightweight resident helper — **never exposed to Forgejo, Foundry, or Git**.
