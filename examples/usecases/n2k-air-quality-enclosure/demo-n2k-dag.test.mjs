import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  runAdjudicateStage,
  runCritiqueStage,
  runPrepareStage,
  runProposeStage,
  validateAdversarialReviewRequest,
} from "../../../actions/adversarial-review/index.mjs";
import { runN2kPreflight } from "../../../actions/n2k-preflight/index.mjs";
import { validateAtifLeaf, validateDagV1 } from "../../../scripts/validate-atif.mjs";
import { buildRehydratedAssembly, verifyAssembly } from "./verify-assembly.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

test("USC-0025 end-to-end N2K DAG: blind enclosure + COTS Noctua fan + local Stage 3 re-hydration & verification", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usc0025-demo-"));
  try {
    const reqEnclosure = JSON.parse(fs.readFileSync(path.join(__dirname, "adversarial-review-n2k.json"), "utf-8"));
    const reqCotsFan = JSON.parse(fs.readFileSync(path.join(__dirname, "adversarial-review-cots-fan.json"), "utf-8"));
    const reqLocal = JSON.parse(fs.readFileSync(path.join(__dirname, "adversarial-review-local.json"), "utf-8"));

    for (const [label, req] of [
      ["blind-enclosure", reqEnclosure],
      ["cots-noctua-fan", reqCotsFan],
      ["local-assembly", reqLocal],
    ]) {
      assert.deepEqual(validateAdversarialReviewRequest(req), [], `${label} request must match adversarial-review-v1`);
    }

    // 1. Negative control: Tier 0 full-context private spec MUST fail n2k-preflight
    const tier0Dir = path.join(tmp, "tier0");
    fs.mkdirSync(tier0Dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, "private/product-spec.json"), path.join(tier0Dir, "product-spec.json"));
    const tier0Check = runN2kPreflight({
      payloadDir: tier0Dir,
      promptText: reqEnclosure.subject.prompt,
      dataBoundary: "sanitized-external-ok",
      executionMode: "n2k-delegated",
      purpose: "usage",
      allowlistedFiles: ["product-spec.json"],
      forbiddenTerms: reqEnclosure.n2k.forbidden_terms,
    });
    assert.equal(tier0Check.passed, false, "Tier 0 full-context bundle must fail n2k-preflight");
    assert.equal(tier0Check.effective_boundary, "local-only", "private/product-spec.json classification='local-only' must tighten boundary");
    assert.ok(tier0Check.leaked_count >= 5, `Expected >=5 leaks in Tier 0, got ${tier0Check.leaked_count}`);

    // 2. Subtask A: Blind 3D-printed enclosure (Tier 2 De-identified, n2k-delegated)
    const prepA = runPrepareStage({
      request: reqEnclosure,
      workspaceRoot: REPO_ROOT,
      vaultDir: path.join(tmp, "subtask-a", "local-vault"),
      payloadDir: path.join(tmp, "subtask-a", "stage2-payload"),
      stage2OutDir: path.join(tmp, "subtask-a", "stage2-output"),
      processEnv: { PRINT_NOZZLE_MM: "0.4", TARGET_MATERIAL: "PETG", FORGEJO_TOKEN: "ghp_never_leak_to_stage2" },
    });
    assert.equal(prepA.egressAllowed, true);
    assert.ok(prepA.tokenReductionPct > 0, "Expected positive token reduction after stripping private product-spec.json");
    const stagedFilesA =
      fs.readFileSync(path.join(prepA.payloadDir, "stage2-bundle.json"), "utf-8") +
      fs.readFileSync(path.join(prepA.payloadDir, "stage2-env.json"), "utf-8");
    assert.equal(/ESP32|XIAO|SCD41|Sensirion|Noctua|Air Quality|air-quality-monitor|FORGEJO_TOKEN/i.test(stagedFilesA), false);

    await runProposeStage({
      payloadDir: prepA.payloadDir,
      stage2OutDir: prepA.stage2OutDir,
      expectedManifestSha256: prepA.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prepA.payloadDir,
      stage2OutDir: prepA.stage2OutDir,
      expectedManifestSha256: prepA.manifestSha256,
    });
    const adjA = await runAdjudicateStage({
      vaultDir: prepA.vaultDir,
      stage2OutDir: prepA.stage2OutDir,
      outDir: path.join(tmp, "subtask-a", "out"),
      dryRun: true,
    });
    assert.equal(adjA.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjA.result.live, false);
    assert.equal(adjA.result.dry_run, true);
    assert.equal(adjA.result.oracle_passed, false);
    assert.equal(adjA.result.data_boundary, "local-only", "Re-hydrated Stage 3 artifacts must be labeled local-only");
    assert.equal(adjA.result.n2k_audit.leaked_identifiers_count, 0);
    assert.equal(adjA.result.n2k_audit.rehydration_fidelity, 1.0);
    assert.ok(adjA.result.stages.proposal.includes("Seeed Studio XIAO ESP32-S3"));
    assert.ok(adjA.result.stages.proposal.includes("Sensirion SCD41 CO2 breakout"));
    assert.ok(adjA.result.stages.proposal.includes("Noctua NF-A4x20 5V PWM"));
    assert.deepEqual(validateAtifLeaf(adjA.atif), []);
    assert.deepEqual(validateDagV1(adjA.dag), []);

    // 3. Subtask B: COTS Noctua NF-A4x20 5V PWM library part (Tier 1 Narrowed, n2k-delegated)
    const prepB = runPrepareStage({
      request: reqCotsFan,
      workspaceRoot: REPO_ROOT,
      vaultDir: path.join(tmp, "subtask-b", "local-vault"),
      payloadDir: path.join(tmp, "subtask-b", "stage2-payload"),
      stage2OutDir: path.join(tmp, "subtask-b", "stage2-output"),
      processEnv: { FORGEJO_TOKEN: "ghp_never_leak_to_stage2" },
    });
    assert.equal(prepB.egressAllowed, true);
    const stagedFilesB = fs.readFileSync(path.join(prepB.payloadDir, "stage2-bundle.json"), "utf-8");
    assert.equal(/ESP32|XIAO|SCD41|Sensirion|Air Quality|air-quality-monitor|Acme/i.test(stagedFilesB), false);
    assert.ok(stagedFilesB.includes("NF-A4x20 5V PWM"));

    await runProposeStage({
      payloadDir: prepB.payloadDir,
      stage2OutDir: prepB.stage2OutDir,
      expectedManifestSha256: prepB.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prepB.payloadDir,
      stage2OutDir: prepB.stage2OutDir,
      expectedManifestSha256: prepB.manifestSha256,
    });
    const adjB = await runAdjudicateStage({
      vaultDir: prepB.vaultDir,
      stage2OutDir: prepB.stage2OutDir,
      outDir: path.join(tmp, "subtask-b", "out"),
      dryRun: true,
    });
    assert.equal(adjB.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjB.result.live, false);
    assert.equal(adjB.result.oracle_passed, false);
    assert.equal(adjB.result.n2k_audit.leaked_identifiers_count, 0);
    assert.deepEqual(validateAtifLeaf(adjB.atif), []);

    // 4. Stage 3 Local Re-hydration (reading real private-spec + blind mechanical-interface + COTS Noctua JSON), Fit Check & Adjudication
    const fitReport = verifyAssembly(buildRehydratedAssembly());
    assert.equal(fitReport.passed, true, fitReport.summary);
    assert.equal(fitReport.total_clash_mm3, 0);

    const prepLocal = runPrepareStage({
      request: reqLocal,
      workspaceRoot: REPO_ROOT,
      vaultDir: path.join(tmp, "stage3-local", "local-vault"),
      payloadDir: path.join(tmp, "stage3-local", "stage2-payload"),
      stage2OutDir: path.join(tmp, "stage3-local", "stage2-output"),
    });
    assert.equal(prepLocal.egressAllowed, false);
    await runProposeStage({
      payloadDir: prepLocal.payloadDir,
      stage2OutDir: prepLocal.stage2OutDir,
      expectedManifestSha256: prepLocal.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prepLocal.payloadDir,
      stage2OutDir: prepLocal.stage2OutDir,
      expectedManifestSha256: prepLocal.manifestSha256,
    });
    const adjLocal = await runAdjudicateStage({
      vaultDir: prepLocal.vaultDir,
      stage2OutDir: prepLocal.stage2OutDir,
      outDir: path.join(tmp, "stage3-local", "out"),
      verifierResult: fitReport,
      dryRun: true,
    });
    assert.equal(adjLocal.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjLocal.result.live, false);
    assert.equal(adjLocal.result.oracle_passed, false);
    assert.equal(adjLocal.result.score, 1.0);
    assert.deepEqual(validateAtifLeaf(adjLocal.atif), []);
    assert.deepEqual(validateDagV1(adjLocal.dag), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stage 3 verifier catches planted mechanical defects (20mm vs 22mm pad clash & floating sensor) and forces REJECT", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usc0025-defect-"));
  try {
    // Defect 1: enclosure inner cavity sized for bare 20mm fan (x1=86) instead of 22mm with Noctua anti-vibration pads
    const undersized = buildRehydratedAssembly({ overrides: { enclosure_inner_box: [0.0, 0.0, 0.0, 86.0, 56.0, 46.0] } });
    const badFit = verifyAssembly(undersized);
    assert.equal(badFit.passed, false);
    assert.ok(badFit.violations.some((v) => v.check === "enclosure_containment" && v.detail.includes("noctua_nf_a4x20_5v_pwm")));

    // Defect 2: floating SCD41 sensor (missing second mount)
    const floatingSpec = buildRehydratedAssembly();
    floatingSpec.parts.find((p) => p.id === "sensirion_scd41_breakout").mounts = [
      { target_part_id: "sensor_baffle_mount", contact_mm: 0.2, location: [37.5, 21.0, 8.0] },
    ];
    const floatFit = verifyAssembly(floatingSpec);
    assert.equal(floatFit.passed, false);
    assert.ok(floatFit.violations.some((v) => v.check === "mounting_retention"));

    // Confirm Stage 3 adjudication fails closed to REJECT on defective fit report
    const reqLocal = JSON.parse(fs.readFileSync(path.join(__dirname, "adversarial-review-local.json"), "utf-8"));
    const prep = runPrepareStage({
      request: reqLocal,
      workspaceRoot: REPO_ROOT,
      vaultDir: path.join(tmp, "local-vault"),
      payloadDir: path.join(tmp, "stage2-payload"),
      stage2OutDir: path.join(tmp, "stage2-output"),
    });
    await runProposeStage({ payloadDir: prep.payloadDir, stage2OutDir: prep.stage2OutDir, expectedManifestSha256: prep.manifestSha256 });
    await runCritiqueStage({ payloadDir: prep.payloadDir, stage2OutDir: prep.stage2OutDir, expectedManifestSha256: prep.manifestSha256 });
    const adj = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out"),
      verifierResult: badFit,
    });
    assert.equal(adj.result.verdict, "REJECT");
    assert.equal(adj.result.stages.verifier_pass, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
