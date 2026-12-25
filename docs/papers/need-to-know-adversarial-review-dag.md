# Need-to-Know Adversarial Review DAGs: Split-Privilege Context Isolation, Deterministic Re-Hydration, and Pluggable Multi-Harness Execution in Self-Hosted CI

**Status:** Technical Paper (Preprint)  
**Repository Artifacts:** `USC-0025`, `USC-0026`, `EV-0250`, `schemas/workflows/adversarial-review.schema.json`, `actions/n2k-preflight/`, `actions/adversarial-review/`, `actions/agent-cell/`

---

## Abstract

Software and hardware teams increasingly rely on LLM-driven code, design, and specification reviews inside CI/CD pipelines, yet standard CI workflows expose entire repositories, private product specifications, and runner credentials to every job. Prompt-only redaction is insufficient because CI workers also read checked-out workspace files and inherited environment variables.

We present the **Need-to-Know (N2K) Adversarial Review DAG** (`adversarial-review-v1`), a schema-validated, dual-mode CI contract that executes identically in **self-hosted-only (`local-only`)** mode and **split-privilege delegated (`n2k-delegated`)** mode. Before any external Stage 2 job runs, a local Stage 1 orchestrator enforces a monotonic disclosure lattice (`local-only < sanitized-external-ok`), narrows prompts and rubrics, stages only allowlisted files and scrubbed environment variables into a `run_id`-namespaced payload directory hashed by `manifest_sha256`, and runs a fail-closed four-surface preflight (`actions/n2k-preflight`). Stage 2 workers (`propose` and `critique`) execute across pluggable agent harnesses (`http`, `pi`, `claude`, `codex`, `agy`) with stripped job credentials and zero access to the private vault. Stage 3 deterministically re-hydrates opaque tokens locally, runs a fail-closed domain verifier, and emits `ATIF-v1.8` trajectories and `eval-dag-v1` graphs for DuckDB analytics.

We demonstrate the architecture on an end-to-end **ESP32 Air Quality Monitor** hardware DAG—delegating a blind 3D-printed enclosure (Tier 2 de-identified) and a reusable COTS cooling fan intake (Tier 1 narrowed) before local Stage 3 geometric verification—and define the `EV-0250` evaluation suite to measure privacy, quality, performance, and smaller-model lift. All deterministic security, schema, hardware-clearance, DuckDB, and local `nektos/act` workflow gates pass; live-model benchmark thresholds are explicitly separated as unmeasured evaluation targets.

---

## 1. Introduction & Threat Model

Autonomous review and design workflows in CI face a structural tension:

1. **Over-privileged workers:** A conventional CI job checks out the full repository and inherits forge tokens, cloud keys, and private specifications. Delegating such a job to an external model provider—or even a less-trusted runner—leaks proprietary context and credentials.
2. **Context bloat degrades smaller models:** Feeding a full multi-component repository (`Tier 0`) to a small self-hosted model (`4B–9B`) increases time-to-first-token (TTFT), cost, and distraction from irrelevant subsystems.

### Threat Model

We consider four concrete leakage surfaces in CI-hosted agent workflows:

| Surface | Failure Mode | Mitigation in `adversarial-review-v1` |
| --- | --- | --- |
| **Prompt & rubric** | Sensitive product names, internal IDs, or secrets appear in task prompts or critique rubrics. | Stage 1 Tier 2 de-identification + `n2k-preflight` regex/forbidden-term scan across both prompt and rubric. |
| **Workspace filesystem** | Parent repo checkout, symlinks, dotfiles (`.env`), binary/UTF-16 payloads, or `classification: "local-only"` files leak into Stage 2. | Disjoint `local-vault/` vs. `stage2-payload/`; strict allowlist (fail-closed even when empty); symlink, dotfile, NUL/UTF-16, and JSON classification blocking; `manifest_sha256` verification. |
| **Environment & secrets** | Forgejo/GitHub PATs, S3 keys, OIDC tokens, or `LOCAL_OPENAI_API_KEY` fall through into delegated jobs or CLI `argv`. | Explicit `allowlisted_env` scrubbing (`stage2-env.json`), non-falling-through workflow secret expressions, `STRIPPED_ENV` filtering in `harness.mjs`, and env-only token injection (never `argv`). |
| **Policy & model routing** | Overrides weaken `local-only` to external egress, or eval-only models run in production `usage` jobs. | Monotonic lattice (`local-only < sanitized-external-ok`) and per-purpose model allowlists (`n2k.purpose_model_allowlists[purpose]`). |

---

## 2. Architecture & Formal Invariants

### 2.1 Context Disclosure Tiers

- **Tier 0 (`tier0-full-context`):** Full private repository and product specification. Strictly `local-only`.
- **Tier 1 (`tier1-narrowed`):** Generic or COTS subtask stripped of parent product, organization, and DAG metadata.
- **Tier 2 (`tier2-deidentified`):** Proprietary geometry or interfaces replaced by opaque tokens (e.g., `KEEP_001`, `PORT_A`) backed by a local-only re-hydration map in `local-vault/stage1-vault.json`.

### 2.2 Dual-Mode 3-Stage DAG

The same Draft 2020-12 JSON Schema request ([`adversarial-review.schema.json`](../../schemas/workflows/adversarial-review.schema.json)) executes in both `local-only` and `n2k-delegated` modes:

```text
Stage 1: prepare (Local)
  ├── Validate schema + monotonic boundary lattice (local-only < sanitized-external-ok)
  ├── Narrow prompt/rubric + stage allowlisted_files into stage2-payload/
  ├── Vault Tier 2 token_map in disjoint local-vault/stage1-vault.json
  ├── Run 4-surface fail-closed actions/n2k-preflight (deletes stage2-payload/ on failure)
  └── Compute manifest_sha256 over stage2-bundle.json + stage2-env.json + staged files
        │
        ▼
Stage 2a: propose ──► Stage 2b: critique (Local OR Isolated Delegated Runner)
  ├── Verify manifest_sha256 before reading payload or calling any LLM
  ├── Execute via pluggable harness (http | pi | claude | codex | agy)
  └── Write outputs to stage2-output/ (zero access to local-vault/ or forge tokens)
        │
        ▼
Stage 3: adjudicate (Local)
  ├── Deterministically re-hydrate Tier 2 tokens (longest-first boundary match)
  ├── Compute rehydration_fidelity = rehydrated / required (fail-closed on dropped tokens)
  ├── Run required deterministic verifier (fail-closed if missing or rejected)
  └── Emit result.json (data_boundary: local-only), ATIF-v1.8, and eval-dag-v1
```

### 2.3 Pluggable Multi-Harness Execution & Markdown Persona Fan-Out

To avoid coupling CI workflows to a single model client, [`actions/agent-cell/harness.mjs`](../../actions/agent-cell/harness.mjs) provides a shared, pure command builder and runner supporting `http` (default OpenAI-compatible `fetch`) alongside four CLI harnesses (`pi`, `claude`, `codex`, `agy`):

- **Zero-`argv` credentials:** API/gateway tokens are passed strictly through environment variables (`ANTHROPIC_AUTH_TOKEN`, `AI_GATEWAY_BEARER_TOKEN`), never command-line arguments.
- **Credential stripping:** `buildStrippedEnv()` removes `FORGEJO_TOKEN`, `GITHUB_TOKEN`, `ACTIONS_ID_TOKEN_*`, `LOCAL_OPENAI_API_KEY`, `DELEGATED_OPENAI_API_KEY`, and `AWS_*`/`S3_*` before spawning any CLI binary.
- **Fail-closed execution:** Missing binaries (`ENOENT`), non-zero exit codes, or unsupported tool restrictions (e.g., `tools=none` on `codex`/`agy`) terminate immediately.

In [`persona-panel.yaml`](../runbooks/k8s/base/files/persona-panel.yaml) (`USC-0026`), a low-code `plan` job parses [`docs/personas.md`](../personas.md) (`## <Title> (\`<slug>\`)` sections, rejecting duplicate slugs) into a `persona × harness` matrix, delegates each parallel cell to `actions/agent-cell`, and reduces all receipts into a single `ATIF-v1.8` trajectory.

---

## 3. Case Study: Blind Hardware Subtask Delegation

[`examples/usecases/n2k-air-quality-enclosure/`](../../examples/usecases/n2k-air-quality-enclosure/README.md) demonstrates N2K delegation on a multi-component **ESP32 Air Quality Monitor** combining a Seeed XIAO ESP32-S3, a Sensirion SCD41 CO₂ breakout, and a Noctua NF-A4x20 5V PWM axial fan:

1. **Private Source (`private/product-spec.json`, `classification: "local-only"`):** Remains strictly in local Stage 1/3; attempting to stage it in `n2k-delegated` mode triggers immediate fail-closed rejection.
2. **Subtask A — Blind 3D-Printed Enclosure (Tier 2 De-ID):** Receives only `mechanical-interface.json` (`KEEP_001/002/003`, `PORT_A/B/C`, wall/tolerance/airflow envelopes) with zero mention of ESP32, SCD41, CO₂, Noctua, or product/org names.
3. **Subtask B — Reusable COTS Fan Part (Tier 1 Narrowed):** Models the Noctua NF-A4x20 5V PWM (`40.0 × 40.0 × 20.0 mm` bare / `40.0 × 40.0 × 22.0 mm` with anti-vibration pads, `32.0 × 32.0 mm` mounting pitch) with unmeasured sub-dimensions recorded explicitly in `unknowns[]` (honoring the missing-measurement stop rule) and zero knowledge of the parent product.
4. **Stage 3 — Local Re-Hydration & Deterministic Verification:** Re-hydrates all opaque tokens (`rehydration_fidelity = 1.0`) and runs [`verify-assembly.mjs`](../../examples/usecases/n2k-air-quality-enclosure/verify-assembly.mjs), checking 3D solid clash (`0.0 mm³` across 10 parts), 4 mm header recess clearance, inner-box containment, physical mounts, port keepouts, cable corridors, and intake → sensor → exhaust airflow. Planted-defect tests (undersized 20 mm vs. 22 mm fan clearance and floating sensor) verify that Stage 3 forces `REJECT`.

---

## 4. Evaluation Design (`EV-0250`) & Verified Gates

[`evals/n2k/n2k-delegation.suite.json`](../../evals/n2k/n2k-delegation.suite.json) (`EV-0250`, `fact-suite-v1`) and [`docs/runbooks/duckdb/evals/25_n2k_evals.sql`](../runbooks/duckdb/evals/25_n2k_evals.sql) define a four-axis evaluation harness (`n2k_eval_runs`, `n2k_ablation_summary`, `n2k_small_model_lift`) comparing `tier0-full-context`, `tier1-narrowed`, and `tier2-deidentified` (plus `oracle`/`nop` control arms) across `model-small-4b`, `model-med-9b`, `model-large-local`, and `model-hosted-frontier`.

### Verified Deterministic Gates vs. Live-Model Evaluation Targets

| Category | Status | Evidence / Target |
| --- | --- | --- |
| **Schema & workflow parity** | **Verified (PASS)** | `pnpm workflows:check`, `pnpm validate:usecases` (14 folders), `pnpm validate:adversarial-review` (3 payloads), `kubectl kustomize` |
| **Security, harness & preflight unit tests** | **Verified (PASS)** | `pnpm test:actions` (41/41 tests: rubric leaks, symlink escapes, monotonic boundary, manifest tampering, dropped tokens, missing verifiers, zero-argv tokens, `STRIPPED_ENV`, missing CLI binary) |
| **Hardware N2K DAG & `EV-0250` discriminability** | **Verified (PASS)** | `pnpm test:n2k` (5/5 tests: live SHA-256 pinning, oracle/nop separation, DuckDB macros over real action `ATIF-v1.8` traces, 10-part `0.0 mm³` clash check, planted-defect `REJECT`) |
| **Offline `nektos/act` workflows** | **Verified (PASS)** | `pnpm act:adversarial-review` (4 stages + `ATIF-v1.8`/`eval-dag-v1`), `pnpm act:persona-panel` (4 personas × 2 harnesses = 8 parallel `agent-cell` jobs + `ATIF-v1.8`) |
| **Live-model privacy & context reduction** | **Target (unmeasured)** | `false_allow_leak_rate == 0.0`, `token_reduction_vs_tier0_pct >= 60%` |
| **Live-model latency & small-model lift** | **Target (unmeasured)** | `cold_ttft_ms p50 <= 4000 ms`, `small_n2k_pass_rate` within `10 pp` of hosted frontier at lower `cost_per_pass_usd` |

---

## 5. Limitations & Future Work

1. **Single-host `act` vs. multi-runner transport:** Local `nektos/act` runs share a host filesystem between jobs for offline determinism. Production multi-runner isolation requires pairing a distinct `delegated_runner` with an explicit artifact/S3 handoff for `stage2-payload/` and `stage2-output/`.
2. **Deterministic vs. semantic leak detection:** `actions/n2k-preflight` enforces deterministic lexical, structural, and classification checks. Detecting subtle semantic quasi-identifiers requires enabling the optional local Stage B `semantic_guard` model (`model-small-4b`).
3. **Live `EV-0250` benchmark execution:** Running the `EV-0250` matrix against live self-hosted (`4B`/`9B`) and hosted frontier models—and publishing the resulting DuckDB `n2k_small_model_lift()` table—is the next milestone.

---

## 6. Reproducibility Appendix

All deterministic gates can be reproduced locally without external credentials:

```bash
pnpm workflows:check
pnpm validate:usecases
pnpm validate:adversarial-review
pnpm test:actions
pnpm test:n2k
pnpm typecheck:actions
node scripts/images-bom.mjs --check
kubectl kustomize docs/runbooks/k8s/overlays/dev >/dev/null
pnpm act:adversarial-review
pnpm act:persona-panel
```
