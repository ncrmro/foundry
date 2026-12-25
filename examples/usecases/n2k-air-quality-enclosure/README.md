# Need-to-Know (N2K) Hardware DAG: ESP32 Air Quality Monitor (`USC-0025`)

End-to-end demonstration of Foundry's Need-to-Know (N2K) workflow isolation and standardized `adversarial-review-v1` contract ([`USC-0025`](../../../docs/usecases/USC-0025-need-to-know-adversarial-review-dag.md)).

## Scenario

A hardware team designs an **ESP32 Air Quality Monitor** combining:

1. **Private internal stack (local Stage 1 / Stage 3 only):**
   - `seeed-xiao-esp32-s3` controller (`21.0 × 17.8 × 1.4 mm` nominal PCB, `2 × 7` bottom headers extending `4.0 mm`, provisional status)
   - `sensirion-scd41-breakout` CO₂ sensor (`15.0 × 18.0 × 1.6 mm` nominal carrier, `10.0 × 10.0 × 6.5 mm` sensor envelope, I²C `0x62`, provisional status)
2. **Subtask A — Blind 3D-printed enclosure (`tier2-deidentified`, `n2k-delegated`):**
   - Delegated worker receives **only** [`n2k-bundles/blind-enclosure/mechanical-interface.json`](n2k-bundles/blind-enclosure/mechanical-interface.json) (inner cavity `[0, 0, 0, 88, 56, 46]` mm, wall `2.4 mm`, opaque keepouts `KEEP_001` / `KEEP_002` / `KEEP_003`, side port `PORT_A`, mounting boss coordinates, airflow duct path) and scrubbed env (`PRINT_NOZZLE_MM`, `TARGET_MATERIAL`).
   - **Zero disclosure** of ESP32, XIAO, SCD41, Sensirion, CO₂, Noctua, air quality monitor, or org/product identity in prompt, staged files, or staged env.
3. **Subtask B — Reusable COTS Noctua NF-A4x20 5V PWM fan (`tier1-narrowed`, `n2k-delegated`):**
   - **B1 (`fetch-reference-images`):** Dedicated grounded intake step fetching official Noctua product reference images (front, rear, side-profile, mounting-pad views) and datasheet specs for the `Noctua NF-A4x20 5V PWM` (smallest 20 mm-thick Noctua catalog fan: `40.0 × 40.0 × 20.0 mm` bare, `40.0 × 40.0 × 22.0 mm` with anti-vibration pads, `32.0 × 32.0 mm` mounting hole spacing, `5 V` 4-pin PWM, `9.4 m³/h`, `2.26 mm H₂O`, `14.9 dB(A)`).
   - **B2 (`model-cots-part`):** Produces a reusable `library/catalog/noctua-nf-a4x20-5v-pwm` catalog entry ([`n2k-bundles/cots-noctua-fan/noctua-nf-a4x20-5v-pwm.part.json`](n2k-bundles/cots-noctua-fan/noctua-nf-a4x20-5v-pwm.part.json)) with explicit `unknowns[]` honoring the missing-measurement stop rule, and **zero knowledge** of the parent air quality monitor.
4. **Stage 3 — Local Re-hydration, Fit Verification & Adversarial Adjudication:**
   - Local self-hosted orchestrator merges Subtask A's blind enclosure, Subtask B's COTS Noctua fan, and the private ESP32 + SCD41 internal stack.
   - Re-hydrates all Tier 2 tokens (`rehydration_fidelity: 1.0`), runs [`verify-assembly.mjs`](verify-assembly.mjs) (0.0 mm³ solid clash, inner-cavity containment, `>= 2` physical mounts per COTS part, USB-C & I²C keep-outs, cable corridors, intake → sensor → exhaust airflow), and completes Stage 3 adjudication under the standardized `adversarial-review-v1` contract.

## Dual-Mode Parity

Both [`adversarial-review-n2k.json`](adversarial-review-n2k.json) (`n2k-delegated`) and [`adversarial-review-local.json`](adversarial-review-local.json) (`local-only`) conform to the exact same [`schemas/workflows/adversarial-review.schema.json`](../../../schemas/workflows/adversarial-review.schema.json) contract.

## Run Locally

```bash
pnpm validate:adversarial-review
node --test examples/usecases/n2k-air-quality-enclosure/demo-n2k-dag.test.mjs
```
