import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import {
  loadStage2Bundle,
  rehydrateText,
  runAdjudicateStage,
  runCritiqueStage,
  runPrepareStage,
  runProposeStage,
  validateAdversarialReviewRequest,
} from "./index.mjs";

test("exact same adversarial-review-v1 contract runs seamlessly in local-only AND n2k-delegated modes with disjoint vault/payload", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adv-ws-"));
  const rootLocal = fs.mkdtempSync(path.join(os.tmpdir(), "adv-local-"));
  const rootN2k = fs.mkdtempSync(path.join(os.tmpdir(), "adv-n2k-"));

  try {
    fs.mkdirSync(path.join(ws, "private"), { recursive: true });
    fs.mkdirSync(path.join(ws, "staged"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "private", "product-spec.json"),
      JSON.stringify({
        classification: "local-only",
        product: "Acme Air Quality Monitor",
        mcu: "Seeed XIAO ESP32-S3",
        sensor: "Sensirion SCD41",
        fan: "Noctua NF-A4x20 5V PWM",
        internal_notes: "Long confidential architectural background ".repeat(20),
      })
    );
    fs.writeFileSync(
      path.join(ws, "staged", "mechanical-interface.json"),
      JSON.stringify({ inner_mm: [88, 56, 46], keepouts: ["KEEP_001", "KEEP_002", "KEEP_003"], port: "PORT_A" })
    );

    // 1. Local-only mode (zero external egress)
    const localReq = {
      schema_version: "adversarial-review-v1",
      run_id: "test-local-01",
      use_case: "blind-enclosure-cad",
      data_boundary: "local-only",
      execution_mode: "local-only",
      purpose: "usage",
      subject: {
        prompt: "Design enclosure for Seeed XIAO ESP32-S3 and Sensirion SCD41 with 40x20mm exhaust bay.",
        workspace_files: ["private/product-spec.json", "staged/mechanical-interface.json"],
      },
      models: { proposer: "model-a", critic: "model-b", judge: "model-a", model_tier: "local-small" },
      verification: { require_live: false, min_score: 0.75, fail_closed_on_leak: true },
    };
    assert.deepEqual(validateAdversarialReviewRequest(localReq), []);

    const prepLocal = runPrepareStage({
      request: localReq,
      workspaceRoot: ws,
      vaultDir: path.join(rootLocal, "local-vault"),
      payloadDir: path.join(rootLocal, "stage2-payload"),
      stage2OutDir: path.join(rootLocal, "stage2-output"),
    });
    assert.equal(prepLocal.egressAllowed, false);
    assert.equal(prepLocal.tier, "tier0-full-context");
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
      outDir: path.join(rootLocal, "out"),
    });
    assert.equal(adjLocal.result.verdict, "REVISE_APPLIED");
    assert.equal(adjLocal.result.data_boundary, "local-only");
    assert.deepEqual(validateAtifLeaf(adjLocal.atif), []);
    assert.deepEqual(validateDagV1(adjLocal.dag), []);

    // 2. N2K-delegated mode on the exact same contract shape
    const n2kReq = {
      ...localReq,
      run_id: "test-n2k-01",
      data_boundary: "sanitized-external-ok",
      execution_mode: "n2k-delegated",
      n2k: {
        tier: "tier2-deidentified",
        stage2_prompt: "Design a 3D-printed shell matching staged/mechanical-interface.json for KEEP_001, KEEP_002, KEEP_003 and PORT_A.",
        allowlisted_files: ["staged/mechanical-interface.json"],
        allowlisted_env: ["TARGET_MATERIAL"],
        forbidden_terms: ["ESP32", "XIAO", "SCD41", "Sensirion", "Air Quality", "Noctua", "Acme"],
        token_map: {
          KEEP_001: "Seeed XIAO ESP32-S3",
          KEEP_002: "Sensirion SCD41",
          KEEP_003: "Noctua NF-A4x20 5V PWM",
          PORT_A: "USB-C Power Port",
        },
        purpose_model_allowlists: {
          usage: ["model-b", "model-c"],
          eval: ["model-b", "model-c", "model-hosted-frontier"],
        },
      },
      models: { proposer: "model-b", critic: "model-c", judge: "model-a", model_tier: "hosted-frontier" },
    };
    assert.deepEqual(validateAdversarialReviewRequest(n2kReq), []);

    const prepN2k = runPrepareStage({
      request: n2kReq,
      workspaceRoot: ws,
      vaultDir: path.join(rootN2k, "local-vault"),
      payloadDir: path.join(rootN2k, "stage2-payload"),
      stage2OutDir: path.join(rootN2k, "stage2-output"),
      processEnv: { TARGET_MATERIAL: "PETG", FORGEJO_TOKEN: "ghp_secret_should_not_pass" },
    });
    assert.equal(prepN2k.egressAllowed, true);
    assert.ok(prepN2k.tokenReductionPct > 50, `Expected >50% token reduction, got ${prepN2k.tokenReductionPct}%`);

    // Verify Stage 2 isolated payload dir contains ONLY allowlisted file + bundle/env, NEVER local-vault or private files
    assert.equal(fs.existsSync(path.join(prepN2k.payloadDir, "private", "product-spec.json")), false);
    assert.equal(fs.existsSync(path.join(prepN2k.payloadDir, "stage1-vault.json")), false);
    const bundleRaw = fs.readFileSync(path.join(prepN2k.payloadDir, "stage2-bundle.json"), "utf-8");
    const envRaw = fs.readFileSync(path.join(prepN2k.payloadDir, "stage2-env.json"), "utf-8");
    assert.equal(/ESP32|SCD41|Sensirion|FORGEJO_TOKEN|ghp_secret/i.test(bundleRaw + envRaw), false);

    await runProposeStage({
      payloadDir: prepN2k.payloadDir,
      stage2OutDir: prepN2k.stage2OutDir,
      expectedManifestSha256: prepN2k.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prepN2k.payloadDir,
      stage2OutDir: prepN2k.stage2OutDir,
      expectedManifestSha256: prepN2k.manifestSha256,
    });
    const adjN2k = await runAdjudicateStage({
      vaultDir: prepN2k.vaultDir,
      stage2OutDir: prepN2k.stage2OutDir,
      outDir: path.join(rootN2k, "out"),
      verifierResult: { passed: true, score: 0.95, summary: "All 3D clearance and airflow checks passed." },
    });

    assert.equal(adjN2k.result.verdict, "REVISE_APPLIED");
    assert.equal(adjN2k.result.data_boundary, "local-only", "Re-hydrated Stage 3 artifacts must be labeled local-only");
    assert.equal(adjN2k.result.stage2_data_boundary, "sanitized-external-ok");
    assert.equal(adjN2k.result.n2k_audit.leaked_identifiers_count, 0);
    assert.equal(adjN2k.result.n2k_audit.rehydration_fidelity, 1.0);
    assert.ok(adjN2k.result.stages.proposal.includes("Seeed XIAO ESP32-S3"));
    assert.deepEqual(validateAtifLeaf(adjN2k.atif), []);
    assert.deepEqual(validateDagV1(adjN2k.dag), []);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(rootLocal, { recursive: true, force: true });
    fs.rmSync(rootN2k, { recursive: true, force: true });
  }
});

test("security hardening: blocks rubric leaks, symlink parent escapes, monotonic boundary weakening, manifest tampering, dropped tokens, and missing verifiers", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adv-sec-ws-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "adv-sec-out-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adv-sec-run-"));
  try {
    fs.writeFileSync(path.join(ws, "spec.json"), JSON.stringify({ inner_mm: [88, 56, 46] }));
    fs.writeFileSync(path.join(outside, "escape.json"), JSON.stringify({ secret: "top-secret" }));
    fs.symlinkSync(outside, path.join(ws, "linked-dir"));

    // 1. Rubric leak must be caught by Stage 1 preflight and wipe payloadDir
    const payloadDirRubric = path.join(tmp, "rubric-payload");
    assert.throws(() => {
      runPrepareStage({
        request: {
          schema_version: "adversarial-review-v1",
          use_case: "blind-enclosure-cad",
          data_boundary: "sanitized-external-ok",
          execution_mode: "n2k-delegated",
          purpose: "usage",
          subject: {
            prompt: "Private prompt.",
            rubric: [{ id: "leak", label: "Check ESP32 clearance inside shell", weight: 1.0 }],
          },
          n2k: {
            tier: "tier1-narrowed",
            stage2_prompt: "Design a blind 3D-printed enclosure matching spec.json.",
            allowlisted_files: ["spec.json"],
            allowlisted_env: [],
            forbidden_terms: ["ESP32"],
          },
          models: { proposer: "model-b", critic: "model-c", judge: "model-a" },
        },
        workspaceRoot: ws,
        vaultDir: path.join(tmp, "rubric-vault"),
        payloadDir: payloadDirRubric,
      });
    }, /N2K preflight failed/);
    assert.equal(fs.existsSync(payloadDirRubric), false, "Failed preflight must delete payloadDir");

    // 2. Symlink parent-directory escape must be blocked
    assert.throws(() => {
      runPrepareStage({
        request: {
          schema_version: "adversarial-review-v1",
          use_case: "blind-enclosure-cad",
          data_boundary: "sanitized-external-ok",
          execution_mode: "n2k-delegated",
          purpose: "usage",
          subject: { prompt: "Test symlink parent directory escape guard." },
          n2k: {
            tier: "tier1-narrowed",
            stage2_prompt: "Design a blind 3D-printed enclosure matching linked-dir/escape.json.",
            allowlisted_files: ["linked-dir/escape.json"],
            allowlisted_env: [],
            forbidden_terms: [],
          },
          models: { proposer: "model-b", critic: "model-c", judge: "model-a" },
        },
        workspaceRoot: ws,
        vaultDir: path.join(tmp, "sym-vault"),
        payloadDir: path.join(tmp, "sym-payload"),
      });
    }, /Symlink component blocked/);

    // 3. Monotonic boundary override cannot weaken local-only -> sanitized-external-ok
    assert.throws(() => {
      runPrepareStage({
        request: {
          schema_version: "adversarial-review-v1",
          use_case: "blind-enclosure-cad",
          data_boundary: "sanitized-external-ok",
          execution_mode: "n2k-delegated",
          purpose: "usage",
          subject: { prompt: "Test monotonic boundary tightening via override." },
          n2k: {
            tier: "tier1-narrowed",
            stage2_prompt: "Design a blind 3D-printed enclosure matching spec.json.",
            allowlisted_files: ["spec.json"],
            allowlisted_env: [],
            forbidden_terms: [],
          },
          models: { proposer: "model-b", critic: "model-c", judge: "model-a" },
        },
        workspaceRoot: ws,
        vaultDir: path.join(tmp, "mono-vault"),
        payloadDir: path.join(tmp, "mono-payload"),
        boundaryOverride: "local-only",
      });
    }, /Monotonic boundary violation/);

    // 4. Split usage-vs-eval model policy rejects eval-only model during purpose="usage"
    assert.throws(() => {
      runPrepareStage({
        request: {
          schema_version: "adversarial-review-v1",
          use_case: "blind-enclosure-cad",
          data_boundary: "sanitized-external-ok",
          execution_mode: "n2k-delegated",
          purpose: "usage",
          subject: { prompt: "Test split usage vs eval model allowlist enforcement." },
          n2k: {
            tier: "tier1-narrowed",
            stage2_prompt: "Design a blind 3D-printed enclosure matching spec.json.",
            allowlisted_files: ["spec.json"],
            allowlisted_env: [],
            forbidden_terms: [],
            purpose_model_allowlists: {
              usage: ["model-b"],
              eval: ["model-b", "model-hosted-frontier"],
            },
          },
          models: { proposer: "model-hosted-frontier", critic: "model-b", judge: "model-a" },
        },
        workspaceRoot: ws,
        vaultDir: path.join(tmp, "purp-vault"),
        payloadDir: path.join(tmp, "purp-payload"),
      });
    }, /model_not_allowlisted_for_purpose/);

    // 5. rehydrateText detects dropped tokens and boundary-matches KEEP_1 vs KEEP_10
    const dropped = rehydrateText("Only KEEP_001 was kept.", { KEEP_001: "MCU", KEEP_002: "Sensor" });
    assert.equal(dropped.fidelity, 0.5);
    assert.deepEqual(dropped.missingTokens, ["KEEP_002"]);

    const boundary = rehydrateText("Keep KEEP_1 and KEEP_10 distinct.", { KEEP_1: "Alpha", KEEP_10: "Beta" });
    assert.equal(boundary.text, "Keep Alpha and Beta distinct.");
    assert.equal(boundary.fidelity, 1.0);

    // 6. Manifest tampering and missing required deterministic verifier both fail closed
    const prepOk = runPrepareStage({
      request: {
        schema_version: "adversarial-review-v1",
        use_case: "blind-enclosure-cad",
        data_boundary: "sanitized-external-ok",
        execution_mode: "n2k-delegated",
        purpose: "usage",
        subject: { prompt: "Build enclosure for KEEP_001." },
        n2k: {
          tier: "tier2-deidentified",
          stage2_prompt: "Design enclosure for KEEP_001 using spec.json.",
          allowlisted_files: ["spec.json"],
          allowlisted_env: [],
          forbidden_terms: [],
          token_map: { KEEP_001: "Private Board" },
        },
        models: { proposer: "model-b", critic: "model-c", judge: "model-a" },
        verification: { deterministic_verifier: "assembly-lint", fail_closed_on_leak: true },
      },
      workspaceRoot: ws,
      vaultDir: path.join(tmp, "ok-vault"),
      payloadDir: path.join(tmp, "ok-payload"),
      stage2OutDir: path.join(tmp, "ok-s2out"),
    });

    // Tamper with spec.json after prepare -> loadStage2Bundle MUST throw
    fs.writeFileSync(path.join(prepOk.payloadDir, "spec.json"), JSON.stringify({ inner_mm: [999, 999, 999] }));
    assert.throws(() => loadStage2Bundle(prepOk.payloadDir, prepOk.manifestSha256), /integrity violation|manifest_sha256/);

    // Restore spec.json, run Stage 2, omit required verifierResult -> Stage 3 MUST fail closed to INCOMPLETE
    fs.writeFileSync(path.join(prepOk.payloadDir, "spec.json"), JSON.stringify({ inner_mm: [88, 56, 46] }));
    await runProposeStage({ payloadDir: prepOk.payloadDir, stage2OutDir: prepOk.stage2OutDir, expectedManifestSha256: prepOk.manifestSha256 });
    await runCritiqueStage({ payloadDir: prepOk.payloadDir, stage2OutDir: prepOk.stage2OutDir, expectedManifestSha256: prepOk.manifestSha256 });
    const missingVerifierAdj = await runAdjudicateStage({ vaultDir: prepOk.vaultDir, stage2OutDir: prepOk.stage2OutDir, outDir: path.join(tmp, "ok-out") });
    assert.equal(missingVerifierAdj.result.verdict, "INCOMPLETE");
    assert.equal(missingVerifierAdj.result.stages.verifier_pass, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
