# USC-0025: Need-to-Know (N2K) Adversarial Review & Blind Hardware Subtask DAG

Run one schema-validated adversarial review contract (`adversarial-review-v1`) in either **self-hosted-only (`local-only`)** mode or **Need-to-Know delegated (`n2k-delegated`)** mode. Before any external Stage 2 job runs, Stage 1 narrows and de-identifies prompts, rubrics, staged files, and environment variables, hashes the payload (`manifest_sha256`), and defers re-hydration and deterministic verification to local Stage 3.

Context tiers referenced below: **Tier 0** (`tier0-full-context`, full private repo/spec, local only), **Tier 1** (`tier1-narrowed`, public/COTS subtask without parent product context), and **Tier 2** (`tier2-deidentified`, opaque placeholders such as `KEEP_001` / `PORT_A` with a local-only re-hydration map).

## Motivation

- **Supersedes ad-hoc adversarial prompts:** Replaces free-form `adversarial-prompt-review.yaml` inputs and static gateway secrets with a Draft 2020-12 JSON Schema contract ([`schemas/workflows/adversarial-review.schema.json`](../../schemas/workflows/adversarial-review.schema.json)), reusable composite actions ([`actions/n2k-preflight/`](../../actions/n2k-preflight/action.yml), [`actions/adversarial-review/`](../../actions/adversarial-review/action.yml)), and one `workflow_call` + `workflow_dispatch` workflow ([`adversarial-review.yaml`](../runbooks/k8s/base/files/adversarial-review.yaml)).
- **Beyond prompt-only redaction:** Real CI workers also see checked-out files and inherited runner environment variables. N2K isolation therefore separates `local-vault/` (Stage 1/3 private vault) from `stage2-payload/` (containing **only** allowlisted files + audited `stage2-bundle.json` + scrubbed `stage2-env.json`), namespaces paths by `run_id`, audits every staged byte before Stage 2 starts, and verifies `manifest_sha256` before Stage 2 calls any LLM.
- **Privacy *and* small-model economics (eval targets):** Narrowing multi-concern product specs into bounded single-purpose subtasks targets `0` private identifier leaks, `60–85%` Stage 2 context reduction, lower TTFT/cost, and tests whether smaller self-hosted models (`model-small-4b`, `model-med-9b`) approach larger hosted models on clean N2K subtasks (`EV-0250` defines the harness and target thresholds; live model benchmark runs are tracked separately).

## Standardized Dual-Mode `adversarial-review-v1` Contract

The **exact same request contract** (`schemas/workflows/adversarial-review.schema.json`) executes in two modes:

| Mode | Stage 2 `data_boundary` | Stage 1 (`prepare`, local) | Stage 2 (`propose` → `critique`) | Stage 3 (`adjudicate`, local) |
| --- | --- | --- | --- | --- |
| **`local-only`** | `local-only` | Validates contract, keeps full local context (`tier0-full-context`), blocks external egress (`egress_allowed=false`), scans for raw secrets/symlinks. | Runs strictly on self-hosted runner + self-hosted gateway; verifies `manifest_sha256`. | Runs local judge + required deterministic verifier, emits `result.json` (`data_boundary: local-only`), `ATIF-v1.8`, `eval-dag-v1`. |
| **`n2k-delegated`** | `sanitized-external-ok` | Validates contract, narrows prompt + rubric, copies **only** `allowlisted_files` into isolated `stage2-payload/`, scrubs env into `stage2-env.json`, vaults Tier 2 `token_map` inside disjoint `local-vault/stage1-vault.json`, enforces fail-closed `actions/n2k-preflight` (deleting `stage2-payload/` on any violation). | Runs tokenless with **only** `stage2-payload/` (verified against `manifest_sha256`; zero parent repo checkout, zero forge tokens, zero `local-vault/` access). | Deterministically re-hydrates Tier 2 tokens (`rehydration_fidelity = rehydrated / required`), runs local deterministic verifier (fail-closed if required and missing), adjudicates locally, labels re-hydrated artifacts `data_boundary: local-only`. |

### Editorial pass in every live critique

The Stage 2 critic reviews reader-facing prose alongside the caller’s technical rubric, including custom rubrics. It checks whether readers can follow the motivation, identify who did what and distinguish observations from assumptions. [Wikipedia’s Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing) supplies editing cues. Style alone cannot establish authorship or justify rejection.

The critic reports the editorial result in its summary. A `prose-` finding locates a passage, describes a reader consequence and offers a supported edit. If there is no relevant prose, the critic says so. This is a prompt instruction shared by live gateway and CLI critics. The offline fixture does not evaluate prose. No extra model request, file access or scoring weight is required.

### Monotonic Boundary, Purpose & Preflight Invariants

1. **Most-restrictive-wins lattice:** `local-only < sanitized-external-ok`. Joining any `local-only` source file (`classification: "local-only"`), request field, or override tightens to `local-only` and rejects `execution_mode=n2k-delegated`—overrides can never weaken `local-only` to `sanitized-external-ok`.
2. **Split `usage` vs. `eval` policy:** `purpose` (`usage | eval`) selects `n2k.purpose_model_allowlists[purpose]` (blocking eval-only models from production `usage`) and auto-sets `Client-Name: evals` when `purpose == "eval"`.
3. **Four-surface fail-closed `actions/n2k-preflight`:** Audits (a) Stage 2 prompt + rubric, (b) every file in `stage2-payload/` (strict allowlist even when empty; blocks symlinks including parent-directory symlinks, dotfiles, binary/UTF-16/NUL payloads, and unlisted files), (c) staged env names and values (blocks `*_TOKEN`, `*_SECRET`, `*_KEY`, `FORGEJO_*`, `GITHUB_*`, `AWS_*`, `S3_*`, `ACTIONS_ID_TOKEN_*`), and (d) boundary/model policy. Violation logs redact matched private terms, and any failure deletes `stage2-payload/` and exits `1`.
4. **No SSRF / secret crossover:** `workflow_dispatch` never accepts untrusted gateway URL overrides (URLs come from repo/org `vars.LOCAL_AI_GATEWAY_URL` / `vars.DELEGATED_AI_GATEWAY_URL` or trusted `workflow_call` callers). Because Forgejo 17 does not mint OIDC tokens inside multi-job `workflow_call` workflows and does not support `workflow_call.secrets` declarations ([`docs/action-platforms.md`](../action-platforms.md)), callers pass repository/org secrets via `secrets: inherit` (or runner-scoped credentials), while the workflow keeps `LOCAL_OPENAI_API_KEY` + `FOUNDRY_VAULT_KEY` (AEAD encryption for `stage1-vault.enc.json` across ephemeral K8s runners) strictly separated from isolated Stage 2 delegated jobs (`DELEGATED_OPENAI_API_KEY` only).

## Trigger & Flow: Primary Demonstration (ESP32 Air Quality Monitor)

[`examples/usecases/n2k-air-quality-enclosure/`](../../examples/usecases/n2k-air-quality-enclosure/README.md) demonstrates an end-to-end hardware N2K Foundry DAG for an **ESP32 Air Quality Monitor** combining a Seeed XIAO ESP32-S3, a Sensirion SCD41 CO₂ breakout, and a **Noctua NF-A4x20 5V PWM** axial fan (authoritative dimensions and `unknowns[]` live in [`noctua-nf-a4x20-5v-pwm.part.json`](../../examples/usecases/n2k-air-quality-enclosure/n2k-bundles/cots-noctua-fan/noctua-nf-a4x20-5v-pwm.part.json)):

```text
Stage 1 (Local Private Orchestrator — holds ESP32 + SCD41 + product spec in local-vault/)
  ├──[Tier 2 De-ID + n2k-preflight]──► Subtask A: Blind 3D-Printed Enclosure (adversarial-review, n2k-delegated)
  │     Receives ONLY mechanical-interface.json (KEEP_001/002/003, PORT_A/B/C, wall/tolerance/airflow).
  │     Zero knowledge of ESP32, SCD41, CO2, Noctua, or product/org name.
  │
  └──[Tier 1 Narrowed + n2k-preflight]─► Subtask B: Reusable COTS Noctua NF-A4x20 5V PWM Part
        B1: Grounded intake of official product reference images & datasheet specs + unknowns[] stop rule.
        B2: Reusable library/catalog/noctua-nf-a4x20-5v-pwm part (zero knowledge of parent product).
  │
  ▼
Stage 3 (Local Self-Hosted Re-hydration, Deterministic Fit Check & Adjudication)
  - Re-hydrates KEEP_001 -> seeed-xiao-esp32-s3, KEEP_002 -> sensirion-scd41-breakout,
    KEEP_003 -> noctua-nf-a4x20-5v-pwm, PORT_A/B/C -> USB-C/intake/exhaust (rehydration_fidelity = 1.0)
  - Runs verify-assembly.mjs over private/product-spec.json + mechanical-interface.json + COTS Noctua JSON
    (0.0 mm³ solid clash, 4 mm header recess clearance, inner-box containment, >=2 bounded physical mounts,
    USB-C & I2C port keepouts, cable corridors & bend radii, PORT_A/B/C alignment, intake -> sensor -> exhaust airflow)
  - Runs standardized adversarial-review Stage 3 adjudication -> ATIF-v1.8 + eval-dag-v1 + result.json (local-only)
```

*Missing-measurement discipline:* Both provisional electronics breakouts and the Noctua fan record unmeasured sub-dimensions (owned-board caliper tolerances, hub diameter, corner fillet radius, screw-bore diameter) explicitly in `unknowns[]` rather than fabricating geometry.

## N2K Evaluation Suite & DuckDB Analytics (`EV-0250`)

[`evals/n2k/n2k-delegation.suite.json`](../../evals/n2k/n2k-delegation.suite.json) (`EV-0250`, `fact-suite-v1`) and [`docs/runbooks/duckdb/evals/25_n2k_evals.sql`](../runbooks/duckdb/evals/25_n2k_evals.sql) evaluate N2K across **four orthogonal axes** (`tier0-full-context` vs. `tier1-narrowed` vs. `tier2-deidentified`, `local-only` vs. `n2k-delegated`, and `model-small-4b` / `model-med-9b` / `model-large-local` vs. `model-hosted-frontier`):

1. **Privacy (hard gate):** `0.0%` false-allow leak rate on `local-only` and planted secret/PII/symlink/identifier decoys, `1.00` `n2k-preflight` pass rate on valid N2K bundles, `1.00` Tier 2 re-hydration fidelity (fails closed if any required token is dropped).
2. **Quality:** Mechanical/geometric oracle pass rate, missing-measurement abstention accuracy, and adversarial critique catch rate on planted CAD defects (undersized 20 mm vs. 22 mm fan pad clearance, blocked USB-C keepout, floating board).
3. **Performance:** Prompt + payload token reduction % vs. Tier 0, `p50_cold_ttft_ms`, `p50_warm_ttft_ms`, `p95_warm_ttft_ms` (`Client-Name: evals`, `warmup_trials >= 1`, `k >= 3`), wall-clock latency, and turn count.
4. **Cost & smaller-model lift (`n2k_small_model_lift()`):** Quantifies whether N2K narrowing raises smaller self-hosted models (`model-small-4b`, `model-med-9b`) toward hosted frontier pass rates at a fraction of the cost per passing task.

## Storage & Security Boundaries

- **Single bucket, strict visibility split:** Non-sensitive eval aggregates and sanitized previews live uncompressed under `foundry/pages/<owner>/<repo>/...`. Re-hydrated Stage 3 artifacts (`data_boundary: local-only`), `local-vault/stage1-vault.json`, and private product specs stay strictly inside local runner storage or private `foundry/studio/*` prefixes—never under public `pages/*`.
- **Stage 2 isolation boundary:** Stage 2 `propose` and `critique` jobs receive zero Forgejo PATs, zero S3 credentials, zero `LOCAL_OPENAI_API_KEY` fallback when `egress_allowed=true`, and no checkout of the private parent repository. Note: single-host `nektos/act` shares disk between jobs for offline testing; production multi-runner isolation requires a distinct `delegated_runner` paired with an artifact/S3 handoff for `stage2-payload/`.
- **No private identifiers:** Committed schemas, workflows, examples, and eval suites use generic placeholders (`example.com`, `model-a`, `model-small-4b`, `org/workshop`).

## Reference Artifacts

- **JSON Schemas:** [`schemas/workflows/adversarial-review.schema.json`](../../schemas/workflows/adversarial-review.schema.json) · [`schemas/workflows/adversarial-review-result.schema.json`](../../schemas/workflows/adversarial-review-result.schema.json)
- **Reusable Actions:** [`actions/n2k-preflight/action.yml`](../../actions/n2k-preflight/action.yml) · [`actions/adversarial-review/action.yml`](../../actions/adversarial-review/action.yml)
- **Canonical Workflow:** [`docs/runbooks/k8s/base/files/adversarial-review.yaml`](../runbooks/k8s/base/files/adversarial-review.yaml) (mirrored at [`.forgejo/workflows/adversarial-review.yaml`](../../.forgejo/workflows/adversarial-review.yaml), symlinked at [`actions/workflows/adversarial-review.yaml`](../../actions/workflows/adversarial-review.yaml), offline smoke via `pnpm act:adversarial-review`)
- **Hardware N2K Demo:** [`examples/usecases/n2k-air-quality-enclosure/`](../../examples/usecases/n2k-air-quality-enclosure/README.md)
- **Eval Suite & DuckDB Macros:** [`evals/n2k/n2k-delegation.suite.json`](../../evals/n2k/n2k-delegation.suite.json) · [`docs/runbooks/duckdb/evals/25_n2k_evals.sql`](../runbooks/duckdb/evals/25_n2k_evals.sql)

## Operational Value

- Enables safe delegation of bounded CAD, COTS research, and review subtasks to external or smaller models without exposing proprietary assemblies, BOMs, credentials, or repo history.
- Replaces bespoke per-workflow prompt scripts with one auditable, schema-checked, dual-mode adversarial review primitive whose privacy, quality, latency, and small-model lift are continuously queryable in DuckDB.
