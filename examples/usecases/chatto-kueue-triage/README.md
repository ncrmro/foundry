# Presence-Aware Kueue Preemption & Fast Chatto Triage

> **Progressive-disclosure reference contract** ([`USC-0021`](../../../docs/usecases/USC-0021-presence-aware-kueue-chatto-triage.md)): Chatto and Kueue are optional downstream integrations, not supported Compose services. Fixtures are validated offline by `pnpm validate:usecases`, and the Forgejo `@foundry-bot` assignment intake is verified live in [`e2e/tests/agent-native-intake.spec.ts`](../../../e2e/tests/agent-native-intake.spec.ts).

## Contents

- [`bot-bootstrap.yaml`](bot-bootstrap.yaml) — Declarative Chatto bootstrap separating one-time `bootstrap_admin` credentials (room/webhook provisioning) from the least-privilege `runtime_bot` account, plus Kueue `WorkloadPriorityClass` contract (`chatto-interactive` > `assigned-pr-eval` > `background-batch`).
- [`triage-skill.md`](triage-skill.md) — Sanitized Chatto triage & async delegation skill instructions (adapted for ablation testing).
- [`ablation-cases.json`](ablation-cases.json) — Positive (async Forgejo delegation + fast ack) and negative (read-only direct answer) test prompts for `baseline` vs. `with-skill` evaluation.
