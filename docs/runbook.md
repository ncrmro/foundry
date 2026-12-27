# Foundry Observability & Operations Runbook (Grafana / Mimir OTEL)

This runbook defines the exact OpenTelemetry (OTEL) GenAI, Forgejo Actions, and Supervisor metrics used in Grafana / Mimir to measure Foundry throughput, local GPU (DGX Spark / Workstation) utilization, and DAG eval performance.

---

## 1. Confirmed Metric Catalog

### A. OTEL GenAI Inference Metrics (`ai-gateway` → Mimir)
| Metric | Type | Key Labels | What It Measures |
| --- | --- | --- | --- |
| `gen_ai_server_request_duration_seconds_bucket` / `_count` | Histogram | `gen_ai_request_model`, `gen_ai_response_model`, `gen_ai_provider_name` | End-to-end inference request latency (p50 / p95) and request rate |
| `gen_ai_server_time_to_first_token_seconds_bucket` | Histogram | `gen_ai_request_model`, `gen_ai_provider_name` | Time to First Token (TTFT) — catches cold model swaps & queue stalls on DGX Spark / `llama-swap` |
| `gen_ai_server_time_per_output_token_seconds_bucket` | Histogram | `gen_ai_request_model`, `gen_ai_provider_name` | Time Per Output Token (TPOT); `1 / TPOT` gives decode tokens/sec |
| `gen_ai_client_token_usage_sum` | Counter | `gen_ai_request_model`, `gen_ai_token_type` (`input` / `output`) | Prompt vs. completion token volume for cost & succinctness tracking |

### B. Forgejo Actions Queue & Runner Health (`forgejo-actions-exporter` → Mimir)
| Metric | Type | What It Measures |
| --- | --- | --- |
| `forgejo_actions_jobs_count` | Gauge | Active, queued, and waiting jobs per runner tier |
| `forgejo_actions_oldest_waiting_job_age_seconds` | Gauge | Worst-case queue wait time — primary starvation signal for serialized DGX Spark / GPU lanes |
| `forgejo_actions_jobs` | Gauge | Per-job status breakdown |
| `forgejo_actions_collection_success` | Gauge | Exporter health (`1` = healthy) |

### C. Control-Plane Supervisor Metrics (`supervisor_*` → Mimir)
| Metric | Type | What It Measures |
| --- | --- | --- |
| `supervisor_sweep_duration_seconds_bucket` / `_count` | Histogram | Reconciler / supervisor sweep latency |
| `supervisor_dispatches_total` | Counter | Automated `workflow_dispatch` triggers |
| `supervisor_recovery_runs_total` | Counter | Bounded retry / recovery runs |
| `supervisor_policy_blocks_total` | Counter | Actions blocked by merge holds, branch protection, or policy guards |
| `supervisor_circuit_breaker_open` | Gauge | `1` when a repo's failure streak halts further automated retries |
| `supervisor_work_queue_items` | Gauge | Pending work items awaiting dispatch |

---

## 2. Grafana PromQL Queries

### 1. DGX Spark vs. Hosted Request Latency (p50 / p95)
```promql
histogram_quantile(
  0.95,
  sum by (le, gen_ai_request_model, gen_ai_provider_name) (
    rate(gen_ai_server_request_duration_seconds_bucket[15m])
  )
)
```

### 2. Time to First Token (TTFT p95 — Model-Swap & Queue-Wait Detector)
```promql
histogram_quantile(
  0.95,
  sum by (le, gen_ai_request_model) (
    rate(gen_ai_server_time_to_first_token_seconds_bucket[15m])
  )
)
```

### 3. Effective Decode Throughput (Tokens / sec, p50)
```promql
1 / histogram_quantile(
  0.50,
  sum by (le, gen_ai_request_model) (
    rate(gen_ai_server_time_per_output_token_seconds_bucket[15m])
  )
)
```

### 4. Token Volume by Model & Direction (`input` vs. `output`)
```promql
sum by (gen_ai_request_model, gen_ai_token_type) (
  increase(gen_ai_client_token_usage_sum[1h])
)
```

### 5. Forgejo Actions Queue Starvation (Alert Threshold: `> 300s` on GPU Lanes)
```promql
max(forgejo_actions_oldest_waiting_job_age_seconds)
```

### 6. Supervisor Circuit Breaker & Policy Blocks
```promql
max by (repo) (supervisor_circuit_breaker_open)
```
```promql
sum by (reason) (increase(supervisor_policy_blocks_total[1h]))
```

---

## 3. Operational Triage Checklist (DGX Spark / Local GPU Lanes)

1. **High TTFT (`> 30s`) with normal TPOT:** Model-swapping thrash or priority contention on DGX Spark / `llama-swap`. Verify `max-parallel: 1` on local GPU matrix jobs and sort fan-out by `model`.
2. **Rising `forgejo_actions_oldest_waiting_job_age_seconds`:** Check whether lightweight CPU tasks (`classify`, `reduce`, `review-pr`, `reconcile`) are accidentally scheduled onto GPU runners instead of `ubuntu-slim` / `self-hosted`.
3. **Repeated timeouts at `240s` on local models:** Route constrained single-component extraction (`Wave 1`) to `$0` local models, and reserve long-form code/CAD generation (`Wave 3`) for frontier/hosted models or increase the local timeout with an iterative build-repair loop.
4. **`supervisor_circuit_breaker_open == 1`:** Inspect the last 3 failed runs on the repo before re-enabling automated recovery dispatches.

---

## 4. Reference Manifests: Arbiter Contracts, `ks.systems/services` Implementation & Presence-Aware Kueue

For production and homelab clusters, Foundry recommends adopting the **Arbiter** (`ncrmro/arbiter`) declarative Kustomize overlays (packageable as Cosign-signed Flux OCI bundles — no custom Helm chart) and, on Keystone fleets, adopting the **`ks.systems/services`** implementation (`services/foundry-kueue/` + `services/foundry-kueue/alerts/`).

The inline manifests below illustrate the minimal **Keystone-agnostic** contract for a single-author cluster with one Spark node (`spark-node`), one desktop workstation GPU (`workstation-gpu`), Envoy AI Gateway (`aigateway.envoyproxy.io/v1beta1`), and Kueue (`kueue.x-k8s.io/v1beta2`). Replace `foundry.example.internal` and `inference` / `foundry-dev` namespaces to match your cluster.

### A. Kueue ResourceFlavors, 4-Tier PriorityClasses & Preempting ClusterQueue

Maps node labels (`foundry.gpu=none|workstation|spark`) to unified quotas, separates resident vs. batch Pod preemption (`arbiter-interactive` > `arbiter-batch`), and lets higher tiers preempt lower tiers immediately (`interactive-high > ci-batch > batch-deferrable > cron-low`):

```yaml
# kueue-foundry.yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: arbiter-interactive
value: 100000
globalDefault: false
preemptionPolicy: PreemptLowerPriority
description: "Interactive humans and resident conversational agents; preempts arbiter-batch pods."
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: arbiter-batch
value: 10000
globalDefault: false
preemptionPolicy: PreemptLowerPriority
description: "Background CI, eval, OCR, and cron workloads; yields to arbiter-interactive pods."
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: cpu-default
spec:
  nodeLabels:
    foundry.gpu: none
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: gpu-workstation
spec:
  nodeLabels:
    foundry.gpu: workstation
  # CRITICAL: Never put presence taints in `spec.tolerations` (Kueue injects tolerations
  # into admitted pods, bypassing the taint), and omit `nodeTaints: []` from GitOps manifests
  # so Flux SSA never wipes live runtime presence taints applied by the host Presence Gate.
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: gpu-spark
spec:
  nodeLabels:
    foundry.gpu: spark
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata:
  name: interactive-high
value: 1000
description: "Interactive author sessions; preempts all lower tiers."
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata:
  name: ci-batch
value: 500
description: "Interactive PR checks and urgent builder jobs; preempts batch-deferrable and cron-low."
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata:
  name: batch-deferrable
value: 100
description: "Unattended Foundry Actions / eval / indexing jobs; preemptable by interactive-high and ci-batch."
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata:
  name: cron-low
value: 10
description: "Scheduled maintenance and overnight sweeps; first to yield."
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata:
  name: foundry-cluster-queue
spec:
  namespaceSelector:
    matchLabels:
      kueue.x-k8s.io/managed: "true"
  preemption:
    withinClusterQueue: LowerPriority
    reclaimWithinCohort: Any
    borrowWithinCohort:
      policy: Never
  resourceGroups:
    - coveredResources: ["cpu", "memory", "nvidia.com/gpu"]
      flavors:
        - name: cpu-default
          resources:
            - { name: cpu, nominalQuota: "4" }
            - { name: memory, nominalQuota: 8Gi }
            - { name: nvidia.com/gpu, nominalQuota: "0" }
        - name: gpu-workstation
          resources:
            - { name: cpu, nominalQuota: "4" }
            - { name: memory, nominalQuota: 16Gi }
            - { name: nvidia.com/gpu, nominalQuota: "1" }
        - name: gpu-spark
          resources:
            - { name: cpu, nominalQuota: "8" }
            - { name: memory, nominalQuota: 32Gi }
            - { name: nvidia.com/gpu, nominalQuota: "1" }
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: LocalQueue
metadata:
  name: foundry-local-queue
  namespace: foundry-dev
spec:
  clusterQueue: foundry-cluster-queue
```

### B. Workstation Presence Signal (Two-Step Taint Toggle)

Run from the workstation's desktop lock/idle hook (e.g., `hypridle`, `loginctl`, or a systemd user unit) with a `resourceNames`-scoped `ClusterRole` (paired in hardened clusters with a `ValidatingAdmissionPolicy` restricting mutations to `arbiter.dev/workstation-active` and `spec.nodeTaints`, since Kubernetes RBAC alone cannot narrow `patch nodes` to taints only) — or reuse Arbiter's `examples/two-node-home/presence-gate.sh` with `ARBITER_WORKSTATION_FLAVOR=gpu-workstation`. Updating **both** the `ResourceFlavor` and the `Node` is mandatory (tainting only the `Node` strands Kueue-admitted Pods in `Pending`), and passing a dedicated `--field-manager=arbiter-presence-gate` (never default `kubectl-patch`, whose `kubectl*` prefix Flux SSA reclaims) prevents GitOps reconciliation from wiping live taints:

```sh
# When author unlocks / becomes active (patch ResourceFlavor first, then Node):
kubectl patch resourceflavor gpu-workstation --type=merge \
  --field-manager=arbiter-presence-gate \
  -p '{"spec":{"nodeTaints":[{"key":"arbiter.dev/workstation-active","value":"true","effect":"NoSchedule"}]}}'
kubectl taint nodes workstation-gpu arbiter.dev/workstation-active=true:NoSchedule --overwrite

# When author locks / goes idle (> 10m; untaint Node first, fail on RBAC/API errors
# before clearing ResourceFlavor so a tainted Node never regains batch admission):
if ! err=$(kubectl taint nodes workstation-gpu arbiter.dev/workstation-active:NoSchedule- 2>&1); then
  case "$err" in
    *"not found"*) ;;
    *) echo "$err" >&2; exit 1 ;;
  esac
fi
kubectl patch resourceflavor gpu-workstation --type=merge \
  --field-manager=arbiter-presence-gate -p '{"spec":{"nodeTaints":null}}'
```

### C. Envoy AI Gateway Backends & Routes (Spark + Workstation + Personal Codex Subscription + Anthropic)

```yaml
# ai-gateway-backends.yaml (no credential values in Git)
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: Backend
metadata:
  name: llama-swap
  namespace: inference
spec:
  endpoints:
    - fqdn:
        hostname: llama-swap.llama-swap.svc.cluster.local
        port: 8080
---
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: AIServiceBackend
metadata:
  name: llama-swap
  namespace: inference
spec:
  schema:
    name: OpenAI
    prefix: /v1
  backendRef:
    group: gateway.envoyproxy.io
    kind: Backend
    name: llama-swap
---
# Personal Anthropic API backend (strips caller gateway Bearer token; injects x-api-key)
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: Backend
metadata:
  name: personal-anthropic
  namespace: inference
spec:
  endpoints:
    - fqdn:
        hostname: api.anthropic.com
        port: 443
---
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: personal-anthropic
  namespace: inference
spec:
  targetRefs:
    - { group: gateway.envoyproxy.io, kind: Backend, name: personal-anthropic }
  validation:
    wellKnownCACertificates: System
    hostname: api.anthropic.com
---
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: AIServiceBackend
metadata:
  name: personal-anthropic
  namespace: inference
spec:
  schema:
    name: Anthropic
    prefix: /v1
  backendRef:
    group: gateway.envoyproxy.io
    kind: Backend
    name: personal-anthropic
  headerMutation:
    remove: [authorization]
---
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: BackendSecurityPolicy
metadata:
  name: personal-anthropic
  namespace: inference
spec:
  targetRefs:
    - { group: aigateway.envoyproxy.io, kind: AIServiceBackend, name: personal-anthropic }
  type: AnthropicAPIKey
  anthropicAPIKey:
    secretRef:
      name: personal-anthropic-api-key
---
# Personal ChatGPT/Codex subscription backend (/v1/responses -> chatgpt.com/backend-api/codex/responses)
# Set chatgpt-account-id via an out-of-git server-side patch (separate field manager) so the
# account ID stays out of Git while declarative applies leave headerMutation intact.
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: Backend
metadata:
  name: personal-codex
  namespace: inference
spec:
  endpoints:
    - fqdn:
        hostname: chatgpt.com
        port: 443
---
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: personal-codex
  namespace: inference
spec:
  targetRefs:
    - { group: gateway.envoyproxy.io, kind: Backend, name: personal-codex }
  validation:
    wellKnownCACertificates: System
    hostname: chatgpt.com
---
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: AIServiceBackend
metadata:
  name: personal-codex
  namespace: inference
spec:
  schema:
    name: OpenAI
    prefix: /backend-api/codex
  backendRef:
    group: gateway.envoyproxy.io
    kind: Backend
    name: personal-codex
  # Matches Codex CLI request shape: always store: false, no output-token cap.
  bodyMutation:
    set:
      - path: store
        value: "false"
    remove: [max_output_tokens, max_completion_tokens]
---
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: BackendSecurityPolicy
metadata:
  name: personal-codex
  namespace: inference
spec:
  targetRefs:
    - { group: aigateway.envoyproxy.io, kind: AIServiceBackend, name: personal-codex }
  type: APIKey
  apiKey:
    secretRef:
      name: personal-codex-oauth
---
# Example AIGatewayRoutes (exact model match, no silent fallback, 1h stream timeout)
apiVersion: aigateway.envoyproxy.io/v1beta1
kind: AIGatewayRoute
metadata:
  name: foundry-models
  namespace: inference
spec:
  parentRefs:
    - { group: gateway.networking.k8s.io, kind: Gateway, name: ai-gateway, sectionName: tokens }
  rules:
    - matches:
        - headers: [{ type: Exact, name: x-ai-eg-model, value: personal/spark-cluster-0/GLM-5.3-Flash-EXL3 }]
      modelsOwnedBy: personal
      timeouts: { request: 3600s, backendRequest: 3600s }
      backendRefs:
        - { group: inference.networking.k8s.io, kind: InferencePool, name: glm53, modelNameOverride: GLM-5.3-Flash-EXL3 }
    - matches:
        - headers: [{ type: Exact, name: x-ai-eg-model, value: personal/workstation/nemotron-nano-9b-v2 }]
      modelsOwnedBy: personal
      timeouts: { request: 3600s, backendRequest: 3600s }
      backendRefs:
        - { name: llama-swap, modelNameOverride: nemotron-nano-9b-v2 }
    - matches:
        - headers: [{ type: Exact, name: x-ai-eg-model, value: personal/codex-subscription/gpt-6.2-astra }]
      modelsOwnedBy: personal
      timeouts: { request: 3600s, backendRequest: 3600s }
      backendRefs:
        - { name: personal-codex, modelNameOverride: gpt-6.2-astra }
    - matches:
        - headers: [{ type: Exact, name: x-ai-eg-model, value: personal/anthropic-api/claude-sonnet-5-5 }]
      modelsOwnedBy: personal
      timeouts: { request: 3600s, backendRequest: 3600s }
      backendRefs:
        - { name: personal-anthropic, modelNameOverride: claude-sonnet-5-5 }
```

### D. Personal Codex Subscription OAuth Setup & Refresh CronJob

Because ChatGPT/Codex OAuth refresh tokens are **single-use** (`refresh_token_reused` locks out the session), follow the **one-login-per-holder** rule:

1. **Enroll a dedicated gateway login** in a throwaway `CODEX_HOME` (never copy the author's desktop `~/.codex/auth.json` and never run `codex logout` on the throwaway directory — just `rm -rf` it after seeding the Secret).
2. **Seed Secret `inference/personal-codex-oauth`** out of Git with keys `apiKey` (access JWT), `refreshToken`, and `accountId`, then patch `chatgpt-account-id` onto `AIServiceBackend/personal-codex` using a dedicated `--field-manager=codex-account-header`.
3. **Keep the Secret rotated** with a least-privilege, non-concurrent CronJob (proves Secret write permission with `?dryRun=All` before spending the refresh token, ignores `SIGTERM` while writing the rotated token, and never logs token bodies):

```yaml
# codex-oauth-refresh.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: codex-oauth-refresh
  namespace: inference
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: codex-oauth-refresh
  namespace: inference
rules:
  - apiGroups: [""]
    resources: [secrets]
    resourceNames: [personal-codex-oauth]
    verbs: [get, update]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: codex-oauth-refresh
  namespace: inference
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: codex-oauth-refresh
subjects:
  - kind: ServiceAccount
    name: codex-oauth-refresh
    namespace: inference
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: codex-oauth-refresh
  namespace: inference
spec:
  schedule: "*/15 * * * *"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 600
  successfulJobsHistoryLimit: 1
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 0
      activeDeadlineSeconds: 900
      ttlSecondsAfterFinished: 86400
      template:
        spec:
          serviceAccountName: codex-oauth-refresh
          automountServiceAccountToken: true
          restartPolicy: Never
          terminationGracePeriodSeconds: 360
          securityContext:
            runAsNonRoot: true
            runAsUser: 65534
            runAsGroup: 65534
            seccompProfile: { type: RuntimeDefault }
          containers:
            - name: refresh
              image: docker.io/library/node:22-alpine
              env:
                - { name: SECRET_NAME, value: personal-codex-oauth }
                - { name: TOKEN_URL, value: "https://auth.openai.com/oauth/token" }
                - { name: CLIENT_ID, value: "app_EMoamEEZ73f0CkXaXp7hrann" }
              command: ["node", "/script/refresh.mjs"]
              securityContext:
                allowPrivilegeEscalation: false
                readOnlyRootFilesystem: true
                capabilities: { drop: [ALL] }
              resources:
                requests: { cpu: 10m, memory: 32Mi }
                limits: { cpu: 200m, memory: 128Mi }
              volumeMounts:
                - { name: script, mountPath: /script, readOnly: true }
          volumes:
            - name: script
              configMap:
                name: codex-oauth-refresh-script
                defaultMode: 0444
```

### E. Envoy AI Gateway Priority & Traffic-Class Policy (Arbiter `v0.1` Lua)

Requires `extensionApis.enableLua: true` on Envoy Gateway and `metricsRequestHeaderAttributes: "x-arbiter-traffic-class:arbiter.traffic_class"` on Envoy AI Gateway. Runs after token verification and before AI routing using monotone downgrade (`max(verified, self_reported)` — callers may lower priority, never escalate):

```yaml
# request-priority.yaml (matches Arbiter manifests/ai-gateway/request-priority.yaml)
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: EnvoyExtensionPolicy
metadata:
  name: request-priority
  namespace: inference
spec:
  targetRefs:
    - { group: gateway.networking.k8s.io, kind: Gateway, name: ai-gateway }
  lua:
    - type: Inline
      inline: |
        -- vLLM --scheduling-policy priority uses Unix nice ordering (lower = served first):
        --   -10 = interactive human / authorized resident agent
        --     0 = CI / Forgejo Actions batch jobs
        --    10 = evals / batch-deferrable
        --    20 = scheduled cron / opportunistic sweeps
        local interactive_issuers = {
          ["https://idm.foundry.example.internal/oauth2/openid/author-cli"] = true,
          ["https://idm.foundry.example.internal/oauth2/openid/ai-gateway-web"] = true,
          ["https://kubernetes.default.svc.cluster.local"] = true,
        }
        local actions_issuers = {
          ["https://git.foundry.example.internal/api/actions"] = true,
        }
        local self_reported = { ["forgejo-actions"] = 0, ["evals"] = 10, ["cron"] = 20 }

        function envoy_on_request(request_handle)
          local headers = request_handle:headers()
          local issuer = headers:get("client-issuer") or ""
          local client_name = string.lower(headers:get("client-name") or "")
          local vcs_event = string.lower(headers:get("vcs-event") or "")
          local vcs_wf = string.lower(headers:get("vcs-workflow-ref") or "")

          local verified = 0
          if interactive_issuers[issuer] then
            verified = -10
          elseif actions_issuers[issuer] then
            if vcs_event == "schedule" or vcs_wf:match("/workflows/cron%-") then
              verified = 20
            else
              verified = 0
            end
          end

          local reported = self_reported[client_name]
          local priority = verified
          if reported ~= nil and reported > priority then
            priority = reported
          end

          local traffic_class = priority < 0 and "interactive" or "batch"
          headers:replace("x-vllm-priority", tostring(priority))
          headers:replace("x-arbiter-traffic-class", traffic_class)
        end
```

### F. Client Wiring Quick Reference (`codex`, `pi`, `agy`, `claude`)

```bash
# 1. Codex CLI (personal Codex subscription or local Spark/Workstation via gateway)
OPENAI_BASE_URL="https://ai-gateway.foundry.example.internal/v1" \
OPENAI_API_KEY="$FOUNDRY_GATEWAY_TOKEN" \
codex exec --model "personal/codex-subscription/gpt-6.2-astra" "Reply OK."

# 2. Pi (extension selects /v1/responses, /v1/chat/completions, or /anthropic per model)
pi --provider ai-gateway --model "personal/codex-subscription/gpt-6.2-astra" -p "Reply OK."
pi --provider ai-gateway --model "personal/spark-cluster-0/GLM-5.3-Flash-EXL3" -p "Reply OK."

# 3. Claude Code (Anthropic Messages API; gateway strips Bearer and injects x-api-key)
ANTHROPIC_BASE_URL="https://ai-gateway.foundry.example.internal/anthropic" \
ANTHROPIC_AUTH_TOKEN="$FOUNDRY_GATEWAY_TOKEN" \
claude -p --model "personal/anthropic-api/claude-sonnet-5-5" "Reply OK."

# 4. Antigravity (agy) — point custom OpenAI/Anthropic provider profile at:
#    https://ai-gateway.foundry.example.internal/v1  (or /anthropic)
#    Interactive sessions use the author's device token (-10);
#    Foundry Actions / eval runs add header: Client-Name: forgejo-actions (0) or evals (10).
```

---

## 5. Standardized Benchmark PromQL & A/B Measurement Protocol

These queries back the three standardized Foundry benchmarks in [usecases.md](./usecases.md#5-standardized-foundry-measurement-benchmarks) (B1 Preemption & Backoff, B2 Static Website PRs, B3 JSON-Schema MCP Issue Templates).

### A. Benchmark B1 — Historical Missed-Preemption Windows & Interactive Response Time

1. **Historical Missed-Preemption Minutes (last 24h):** Counts minutes where the author was present (`human_present == 1`), requests were queued on `spark-node`, and TTFT p95 exceeded `15 s` — i.e., moments an unattended Actions/eval job *should* have been interrupted or backed off:
   ```promql
   sum_over_time(
     (
       (foundry_fleet:human_present == 1)
       and on () (max(vllm:num_requests_waiting) > 0)
       and on () (
         histogram_quantile(
           0.95,
           sum by (le) (rate(vllm:time_to_first_token_seconds_bucket[5m]))
         ) > 15
       )
     )[24h:1m]
   )
   ```
2. **Interactive Chat-Agent First-Reply Latency (p95 while Author Is Present):**
   ```promql
   histogram_quantile(
     0.95,
     sum by (le, agent, model) (
       rate(chat_agent_first_reply_seconds_bucket[15m])
     )
   ) and on () (foundry_fleet:human_present == 1)
   ```
3. **Idle-Backfill GPU Utilization (Harvested `$0` Capacity while Author Is Away):**
   ```promql
   (
     avg by (instance, gpu) (DCGM_FI_DEV_GPU_UTIL{job="dcgm"} / 100)
   ) and on () (foundry_fleet:human_present == 0)
   ```

### B. Benchmark B3 — Fast Workstation-GPU MCP Tool Calling (Warm VRAM + Error Rate)

1. **Warm Workstation Model TTFT p95 (`human_present == 1` — catches cold `llama-swap` thrash):**
   ```promql
   histogram_quantile(
     0.95,
     sum by (le, gen_ai_request_model) (
       rate(gen_ai_server_time_to_first_token_seconds_bucket{gen_ai_request_model=~"personal/workstation/.*"}[15m])
     )
   ) and on () (foundry_fleet:human_present == 1)
   ```
2. **MCP Server 4xx/5xx Error Rate (catches invalid tool payloads & schema drift):**
   ```promql
   sum by (envoy_cluster_name, envoy_response_code_class) (
     rate(envoy_cluster_upstream_rq_xx{envoy_cluster_name=~".*-mcp.*", envoy_response_code_class=~"4|5"}[15m])
   )
   /
   sum by (envoy_cluster_name) (
     rate(envoy_cluster_upstream_rq_xx{envoy_cluster_name=~".*-mcp.*"}[15m])
   )
   ```

### C. 15-Minute Controlled A/B Protocol (Reproducible Evidence)
1. **Arm A (Baseline — FIFO, no presence gate, default 2/4/8s client retries):** Run a 60s synthetic interactive chat probe alongside 1 Foundry `research-dag` + 1 eval matrix for 15 minutes. Record `chat_agent_first_reply_seconds` p50/p95, `missed_preemption_minutes_24h`, and failed/timed-out Actions jobs.
2. **Arm B (Priority `-10`/`0`/`10` + Presence Taint/Gate + `503`/`Retry-After` Harness Backoff + `max-parallel: 1`):** Repeat the exact same 15-minute load. Compare the delta on interactive response time (`< 15 s` target vs. `~300 s` FIFO tail), backoff recovery rate (`>= 99%`), and `workstation-gpu` MCP first-try validity (`>= 95%`, `< 5 s` p50).

---

## 6. Direct RustFS Analytics with DuckDB `httpfs` (HAR, ATIF-v1.8 & Parquet)

Because Foundry stores `foundry-pages` text artifacts raw by default (`ASSET_COMPRESS_TEXT=none`) and writes daily Forgejo snapshots as Zstd-compressed Parquet under `s3://foundry-lake/forgejo/dt=YYYY-MM-DD/`, DuckDB (`v1.5.4+`) can query live browser HARs, `ATIF-v1.8` trajectories, and Forgejo operational history directly over S3 without downloading archives.

### A. Session Setup (`httpfs` Secret)

```sql
INSTALL httpfs;
LOAD httpfs;

-- Local development RustFS (HTTP)
CREATE OR REPLACE SECRET rustfs (
  TYPE S3,
  KEY_ID 'foundry',
  SECRET 'foundry-dev-secret',
  ENDPOINT '127.0.0.1:9000',
  URL_STYLE 'path',
  USE_SSL false
);

-- Production RustFS over TLS (replace endpoint & inject credentials out-of-band)
-- CREATE OR REPLACE SECRET rustfs (
--   TYPE S3,
--   KEY_ID getenv('RUSTFS_ACCESS_KEY'),
--   SECRET getenv('RUSTFS_SECRET_KEY'),
--   ENDPOINT 's3.foundry.example.internal',
--   URL_STYLE 'path',
--   USE_SSL true
-- );
```

### B. Querying Playwright HARs (`s3://foundry-pages/.../network.har`)

Inspect HTTP status distributions and TTFB (`timings.wait`) directly from `content: "omit"` HAR files:

```sql
WITH entries AS (
  SELECT unnest(log.entries) AS e
  FROM read_json_auto(
    's3://foundry-pages/**/network.har',
    maximum_object_size = 67108864
  )
)
SELECT
  e.request.method AS method,
  e.response.status AS status,
  COUNT(*) AS requests,
  ROUND(quantile_cont(e.timings.wait, 0.50), 2) AS ttfb_p50_ms,
  ROUND(quantile_cont(e.timings.wait, 0.95), 2) AS ttfb_p95_ms
FROM entries
GROUP BY method, status
ORDER BY requests DESC;
```

> **Compression note:** If an overlay overrides `ASSET_COMPRESS_TEXT=gzip`, DuckDB `httpfs` does **not** sniff HTTP `Content-Encoding: gzip`; pass `compression = 'gzip'` explicitly to `read_json_auto(...)`.

### C. Querying `ATIF-v1.8` Trajectories (`s3://foundry-pages/**/atif*.json`)

Aggregate eval and workflow trajectories across runs using `union_by_name = true` so optional schema extensions (`extra.*`) merge cleanly:

```sql
SELECT
  filename,
  schema_version,
  session_id,
  agent.name AS agent_name,
  agent.model_name AS model_name,
  len(steps) AS step_count,
  final_metrics.total_prompt_tokens AS prompt_tokens,
  final_metrics.total_completion_tokens AS completion_tokens
FROM read_json_auto(
  's3://foundry-pages/**/atif*.json',
  union_by_name = true,
  filename = true
)
ORDER BY filename DESC
LIMIT 50;
```

### D. Querying Daily Forgejo Parquet Snapshots (`s3://foundry-lake/forgejo/dt=*/`)

Read date-partitioned snapshots produced by `examples/daily-duckdb-sync/sync.mjs` with Hive partition pruning (`dt`):

```sql
-- Daily Forgejo Actions run counts by status across snapshots
SELECT
  dt,
  status,
  COUNT(*) AS runs
FROM read_parquet(
  's3://foundry-lake/forgejo/dt=*/action_run.parquet',
  hive_partitioning = true
)
GROUP BY dt, status
ORDER BY dt DESC, runs DESC;

-- Latest snapshot: issues and releases per repository
WITH latest AS (
  SELECT max(dt) AS dt
  FROM read_parquet(
    's3://foundry-lake/forgejo/dt=*/repository.parquet',
    hive_partitioning = true
  )
)
SELECT
  r.owner_name || '/' || r.name AS repo,
  COUNT(DISTINCT i.id) AS issue_count,
  COUNT(DISTINCT rel.id) AS release_count
FROM read_parquet('s3://foundry-lake/forgejo/dt=*/repository.parquet', hive_partitioning = true) r
JOIN latest l ON r.dt = l.dt
LEFT JOIN read_parquet('s3://foundry-lake/forgejo/dt=*/issue.parquet', hive_partitioning = true) i
  ON i.repo_id = r.id AND i.dt = l.dt
LEFT JOIN read_parquet('s3://foundry-lake/forgejo/dt=*/release.parquet', hive_partitioning = true) rel
  ON rel.repo_id = r.id AND rel.dt = l.dt
GROUP BY repo
ORDER BY repo;
```

### D. 30-Second Intervals & Last-X-Minutes Local Development Macro

Using a **30-second Silver base grain** (`s3://foundry-lake/silver/metrics_30s/dt=*/data.parquet`, matching Prometheus's 30 s scrape cadence) with DuckDB's `time_bucket(INTERVAL '...', ts)` lets you query any natural interval (`30 seconds`, `5 minutes`, `1 day`, `1 week`) or inspect the **last X minutes** during local development without separate rollup tables:

```sql
-- Reusable natural-interval macro (30s base grain -> any window)
CREATE OR REPLACE MACRO foundry_usage(every_interval, past_window) AS TABLE (
  SELECT
    time_bucket(every_interval, bucket_30s)                                        AS period,
    model,
    repo,
    SUM(requests)                                                                  AS requests,
    SUM(prompt_tokens + completion_tokens)                                         AS total_tokens,
    SUM(cached_tokens)                                                             AS cached_tokens,
    ROUND(SUM(cached_tokens) * 1.0 / NULLIF(SUM(prompt_tokens), 0), 3)             AS cache_hit_ratio,
    ROUND(SUM(cost_usd), 4)                                                        AS cost_usd,
    ROUND(AVG(human_present), 2)                                                   AS human_present_ratio,
    ROUND(QUANTILE_CONT(duration_ms_p95, 0.95), 0)                                 AS p95_ms
  FROM read_parquet('s3://foundry-lake/silver/metrics_30s/dt=*/data.parquet', hive_partitioning = true)
  WHERE bucket_30s >= NOW() - past_window
  GROUP BY 1, 2, 3
  ORDER BY 1 DESC, total_tokens DESC
);

-- Local dev loop: last 15 minutes at 30-second resolution (swap '15 minutes' -> '5 minutes' / '60 minutes')
SELECT * FROM foundry_usage(INTERVAL '30 seconds', INTERVAL '15 minutes');

-- Operational panel: every 5 minutes over the last 6 hours
SELECT * FROM foundry_usage(INTERVAL '5 minutes', INTERVAL '6 hours');

-- Weekly trend: every week over the last 12 weeks
SELECT * FROM foundry_usage(INTERVAL '1 week', INTERVAL '12 weeks');
```

To inspect the **last X minutes directly from raw ATIF-v1.8 JSON** on RustFS during local development (before a Silver sync runs):

```sql
-- Last 15 minutes of raw ATIF-v1.8 token burn & tool calls (schema-resilient across all harnesses)
WITH raw_sessions AS (
  SELECT
    session_id,
    CAST(steps[1]->>'$.timestamp' AS TIMESTAMPTZ)                                  AS started_at,
    COALESCE(agent->>'$.model_name', 'unknown')                                    AS model,
    COALESCE(extra->>'$.repo', 'local')                                            AS repo,
    COALESCE(CAST(final_metrics->>'$.total_prompt_tokens'     AS BIGINT), 0)       AS prompt_tokens,
    COALESCE(CAST(final_metrics->>'$.total_cached_tokens'     AS BIGINT), 0)       AS cached_tokens,
    COALESCE(CAST(final_metrics->>'$.total_completion_tokens' AS BIGINT), 0)       AS completion_tokens,
    COALESCE(CAST(final_metrics->>'$.total_cost_usd'          AS DOUBLE), 0)       AS cost_usd
  FROM read_json(
    's3://foundry-pages/**/atif*.json',
    format = 'auto',
    columns = {session_id: 'VARCHAR', agent: 'JSON', steps: 'JSON[]', final_metrics: 'JSON', extra: 'JSON'}
  )
)
SELECT
  time_bucket(INTERVAL '30 seconds', started_at)                                   AS bucket_30s,
  model,
  repo,
  COUNT(*)                                                                         AS sessions,
  SUM(prompt_tokens + completion_tokens)                                           AS total_tokens,
  SUM(cached_tokens)                                                               AS cached_tokens,
  ROUND(SUM(cost_usd), 4)                                                          AS cost_usd
FROM raw_sessions
WHERE started_at >= NOW() - INTERVAL '15 minutes'
GROUP BY 1, 2, 3
ORDER BY 1 DESC, total_tokens DESC;
```

### E. Averaged Tokens Burned Each Month (Per Day & Per Session)

```sql
-- Monthly token burn: total, cached, cache-hit ratio, daily average, and per-session average
WITH daily AS (
  SELECT
    CAST(bucket_30s AS DATE)                                                       AS dt,
    date_trunc('month', bucket_30s)::DATE                                          AS month,
    model,
    SUM(requests)                                                                  AS sessions,
    SUM(prompt_tokens)                                                             AS prompt_tokens,
    SUM(cached_tokens)                                                             AS cached_tokens,
    SUM(prompt_tokens + completion_tokens)                                         AS total_tokens,
    SUM(cost_usd)                                                                  AS cost_usd
  FROM read_parquet('s3://foundry-lake/silver/metrics_30s/dt=*/data.parquet', hive_partitioning = true)
  GROUP BY 1, 2, 3
)
SELECT
  month,
  model,
  COUNT(DISTINCT dt)                                                               AS active_days,
  SUM(sessions)                                                                    AS total_sessions,
  SUM(total_tokens)                                                                AS month_total_tokens,
  ROUND(AVG(total_tokens), 0)                                                      AS avg_tokens_per_active_day,
  ROUND(SUM(total_tokens) * 1.0 / NULLIF(SUM(sessions), 0), 0)                     AS avg_tokens_per_session,
  SUM(cached_tokens)                                                               AS month_cached_tokens,
  ROUND(SUM(cached_tokens) * 1.0 / NULLIF(SUM(prompt_tokens), 0), 3)               AS cache_hit_ratio,
  ROUND(SUM(cost_usd), 2)                                                          AS month_cost_usd
FROM daily
GROUP BY 1, 2
ORDER BY month DESC, month_total_tokens DESC;
```

### F. Time-Snapshot-Aware Database Queries (As-Of, Monthly/Yearly & Diff)

Because `dt=YYYY-MM-DD` partitions prune S3 keys automatically, DuckDB supports point-in-time `"as of"` queries, month-end/year-end snapshots, and snapshot diffs directly over RustFS Parquet:

```sql
-- 1. Point-in-time "as of" snapshot macro
CREATE OR REPLACE MACRO forgejo_issues_as_of(as_of_date) AS TABLE (
  SELECT *
  FROM read_parquet('s3://foundry-lake/forgejo/dt=*/issue.parquet', hive_partitioning = true)
  WHERE dt = (
    SELECT MAX(dt)
    FROM read_parquet('s3://foundry-lake/forgejo/dt=*/issue.parquet', hive_partitioning = true)
    WHERE dt <= as_of_date
  )
);

-- Open backlog as the database looked on a given date
SELECT id, name, is_closed
FROM forgejo_issues_as_of(DATE '2026-11-15')
WHERE is_closed = false;

-- 2. Monthly (or swap 'month' -> 'year' for yearly) database snapshots
WITH snap_dates AS (
  SELECT date_trunc('month', dt)::DATE AS period, MAX(dt) AS snap_dt
  FROM read_parquet('s3://foundry-lake/forgejo/dt=*/issue.parquet', hive_partitioning = true)
  GROUP BY 1
)
SELECT
  s.period,
  s.snap_dt,
  COUNT(i.id)                                      AS total_issues,
  SUM(CASE WHEN i.is_closed THEN 1 ELSE 0 END)     AS closed_issues,
  SUM(CASE WHEN NOT i.is_closed THEN 1 ELSE 0 END) AS open_backlog
FROM snap_dates s
JOIN read_parquet('s3://foundry-lake/forgejo/dt=*/issue.parquet', hive_partitioning = true) i
  ON i.dt = s.snap_dt
GROUP BY 1, 2
ORDER BY 1;

-- 3. Snapshot diff between two dates (created / closed / reopened / updated)
SELECT
  COALESCE(prev.id, curr.id)     AS issue_id,
  COALESCE(curr.name, prev.name) AS title,
  CASE
    WHEN prev.id IS NULL THEN 'created'
    WHEN curr.id IS NULL THEN 'deleted'
    WHEN prev.is_closed <> curr.is_closed THEN CASE WHEN curr.is_closed THEN 'closed' ELSE 'reopened' END
    ELSE 'updated'
  END AS change_type
FROM forgejo_issues_as_of(DATE '2026-11-30') prev
FULL OUTER JOIN forgejo_issues_as_of(DATE '2026-12-23') curr USING (id)
WHERE prev.id IS NULL OR curr.id IS NULL OR prev.is_closed <> curr.is_closed;
```

> **DuckLake upgrade note:** When running the consolidated **One Postgres + One RustFS** stack with DuckLake, `forgejo_issues_as_of(...)` simplifies to native SQL time-travel: `SELECT * FROM ducklake.forgejo_issues AT (TIMESTAMP => '2026-11-15 00:00:00');`.

---

## 7. OCI Registry, Buildx (`type=s3` / `type=registry`) & Nix S3 Cache Operations

### A. Verify Forgejo OCI Container Registry Backed by RustFS (`foundry-registry`)

```bash
source .local/dev-auth.env

# 1. Confirm OCI v2 endpoint responds (GET /v2/ — 401 Unauthorized with Bearer challenge is healthy)
curl -sS -D - -o /dev/null "${FORGEJO_URL}/v2/" | grep -iE '^(HTTP/|Www-Authenticate:|Docker-Distribution-Api-Version:)'

# 2. Authenticate with Forgejo admin/bot token and verify catalog/push access
echo "${FORGEJO_TOKEN}" | docker login 127.0.0.1:3000 -u foundry-admin --password-stdin

# 3. Run the live compression + SigV4 presigned-URL benchmark against local RustFS
pnpm bench:cache

# 4. (Optional) Start the local pull-through OCI mirror (docker.io -> RustFS `foundry-mirror`)
docker compose -f compose/compose.yaml --profile mirror up -d
curl -sS -D - -o /dev/null http://127.0.0.1:5000/v2/ | grep -iE '^(HTTP/|Docker-Distribution-Api-Version:)'
```

In downstream Kubernetes overlays, configure Forgejo to isolate OCI/package blobs into `foundry-registry`:

```yaml
env:
  - name: FORGEJO__packages__ENABLED
    value: "true"
  - name: FORGEJO__storage.packages__STORAGE_TYPE
    value: minio
  - name: FORGEJO__storage.packages__MINIO_ENDPOINT
    value: rustfs.foundry.svc.cluster.local:9000
  - name: FORGEJO__storage.packages__MINIO_BUCKET
    value: foundry-registry
  - name: FORGEJO__storage.packages__MINIO_USE_SSL
    value: "false"
  # Set "true" only when pull clients can reach RustFS directly (offloads Forgejo pod RAM/CPU);
  # keep "false" when RustFS is cluster-private behind Envoy Gateway.
  - name: FORGEJO__storage.packages__SERVE_DIRECT
    value: "false"
```

### B. Docker Buildx Cache on Forgejo Actions (Replacing Broken `type=gha`)

> **Do not use `type=gha` on Forgejo Actions:** BuildKit `>= v0.20` / Buildx `>= v0.21` require GitHub's Cache Service v2 (`ACTIONS_RESULTS_URL` + Twirp SAS), which Forgejo's runner cache server does not implement. Use `type=s3` (RustFS `foundry-cache`) or `type=registry` (Forgejo OCI `foundry-registry`) with a `docker-container` or `kubernetes` builder.

**Option 1 — Direct RustFS S3 Buildx Cache (`type=s3`, Foundry default — pre-exported in `.local/dev-auth.env`):**

```bash
source .local/dev-auth.env

# One-time builder setup (required: default `docker` driver does not support `type=s3`)
docker buildx create --name foundry-builder --driver docker-container --use

# Build with zstd-compressed max-mode cache stored in RustFS `foundry-cache/buildx/`
docker buildx build \
  --builder foundry-builder \
  --cache-from "${BUILDX_CACHE_FROM},name=my-service" \
  --cache-to   "${BUILDX_CACHE_TO},name=my-service" \
  --output "type=image,name=127.0.0.1:3000/foundry-admin/my-service:latest,push=true,compression=zstd,oci-mediatypes=true,force-compression=true" \
  .
```

**Option 2 — Forgejo OCI Registry Buildx Cache (`type=registry`, zero S3 credentials in CI):**

```bash
docker buildx build \
  --builder foundry-builder \
  --cache-from "type=registry,ref=127.0.0.1:3000/foundry-admin/my-service:buildcache" \
  --cache-to   "type=registry,ref=127.0.0.1:3000/foundry-admin/my-service:buildcache,mode=max,compression=zstd,oci-mediatypes=true,image-manifest=true" \
  --tag "127.0.0.1:3000/foundry-admin/my-service:latest" \
  --push .
```

### C. Nix Binary Cache on RustFS (`foundry-cache/nix`)

**Tier 0 — Zero-Daemon Native Nix S3 Store (push & pull directly against RustFS):**

```bash
# 1. Generate a one-time Nix cache signing keypair (keep secret key in cluster/CI secrets)
nix key generate-secret --key-name foundry-cache-1 > .local/nix-cache.sec
nix key convert-secret-to-public < .local/nix-cache.sec > .local/nix-cache.pub

# 2. Push a derivation closure from CI into RustFS (`foundry-cache/nix`) with zstd compression
AWS_ACCESS_KEY_ID="${RUSTFS_ACCESS_KEY:-foundry}" \
AWS_SECRET_ACCESS_KEY="${RUSTFS_SECRET_KEY:-foundry-dev-secret}" \
nix copy \
  --to "s3://${RUSTFS_CACHE_BUCKET:-foundry-cache}/nix?endpoint=127.0.0.1:9000&scheme=http&region=us-east-1&compression=zstd&write-nar-listing=1&ls-compression=zstd&secret-key=$(pwd)/.local/nix-cache.sec" \
  .#default

# 3. Consume from developer workstations or CI runners via nix.conf / extra-substituters
nix build .#default \
  --extra-substituters "s3://${RUSTFS_CACHE_BUCKET:-foundry-cache}/nix?endpoint=127.0.0.1:9000&scheme=http&region=us-east-1" \
  --extra-trusted-public-keys "$(cat .local/nix-cache.pub)"
```

**Tier 1 — Multi-Tenant / Chunk-Dedup Upgrade (Attic on One Postgres + One RustFS):**
- Point Attic's `[database]` at Foundry's existing PostgreSQL (`attic` database) and `[storage]` (`type = "s3"`) at RustFS (`bucket = "foundry-cache"`, `endpoint = "http://rustfs.foundry.svc.cluster.local:9000"`, `region = "us-east-1"`). This adds NAR chunk deduplication, automatic LRU garbage collection, and per-repo JWT push tokens without introducing a third storage primitive.


