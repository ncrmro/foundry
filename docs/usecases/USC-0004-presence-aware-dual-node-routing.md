# USC-0004: Presence-Aware Dual-Node Topology (1× Spark + 1× Workstation GPU) & Multi-Harness Routing

For a personal Foundry deployment with **one always-on Spark node** (`spark-node`, unified memory) and **one desktop workstation GPU** (`workstation-gpu`), the primary operational tension is keeping the author's interactive desktop silent and low-latency while still harvesting idle GPU hours for `$0` Foundry research DAGs, `code-reaper`, and free-eval matrices.

### Dual-Node Role Split

| Node | Hardware Profile | Interactive Role (`desktop-active=true`) | Away / Idle Role (`desktop-active=false`) |
| --- | --- | --- | --- |
| **`spark-node`** | Single unified-memory accelerator (e.g., DGX Spark) | Always-on `vLLM` (`--scheduling-policy priority`) serving long-context reasoning (`-10` interactive preempts `0`/`10` batch/eval) + baseline Foundry Actions/eval worker | Sustained long-context synthesis & eval lane |
| **`workstation-gpu`** | Desktop workstation with discrete GPU | Reserved for the author's interactive desktop + fast local `llama-swap` 4B–14B models (`priority -10`); unattended batch/eval pods tainted off | Joins Foundry's Kueue & AI Gateway pool for fast `$0` Wave 1–2 map-extraction and overnight eval bursts |

### How the Presence Signal Optimizes Both Planes

A single desktop presence signal (`desktop-active=true|false`, emitted by the workstation's lock-screen / idle daemon) coordinates two independent control planes without manual intervention:

1. **Compute / Scheduling Plane (Kubernetes + Kueue):**
   - **Author present (`desktop-active=true`):** The workstation applies taint `foundry.example/desktop-active=true:NoSchedule` (and lowers `kubepods.slice` weight). Kueue admits `interactive-high` (`priority: 1000`) workloads that tolerate the taint and preempts `batch-deferrable` (`priority: 100`) jobs (`withinClusterQueue: LowerPriority`). New unattended Foundry Actions/eval pods spill onto `spark-node` or wait in `foundry-local-queue`.
   - **Author away (`desktop-active=false`):** The taint clears. Queued `batch-deferrable` jobs immediately schedule onto `workstation-gpu` alongside `spark-node`, doubling effective local `$0` throughput while preserving `max-parallel: 1` per GPU lane.
2. **Inference / API Plane (Envoy AI Gateway):**
   - **Verified priority stamping:** An `EnvoyExtensionPolicy` Lua filter derives `x-vllm-priority` (`-10` interactive, `0` batch/Actions, `10` eval) and `x-foundry-traffic-class` from the verified token issuer, allowing `Client-Name` (`forgejo-actions`, `evals`) only to **lower** priority (never escalate).
   - **Presence-aware workstation shedding:** While `desktop-active=true`, unattended `batch`/`eval` requests targeting `workstation-gpu` models (`personal/workstation/*`) are either steered to `spark-node` or fast-failed with `503 Service Unavailable` + `Retry-After` so background DAGs never trigger cold `llama-swap` VRAM loads during an interactive session.
   - **Subscription vs. `$0` local isolation:** Hosted paid routes (`personal/codex-subscription/*`, `personal/anthropic-api/*`) are granted to interactive human devices and explicitly authorized workflows, while bulk unattended Forgejo/eval tokens are restricted to `$0` local lanes (`403` on paid routes by default).

### Multi-Harness Mapping (`codex`, `pi`, `agy`, `claude`)

Rather than maintaining separate provider credentials and rate-limit hacks inside every coding tool, all four coding harnesses route through the **same Envoy AI Gateway** (`https://ai-gateway.foundry.example.internal`) using a uniform `personal/<provider>/<model>` namespace and the same `Client-Name` traffic-class contract:

| Harness | Wire Protocol & Gateway Path | Auth & Identity Pattern | Model Mapping Examples | Interactive vs. Foundry Traffic Class |
| --- | --- | --- | --- | --- |
| **Codex (`codex`)** | OpenAI Responses API (`/v1/responses`, `stream: true`, `store: false`) | Gateway bearer token (interactive device OIDC/JWT or scoped Foundry token); upstream `personal-codex` backend injects the gateway's own refreshed ChatGPT OAuth token + `chatgpt-account-id` | `personal/codex-subscription/gpt-6.2-astra`, `personal/spark-cluster-0/GLM-5.3-Flash-EXL3`, `personal/workstation/nemotron-nano-9b-v2` | Interactive CLI: `Client-Name: codex` (`-10`); headless Foundry Action: `Client-Name: forgejo-actions` (`0`) or `evals` (`10`) |
| **Pi (`pi`)** | Multi-protocol per model (`openai-completions` → `/v1/chat/completions`, `openai-responses` → `/v1/responses`, `anthropic-messages` → `/anthropic/v1/messages`) | Device token exchanged for short-lived OIDC ID token (`RFC 8693`); gateway verifies `preferred_username` | Full catalog: `personal/spark-cluster-0/*`, `personal/workstation/*`, `personal/codex-subscription/*`, `personal/anthropic-api/*` | Interactive terminal: verified device issuer (`-10`); headless eval/DAG runner: `Client-Name: evals` (`10`) |
| **Antigravity (`agy`)** | OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`) or Anthropic-compatible (`/anthropic/v1/messages`) custom provider | Gateway bearer token via provider profile; never holds raw upstream vendor keys | Routes planning/synthesis to hosted/subscription tiers and map/lint subagents to `personal/spark-cluster-0/*` or `personal/workstation/*` | Interactive IDE/ACP session: `interactive` (`-10`); delegated batch/eval runs: `Client-Name: forgejo-actions` (`0`) / `evals` (`10`) |
| **Claude Code (`claude`)** | Anthropic Messages API (`ANTHROPIC_BASE_URL=https://ai-gateway.foundry.example.internal/anthropic`) | `ANTHROPIC_AUTH_TOKEN=<gateway-token>`; gateway strips caller `Authorization` (`headerMutation.remove: [authorization]`) and injects upstream `x-api-key` | `personal/anthropic-api/claude-sonnet-5-5`, `personal/anthropic-api/claude-opus-5-5`, `personal/anthropic-api/claude-haiku-5-5` | Interactive CLI: `interactive` (`-10`); CI/eval invocations: `Client-Name: forgejo-actions` (`0`) / `evals` (`10`) |

> **Why this scales to future harnesses:** Every harness speaks one of three standard wire protocols (`/v1/chat/completions`, `/v1/responses`, or `/anthropic/v1/messages`). Because model names, upstream credentials, OAuth refresh, priority headers, and OTEL metrics live in Envoy AI Gateway, onboarding a fifth harness is a client-side base-URL + token change with zero cluster manifest churn.

See [runbook.md](../runbook.md#4-reference-manifests-envoy-ai-gateway-personal-codex-subscription--presence-aware-kueue) for the complete, Keystone-agnostic Kubernetes manifests (`AIGatewayRoute`, `AIServiceBackend`, `BackendSecurityPolicy`, `codex-oauth-refresh` CronJob, `EnvoyExtensionPolicy` Lua priority filter, and Kueue `ResourceFlavor`/`ClusterQueue`).
