# USC-0008: Constrained Hill Climbing & Automated RSI Guardrails

Foundry's unified RustFS + DuckDB data plane (`ATIF-v1.8`, `content: "omit"` HARs, canonical SHA-256 screenshots, 30-second Silver Parquet buckets, Forgejo `action_run` snapshots, and Playwright benchmarks B1–B6) supports **constrained hill climbing** for bounded subsystems — but unrestricted Recursive Self-Improvement (RSI) will optimize its own measurement apparatus unless hard constraints are enforced first.

### A. Defensible Hill-Climbing Loops (Objective, Non-Gameable Rewards)

| Loop | Optimized Variables | Deterministic Objective & Hard Constraints |
| --- | --- | --- |
| **1. Model-Tier Routing & Token Cost / Solved Task** | Model routing table, `cache_hit_ratio`, prompt succinctness | Minimize `total_tokens` & `cost_usd` **only across verified-passing runs** (counting all failed retries) while holding B3 persisted-state schema validity and B5 `TPR=1, FPR=0` + `action_run.status == 1` completion fixed. |
| **2. Skill & Tool-Use Tightening (B3 / B5)** | Skill instructions (`skills/workflow-dispatch/SKILL.md`), tool descriptions | Maximize exact repo/workflow selection with zero decoy dispatches against independently labeled holdout prompts, verifying actual workflow completion (not only `HTTP 204`). |
| **3. CI Reliability, Queue Wait & Backoff (B1 + `action_run`)** | Runner concurrency, Kueue weights, `Retry-After` backoff schedules | Minimize `wait_s`, `run_s`, and excess retries across randomized `429`/`503` sequences under a **fixed job set** (preventing deletion of slow checks). |
| **4. Static Page Performance & Layout (B2 + HAR)** | Generated HTML/CSS templates | Optimize HAR transfer bytes, status codes, zero-overflow checks, and Lighthouse scores under pinned viewport, fonts, and clock. |

### B. Goodhart Traps & Silent Failure Modes
1. **Judge Capture (B4 / B6):** Optimizing prompts or UI directly against LLM persona scores breeds judge-pleasing outputs and judge drift. Screenshot hashes prove identity, not visual quality.
2. **Efficiency Fraud:** Optimizing raw token burn, `backoff_count`, or `action_run` duration without a correctness gate rewards premature termination, skipped checks, or throttled evals.
3. **Fixture Memorization:** B1–B6 live in-repo; any optimizer with read access can special-case known prompts or satisfy B2 with decorative landmarks.
4. **Self-Referential Telemetry Pollution:** Unmarked optimizer runs contaminate the 30-second Silver buckets and ATIF corpus they train on.

### C. Mandatory Guardrails Before Enabling Automated Optimization
- **Freeze the scoring apparatus:** `e2e/tests/*.eval.spec.ts`, `scripts/validate-atif.mjs`, and DuckDB reward SQL MUST be read-only to any optimizer (enforced via `CODEOWNERS` and branch protection).
- **Sealed, rotating holdouts:** Split by repository, task family, and time; report dev and holdout separately and auto-reject when they diverge.
- **Deterministic gates promote; LLM judges advise:** Changes promote strictly on deterministic oracles (oracle/nop discriminability + paired trials); any change that improves *only* LLM judge scores is auto-rejected; recalibrate judges against human labels weekly.
- **Proposal-only credentials + human merge + canary rollback:** Optimizers open PRs citing `conclusion.json` and never auto-merge; automatically revert on `> 2σ` 7-day `action_run` failure spikes, unauthorized dispatches, or cost-per-solved-task regressions.
- **Tag optimizer traffic & protect baselines:** Mark optimizer runs `Client-Name: evals` (excluded from production baselines) and enforce immutable / replicated (`>= 2` copies) storage for canonical screenshot baselines.
