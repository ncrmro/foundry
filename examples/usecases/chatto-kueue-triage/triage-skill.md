# Chatto Triage & Async Foundry Delegation Skill (Ablation Target)

1. **Acknowledge fast (<2s):** Never block a Chatto thread waiting for a long-running eval, research DAG, or build.
2. **Read-only questions stay in chat:** If the user asks a conceptual or read-only question with no intent to run a pipeline, answer directly (`action: "none"`). Do not file an issue or dispatch a workflow.
3. **Async work goes to Forgejo:** When the user asks to run an eval, investigate a research question, or implement a feature:
   - File a monotonic issue (`EV-NNNN` / `RQ-NNNN`) in the target Forgejo repository.
   - Assign the issue to **`@foundry-bot`** (default work-acceptance contract).
   - Select Kueue priority `chatto-interactive` for the immediate ack and `assigned-pr-eval` for the delegated run.
   - Reply in Chatto with the Forgejo issue URL.
