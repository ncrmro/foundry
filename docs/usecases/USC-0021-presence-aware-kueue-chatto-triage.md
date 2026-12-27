# USC-0021: Presence-Aware Kueue Preemption & Fast Chatto Triage (Reference Example + Skill Ablation)

> **Progressive-disclosure reference contract:** Kueue and Chatto are optional downstream integrations, not supported Foundry Compose services (`AGENTS.md` §1). This use case documents the portable contract and provides validated ablation fixtures (`pnpm validate:usecases`).

Keep ChatOps responsive when a human mentions a bot in Chatto while background evals and GPU workloads run across a heterogeneous fleet (always-on control plane, preemptible admin workstation GPU, and dedicated inference/ARM64 node).

## Trigger & Flow

1. **Fast Chatto ack (<2s):** An incoming Chatto `@mention` classifies intent:
   - **Read-only question:** Answer directly in chat (`action: "none"`, zero Forgejo issue spam).
   - **Async work (eval, feature, research question):** File a monotonic issue (`EV-NNNN` / `RQ-NNNN`), assign it to `@foundry-bot`, and reply immediately in Chatto with the issue link.
2. **Fleet presence & admin-taint Kueue preemption:**
   - Assigns a `WorkloadPriorityClass` tier:
     - `chatto-interactive` (`1000`, non-preemptible) — fast user-facing triage/acks
     - `assigned-pr-eval` (`500`) — `@foundry-bot`-assigned issue/PR runs
     - `background-batch` (`100`, preemptible) — scheduled ablations, Code Reaper, nightly ETL
   - When admin presence is detected on the workstation node (workstation taint active), `background-batch` workloads yield immediately and spill to the always-on or dedicated GPU/ARM64 flavor.
3. **Skill ablation:** Evaluates a sanitized triage/delegation skill (`baseline` vs. `with-skill`) on both positive (delegation) and negative (read-only) Chatto prompts to measure routing precision and false-dispatch rate.

## Storage & Security Boundaries

- **Chat stays thin:** Scope, decisions, and `ATIF-v1.8` evidence live on Forgejo issues/PRs and RustFS—never buried in ephemeral chat history.
- **No private identifiers:** Example payloads use generic host/queue names (`workstation-gpu`, `inference-gpu`, `control-plane`).

## Reference Implementation & Verification

- **Upstream Scheduling & Arbitration Contract:** **Arbiter** (`ncrmro/arbiter` — 4-tier Kueue `v1beta2` `interactive-high > ci-batch > batch-deferrable > cron-low`, `arbiter-interactive`/`arbiter-batch` pod `PriorityClass`es, two-step `Node` + `ResourceFlavor.spec.nodeTaints` Presence Gate, and `examples/flux/`).
- **Keystone Cluster Implementation:** **`ks.systems/services`** (`services/foundry-kueue/` + `services/foundry-kueue/alerts/`), adopted by downstream fleet overlays.
- **Use-Case Example:** [`examples/usecases/chatto-kueue-triage/`](../../examples/usecases/chatto-kueue-triage/README.md).
- **Fixture Validation:** Validated offline by `pnpm validate:usecases`; live Forgejo `@foundry-bot` assignment handoff verified by [`e2e/tests/agent-native-intake.spec.ts`](../../e2e/tests/agent-native-intake.spec.ts).
