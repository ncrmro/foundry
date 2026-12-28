import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateAtifLeaf, validateDagV1 } from "../../scripts/validate-atif.mjs";
import {
  assertGatewayHostAllowed,
  decryptStage1Vault,
  encryptStage1Vault,
  loadStage2Bundle,
  rehydrateText,
  runAdjudicateStage,
  runCritiqueStage,
  runPrepareStage,
  runProposeStage,
  validateAdversarialReviewRequest,
} from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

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
      dryRun: true,
    });
    assert.equal(adjLocal.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjLocal.result.live, false);
    assert.equal(adjLocal.result.dry_run, true);
    assert.equal(adjLocal.result.oracle_passed, false);
    assert.equal(adjLocal.atif.extra.oracle_passed, false);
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
      dryRun: true,
    });

    assert.equal(adjN2k.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjN2k.result.live, false);
    assert.equal(adjN2k.result.dry_run, true);
    assert.equal(adjN2k.result.oracle_passed, false);
    assert.equal(adjN2k.atif.extra.oracle_passed, false);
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

test("strict live critic/judge contracts, string 'false' verifier rejection, offline dry-run non-approval, and local-only fail-closed gateway enforcement", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adv-live-ws-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adv-live-run-"));

  /** @param {string} content @param {{ capturedPrompts?: string[] }} [spy] */
  const makeGatewayFetch = (content, spy) => async (_url, init) => {
    if (spy?.capturedPrompts && typeof init?.body === "string") {
      const body = JSON.parse(init.body);
      spy.capturedPrompts.push(String(body?.messages?.[0]?.content ?? ""));
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 42, completion_tokens: 18 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    fs.writeFileSync(path.join(ws, "spec.json"), JSON.stringify({ inner_mm: [88, 56, 46] }));

    // 1. Fail-closed local-only gateway host + model allowlist (unset env MUST throw, never skip!)
    assert.throws(
      () => assertGatewayHostAllowed("https://ai-gateway.internal/v1", "local-only", {}, { model: "local-qwen" }),
      /LOCAL_GATEWAY_ALLOWED_HOSTS must be explicitly configured/,
    );
    assert.throws(
      () =>
        assertGatewayHostAllowed(
          "https://api.openai.com/v1",
          "local-only",
          { LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.internal", LOCAL_GATEWAY_ALLOWED_MODELS: "local-qwen" },
          { model: "local-qwen" },
        ),
      /not in LOCAL_GATEWAY_ALLOWED_HOSTS/,
    );
    assert.throws(
      () =>
        assertGatewayHostAllowed(
          "https://ai-gateway.internal/v1",
          "local-only",
          { LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.internal" },
          { model: "local-qwen" },
        ),
      /LOCAL_GATEWAY_ALLOWED_MODELS must be explicitly configured/,
    );
    assert.throws(
      () =>
        assertGatewayHostAllowed(
          "https://ai-gateway.internal/v1",
          "local-only",
          { LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.internal", LOCAL_GATEWAY_ALLOWED_MODELS: "local-qwen" },
          { model: "hosted-frontier-leak" },
        ),
      /not in LOCAL_GATEWAY_ALLOWED_MODELS/,
    );
    assert.doesNotThrow(() =>
      assertGatewayHostAllowed(
        "https://ai-gateway.internal/v1",
        "local-only",
        { LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.internal", LOCAL_GATEWAY_ALLOWED_MODELS: "local-qwen" },
        { model: "local-qwen" },
      ),
    );

    const localReq = {
      schema_version: "adversarial-review-v1",
      run_id: "live-strict-01",
      use_case: "blind-enclosure-cad",
      data_boundary: "local-only",
      execution_mode: "local-only",
      purpose: "usage",
      subject: {
        prompt: "Design a reversible enclosure matching spec.json with explicit tolerances.",
        rubric: [{ id: "fit", label: "Dimensional fit", weight: 1 }],
        workspace_files: ["spec.json"],
      },
      models: {
        proposer: "local-proposer",
        critic: "local-critic",
        judge: "local-judge",
        proposer_harness: "http",
        critic_harness: "http",
        judge_harness: "http",
      },
      verification: { require_live: false, min_score: 0.75, fail_closed_on_leak: true },
    };

    const prep = runPrepareStage({
      request: localReq,
      workspaceRoot: ws,
      vaultDir: path.join(tmp, "local-vault"),
      payloadDir: path.join(tmp, "stage2-payload"),
      stage2OutDir: path.join(tmp, "stage2-output"),
    });

    const trustedLocalEnv = {
      LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.local",
      LOCAL_GATEWAY_ALLOWED_MODELS: "local-proposer,local-critic,local-judge",
    };

    // Propose MUST fail closed when local allowlists are unset
    await assert.rejects(
      () =>
        runProposeStage({
          payloadDir: prep.payloadDir,
          stage2OutDir: prep.stage2OutDir,
          expectedManifestSha256: prep.manifestSha256,
          gatewayUrl: "https://ai-gateway.local/v1",
          env: {},
          fetchImpl: makeGatewayFetch("Proposal body."),
        }),
      /LOCAL_GATEWAY_ALLOWED_HOSTS/,
    );

    // Propose succeeds with explicit trusted local host + model allowlist
    await runProposeStage({
      payloadDir: prep.payloadDir,
      stage2OutDir: prep.stage2OutDir,
      expectedManifestSha256: prep.manifestSha256,
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch("Clean reversible enclosure proposal grounded in spec.json."),
    });

    // 2. Malformed/schema-invalid live critic reply MUST emit fail-closed finding & force Stage 3 INCOMPLETE
    const criticPrompts = [];
    const badCrit = await runCritiqueStage({
      payloadDir: prep.payloadDir,
      stage2OutDir: prep.stage2OutDir,
      expectedManifestSha256: prep.manifestSha256,
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch("Looks fine, no issues found!", { capturedPrompts: criticPrompts }),
    });
    assert.match(criticPrompts[0], /"verdict".*"score".*"confidence".*"summary".*"findings"/);
    // This fixture supplies its own technical rubric. The prose pass must still run.
    assert.match(criticPrompts[0], /fit \(1\): Dimensional fit/);
    assert.match(criticPrompts[0], /general prose review alongside the supplied rubric/);
    assert.match(criticPrompts[0], /observation, simulation and conjecture/);
    assert.match(criticPrompts[0], /Never infer authorship from style/);
    assert.match(criticPrompts[0], /reader impact and supply a specific cut or rewrite/);
    assert.equal(badCrit.schema_valid, false);
    assert.equal(badCrit.risk_count, 1);
    assert.equal(badCrit.findings[0].id, "critic-schema-invalid");
    assert.equal(badCrit.findings[0].severity, "blocker");

    let judgeCalledOnBadCrit = false;
    const adjBadCrit = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-bad-crit"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: async () => {
        judgeCalledOnBadCrit = true;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ verdict: "approve", score: 0.99, confidence: 0.99, summary: "Should not run" }) } }],
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(adjBadCrit.result.verdict, "INCOMPLETE");
    assert.equal(adjBadCrit.result.score, 0);
    assert.equal(judgeCalledOnBadCrit, false, "Stage 3 must fail closed on schema-invalid critic without approving");

    // 3. Valid live critic returning zero findings (`approve`)
    const goodCrit = await runCritiqueStage({
      payloadDir: prep.payloadDir,
      stage2OutDir: prep.stage2OutDir,
      expectedManifestSha256: prep.manifestSha256,
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch(
        JSON.stringify({
          verdict: "approve",
          score: 0.94,
          confidence: 0.92,
          summary: "No mechanical or tolerance blockers found.",
          findings: [],
        }),
      ),
    });
    assert.equal(goodCrit.schema_valid, true);
    assert.equal(goodCrit.risk_count, 0);
    assert.deepEqual(goodCrit.findings, []);

    // Offline fallback with risk_count=0 MUST NEVER emit APPROVE or oracle_passed=true
    const offlineZeroRisk = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-offline-zero"),
    });
    assert.equal(offlineZeroRisk.result.verdict, "NEEDS_REVIEW");
    assert.equal(offlineZeroRisk.result.live, false);
    assert.equal(offlineZeroRisk.result.oracle_passed, false);
    assert.equal(offlineZeroRisk.atif.extra.oracle_passed, false);
    assert.equal(offlineZeroRisk.atif.extra.foundry.stages[3].status, "failed");

    // Stage 3 adjudicate MUST fail closed when local allowlists are unset
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: prep.vaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "out-no-env"),
          gatewayUrl: "https://ai-gateway.local/v1",
          env: {},
          fetchImpl: makeGatewayFetch(
            JSON.stringify({ verdict: "approve", score: 0.95, confidence: 0.95, summary: "Blocked by missing allowlist." }),
          ),
        }),
      /LOCAL_GATEWAY_ALLOWED_HOSTS/,
    );

    // 4. Live judge APPROVE with valid confidence -> APPROVE (and verify prompt includes `confidence`)
    const judgePrompts = [];
    const adjApprove = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-approve"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      verifierResult: { passed: true, score: 0.96, summary: "Strict boolean verifier passed." },
      fetchImpl: makeGatewayFetch(
        JSON.stringify({ verdict: "approve", score: 0.93, confidence: 0.91, summary: "Verified and approved." }),
        { capturedPrompts: judgePrompts },
      ),
    });
    assert.match(judgePrompts[0], /"confidence"/);
    assert.equal(adjApprove.result.verdict, "APPROVE");
    assert.equal(adjApprove.result.score, 0.93);
    assert.equal(adjApprove.result.stages.verifier_pass, true);

    // 5. Live judge REJECT -> REJECT even with high score
    const adjReject = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-reject"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch(
        JSON.stringify({ verdict: "reject", score: 0.9, confidence: 0.9, summary: "Explicit judge reject." }),
      ),
    });
    assert.equal(adjReject.result.verdict, "REJECT");

    // 6. Live judge high-scoring `needs_review` -> INCOMPLETE (never approves!)
    const adjNeedsReview = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-needs-review"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch(
        JSON.stringify({ verdict: "needs_review", score: 0.95, confidence: 0.9, summary: "Requires human check." }),
      ),
    });
    assert.equal(adjNeedsReview.result.verdict, "INCOMPLETE");

    // 7. Live judge high-scoring `error` -> INCOMPLETE with score=0 (never approves!)
    const adjError = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-error"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch(
        JSON.stringify({ verdict: "error", score: 0.99, confidence: 0.9, summary: "Internal judge error." }),
      ),
    });
    assert.equal(adjError.result.verdict, "INCOMPLETE");
    assert.equal(adjError.result.score, 0);

    // 8. Live judge missing required `confidence` -> schema-invalid -> INCOMPLETE with score=0 (never approves!)
    const adjMissingConf = await runAdjudicateStage({
      vaultDir: prep.vaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "out-missing-conf"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: trustedLocalEnv,
      fetchImpl: makeGatewayFetch(
        JSON.stringify({ verdict: "approve", score: 0.95, summary: "Missing required confidence field." }),
      ),
    });
    assert.equal(adjMissingConf.result.verdict, "INCOMPLETE");
    assert.equal(adjMissingConf.result.score, 0);

    // 9. String "false" (and "true") verifier passed value MUST fail closed to REJECT with verifier_pass=false
    for (const nonBoolPassed of ["false", "true"]) {
      const adjStrVerifier = await runAdjudicateStage({
        vaultDir: prep.vaultDir,
        stage2OutDir: prep.stage2OutDir,
        outDir: path.join(tmp, `out-str-verifier-${nonBoolPassed}`),
        gatewayUrl: "https://ai-gateway.local/v1",
        env: trustedLocalEnv,
        verifierResult: /** @type {any} */ ({ passed: nonBoolPassed, score: 0.99, summary: `String ${nonBoolPassed}` }),
        fetchImpl: makeGatewayFetch(
          JSON.stringify({ verdict: "approve", score: 0.95, confidence: 0.95, summary: "Judge tried to approve." }),
        ),
      });
      assert.equal(adjStrVerifier.result.verdict, "REJECT", `String passed="${nonBoolPassed}" must be rejected`);
      assert.equal(adjStrVerifier.result.stages.verifier_pass, false);
      assert.equal(adjStrVerifier.result.score, 0.25);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("workflow YAML invariants: ACT_OUT_DIR transport gating, egress_allowed gating with retention-days: 1, single-pod local-only, and mirror parity", () => {
  const advWorkflowPath = path.join(REPO_ROOT, ".forgejo/workflows/adversarial-review.yaml");
  const advMirrorPath = path.join(REPO_ROOT, "docs/runbooks/k8s/base/files/adversarial-review.yaml");
  const mrWorkflowPath = path.join(REPO_ROOT, ".forgejo/workflows/map-reduce.yaml");
  const mrMirrorPath = path.join(REPO_ROOT, "docs/runbooks/k8s/base/files/map-reduce.yaml");
  const prMultiPath = path.join(REPO_ROOT, "docs/runbooks/k8s/base/files/pr-schema-multi-harness.yaml");
  const advEvalPath = path.join(REPO_ROOT, "docs/runbooks/k8s/base/files/adversarial-research-eval.yaml");

  const advYaml = fs.readFileSync(advWorkflowPath, "utf-8");
  const advMirror = fs.readFileSync(advMirrorPath, "utf-8");
  const mrYaml = fs.readFileSync(mrWorkflowPath, "utf-8");
  const mrMirror = fs.readFileSync(mrMirrorPath, "utf-8");
  const prMultiYaml = fs.readFileSync(prMultiPath, "utf-8");
  const advEvalYaml = fs.readFileSync(advEvalPath, "utf-8");

  // 1. Byte-identical mirror parity
  assert.equal(advYaml, advMirror, "adversarial-review.yaml mirror in docs/runbooks/k8s/base/files must stay byte-identical");
  assert.equal(mrYaml, mrMirror, "map-reduce.yaml mirror in docs/runbooks/k8s/base/files must stay byte-identical");

  // 2. Zero env.ACT checks in executable YAML (Forgejo runner sets ACT=true on live runs); must key on env.ACT_OUT_DIR
  for (const [name, content] of [
    ["adversarial-review.yaml", advYaml],
    ["map-reduce.yaml", mrYaml],
    ["pr-schema-multi-harness.yaml", prMultiYaml],
    ["adversarial-research-eval.yaml", advEvalYaml],
  ]) {
    const nonCommentLines = content
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    assert.equal(/\benv\.ACT\b/.test(nonCommentLines), false, `${name} must not use env.ACT (live forgejo-runner sets ACT=true)`);
    assert.match(nonCommentLines, /env\.ACT_OUT_DIR == ''/, `${name} must gate artifact transport on env.ACT_OUT_DIR == ''`);
  }

  // 3. Every upload-artifact and download-artifact step in adversarial-review.yaml MUST be gated on
  //    egress_allowed == 'true' and every upload-artifact MUST declare retention-days: 1
  const uploadBlocks = advYaml.match(/- name: Upload [^\n]+ artifact[\s\S]*?if-no-files-found: error/g) ?? [];
  assert.equal(uploadBlocks.length, 4, `Expected 4 upload-artifact steps in adversarial-review.yaml, found ${uploadBlocks.length}`);
  for (const block of uploadBlocks) {
    assert.match(block, /if: \$\{\{ env\.ACT_OUT_DIR == '' && .*egress_allowed == 'true'/, `Upload step must gate on ACT_OUT_DIR == '' and egress_allowed == 'true':\n${block}`);
    assert.match(block, /retention-days: 1\n/, `Upload step must set retention-days: 1:\n${block}`);
  }

  const downloadBlocks = advYaml.match(/- name: Download [^\n]+ artifact[\s\S]*?path: [^\n]+/g) ?? [];
  assert.equal(downloadBlocks.length, 6, `Expected 6 download-artifact steps in adversarial-review.yaml, found ${downloadBlocks.length}`);
  for (const block of downloadBlocks) {
    assert.match(block, /if: \$\{\{ env\.ACT_OUT_DIR == '' && needs\.prepare\.outputs\.egress_allowed == 'true'/, `Download step must gate on ACT_OUT_DIR == '' and egress_allowed == 'true':\n${block}`);
  }

  // 4. Local-only executes inline inside prepare; Stage 2 jobs (propose/critique) NEVER receive local secrets or vault keys
  const proposeIdx = advYaml.indexOf("\n  propose:\n");
  const critiqueIdx = advYaml.indexOf("\n  critique:\n");
  const adjudicateIdx = advYaml.indexOf("\n  adjudicate:\n");
  assert.ok(proposeIdx > 0 && critiqueIdx > proposeIdx && adjudicateIdx > critiqueIdx);

  const prepareSection = advYaml.slice(0, proposeIdx);
  const stage2Section = advYaml.slice(proposeIdx, adjudicateIdx);
  assert.match(prepareSection, /id: local_propose/);
  assert.match(prepareSection, /id: local_critique/);
  assert.match(prepareSection, /id: local_adj/);
  assert.match(prepareSection, /steps\.prep\.outputs\.egress_allowed != 'true'/);
  assert.equal(/FOUNDRY_VAULT_KEY|LOCAL_OPENAI_API_KEY|LOCAL_AI_GATEWAY_URL/.test(stage2Section), false, "Stage 2 jobs must never reference FOUNDRY_VAULT_KEY or local gateway secrets/URLs");
});

test("ephemeral K8s Stage-1 AEAD vault handoff: encrypts with FOUNDRY_VAULT_KEY, decrypts across pods, and fails closed on missing/wrong/tampered key or vault", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adv-vault-ws-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adv-vault-run-"));
  const vaultKey = "foundry-test-vault-key-32-bytes-minimum!";

  try {
    fs.writeFileSync(path.join(ws, "spec.json"), JSON.stringify({ inner_mm: [88, 56, 46], keepouts: ["KEEP_001"] }));

    const req = {
      schema_version: "adversarial-review-v1",
      run_id: "ephemeral-k8s-01",
      use_case: "blind-enclosure-cad",
      data_boundary: "sanitized-external-ok",
      execution_mode: "n2k-delegated",
      purpose: "usage",
      subject: { prompt: "Build enclosure for TopSecretBoardX99." },
      n2k: {
        tier: "tier2-deidentified",
        stage2_prompt: "Design enclosure for KEEP_001 matching spec.json.",
        allowlisted_files: ["spec.json"],
        allowlisted_env: [],
        forbidden_terms: ["TopSecretBoardX99"],
        token_map: { KEEP_001: "TopSecretBoardX99" },
      },
      models: { proposer: "model-b", critic: "model-c", judge: "model-a" },
      verification: { require_live: false, min_score: 0.75, fail_closed_on_leak: true },
    };

    // Short vault key MUST fail closed
    assert.throws(
      () =>
        runPrepareStage({
          request: req,
          workspaceRoot: ws,
          vaultDir: path.join(tmp, "short-vault"),
          payloadDir: path.join(tmp, "short-payload"),
          vaultKey: "too-short",
        }),
      /at least 16 bytes/,
    );

    const prep = runPrepareStage({
      request: req,
      workspaceRoot: ws,
      vaultDir: path.join(tmp, "pod1-vault"),
      payloadDir: path.join(tmp, "pod1-payload"),
      stage2OutDir: path.join(tmp, "pod2-stage2-out"),
      vaultKey,
    });
    assert.equal(prep.vaultEncrypted, true);
    assert.ok(prep.vaultEnvelopePath && fs.existsSync(prep.vaultEnvelopePath));
    assert.match(prep.vaultEnvelopeSha256, /^[0-9a-f]{64}$/);
    assert.equal(prep.vaultEnvelopePath.startsWith(prep.payloadDir), false, "Encrypted vault must stay disjoint from payloadDir");

    // Verify ciphertext envelope contains ZERO plaintext private literals
    const rawEnvelopeText = fs.readFileSync(prep.vaultEnvelopePath, "utf-8");
    assert.equal(rawEnvelopeText.includes("TopSecretBoardX99"), false, "Ciphertext envelope must never expose plaintext private literals");

    await runProposeStage({
      payloadDir: prep.payloadDir,
      stage2OutDir: prep.stage2OutDir,
      expectedManifestSha256: prep.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prep.payloadDir,
      stage2OutDir: prep.stage2OutDir,
      expectedManifestSha256: prep.manifestSha256,
    });

    // Copy encrypted envelope to ephemeral pod 4 and wipe pod 1's local vault completely!
    const pod4EnvelopePath = path.join(tmp, "pod4-envelope", "stage1-vault.enc.json");
    fs.mkdirSync(path.dirname(pod4EnvelopePath), { recursive: true });
    fs.copyFileSync(prep.vaultEnvelopePath, pod4EnvelopePath);
    fs.rmSync(prep.vaultDir, { recursive: true, force: true });
    const ephemeralVaultDir = path.join(tmp, "pod4-empty-vault");

    // 1. Missing both local vault and encrypted envelope -> fails closed
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: ephemeralVaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "pod4-out-none"),
          dryRun: true,
        }),
      /FOUNDRY_VAULT_KEY/,
    );

    // 2. Encrypted envelope present without FOUNDRY_VAULT_KEY -> fails closed
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: ephemeralVaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "pod4-out-nokey"),
          vaultEnvelopePath: pod4EnvelopePath,
          expectedVaultSha256: prep.vaultEnvelopeSha256,
          expectedManifestSha256: prep.manifestSha256,
          expectedRunId: prep.runId,
          dryRun: true,
        }),
      /FOUNDRY_VAULT_KEY is missing/,
    );

    // 3. Wrong FOUNDRY_VAULT_KEY -> AEAD auth tag fails closed
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: ephemeralVaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "pod4-out-wrongkey"),
          vaultEnvelopePath: pod4EnvelopePath,
          vaultKey: "completely-different-wrong-vault-key!",
          expectedVaultSha256: prep.vaultEnvelopeSha256,
          expectedManifestSha256: prep.manifestSha256,
          expectedRunId: prep.runId,
          dryRun: true,
        }),
      /AEAD authentication\/decryption failed/,
    );

    // 4. Tampered expectedVaultSha256 -> fails closed before decryption
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: ephemeralVaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "pod4-out-badsha"),
          vaultEnvelopePath: pod4EnvelopePath,
          vaultKey,
          expectedVaultSha256: "0".repeat(64),
          expectedManifestSha256: prep.manifestSha256,
          expectedRunId: prep.runId,
          dryRun: true,
        }),
      /SHA-256 mismatch/,
    );

    // 5. Wrong expectedManifestSha256 -> AAD binding fails closed
    await assert.rejects(
      () =>
        runAdjudicateStage({
          vaultDir: ephemeralVaultDir,
          stage2OutDir: prep.stage2OutDir,
          outDir: path.join(tmp, "pod4-out-badmanifest"),
          vaultEnvelopePath: pod4EnvelopePath,
          vaultKey,
          expectedVaultSha256: prep.vaultEnvelopeSha256,
          expectedManifestSha256: "f".repeat(64),
          expectedRunId: prep.runId,
          dryRun: true,
        }),
      /manifest_sha256 mismatch/,
    );

    // 6. Valid FOUNDRY_VAULT_KEY + intact envelope -> decrypts in memory and re-hydrates with fidelity 1.0!
    const adjEphemeral = await runAdjudicateStage({
      vaultDir: ephemeralVaultDir,
      stage2OutDir: prep.stage2OutDir,
      outDir: path.join(tmp, "pod4-out-ok"),
      vaultEnvelopePath: pod4EnvelopePath,
      vaultKey,
      expectedVaultSha256: prep.vaultEnvelopeSha256,
      expectedManifestSha256: prep.manifestSha256,
      expectedRunId: prep.runId,
      gatewayUrl: "https://ai-gateway.local/v1",
      env: {
        LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.local",
        LOCAL_GATEWAY_ALLOWED_MODELS: "model-a",
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: "approve",
                    score: 0.95,
                    confidence: 0.93,
                    summary: "Ephemeral K8s Stage 3 judge approved re-hydrated proposal.",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    assert.equal(adjEphemeral.result.verdict, "REVISE_APPLIED");
    assert.equal(adjEphemeral.result.live, true);
    assert.equal(adjEphemeral.result.oracle_passed, true);
    assert.equal(adjEphemeral.result.n2k_audit.rehydration_fidelity, 1.0);
    assert.ok(adjEphemeral.result.stages.proposal.includes("TopSecretBoardX99"));
    assert.equal(fs.existsSync(path.join(ephemeralVaultDir, "stage1-vault.json")), false, "Decryption stays strictly in memory");

    // 7. Direct round-trip unit check on encryptStage1Vault / decryptStage1Vault tamper rejection
    const enc = encryptStage1Vault(
      { schema_version: "adversarial-stage1-vault-v1", run_id: "r1", preflight: { manifest_sha256: "abc123" } },
      vaultKey,
    );
    assert.equal(decryptStage1Vault(enc, vaultKey, { runId: "r1", manifestSha256: "abc123" }).run_id, "r1");
    const tampered = { ...enc, ciphertext_b64: Buffer.from("tampered-bytes").toString("base64") };
    assert.throws(() => decryptStage1Vault(tampered, vaultKey, { runId: "r1", manifestSha256: "abc123" }), /AEAD/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("offline oracle contract: live default CLI fails closed on NEEDS_REVIEW when offline (risk_count > 0), while explicit dry_run=true exits 0 with live=false and oracle_passed=false", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "adv-cli-ws-"));
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adv-cli-out-"));
  const scriptPath = path.join(__dirname, "index.mjs");

  try {
    fs.writeFileSync(path.join(ws, "spec.json"), JSON.stringify({ inner_mm: [88, 56, 46] }));
    const reqPath = path.join(ws, "req.json");
    fs.writeFileSync(
      reqPath,
      JSON.stringify({
        schema_version: "adversarial-review-v1",
        run_id: "cli-offline-01",
        use_case: "blind-enclosure-cad",
        data_boundary: "local-only",
        execution_mode: "local-only",
        purpose: "usage",
        subject: { prompt: "Design reversible enclosure matching spec.json.", workspace_files: ["spec.json"] },
        models: { proposer: "model-a", critic: "model-b", judge: "model-a" },
        verification: { require_live: false, min_score: 0.75, fail_closed_on_leak: true },
      }),
    );

    const baseEnv = {
      ...process.env,
      INPUT_REQUEST_FILE: reqPath,
      INPUT_WORKSPACE_ROOT: ws,
      INPUT_RUN_ID: "cli-offline-01",
      INPUT_VAULT_DIR: path.join(outRoot, "vault"),
      INPUT_PAYLOAD_DIR: path.join(outRoot, "payload"),
      INPUT_STAGE2_OUT_DIR: path.join(outRoot, "s2out"),
      INPUT_OUT_DIR: path.join(outRoot, "out"),
      OPENAI_BASE_URL: "",
      AI_GATEWAY_URL: "",
      INPUT_OPENAI_BASE_URL: "",
    };

    // 1. Live default mode (INPUT_DRY_RUN=false) without gateway -> MUST fail closed (exit 1) with NEEDS_REVIEW + oracle_passed=false
    const ghOutLive = path.join(outRoot, "gh-out-live.txt");
    const liveRun = spawnSync(process.execPath, [scriptPath], {
      env: { ...baseEnv, INPUT_STAGE: "all", INPUT_DRY_RUN: "false", GITHUB_OUTPUT: ghOutLive },
      encoding: "utf-8",
    });
    assert.equal(liveRun.status, 1, `Expected live offline run to exit 1 (fail-closed), got ${liveRun.status}: ${liveRun.stdout}\n${liveRun.stderr}`);
    const liveOutText = fs.readFileSync(ghOutLive, "utf-8");
    assert.match(liveOutText, /^verdict=NEEDS_REVIEW$/m);
    assert.match(liveOutText, /^live=false$/m);
    assert.match(liveOutText, /^oracle_passed=false$/m);
    const liveResult = JSON.parse(fs.readFileSync(path.join(outRoot, "out", "result.json"), "utf-8"));
    assert.equal(liveResult.verdict, "NEEDS_REVIEW");
    assert.equal(liveResult.live, false);
    assert.equal(liveResult.dry_run, false);
    assert.equal(liveResult.oracle_passed, false);
    assert.ok(liveResult.stages.risk_count > 0);

    // 2. Explicit dry_run=true -> exits 0 while STILL marking verdict=NEEDS_REVIEW, live=false, oracle_passed=false
    const ghOutDry = path.join(outRoot, "gh-out-dry.txt");
    const dryRun = spawnSync(process.execPath, [scriptPath], {
      env: { ...baseEnv, INPUT_STAGE: "all", INPUT_DRY_RUN: "true", GITHUB_OUTPUT: ghOutDry },
      encoding: "utf-8",
    });
    assert.equal(dryRun.status, 0, `Expected explicit dry_run=true to exit 0, got ${dryRun.status}: ${dryRun.stdout}\n${dryRun.stderr}`);
    const dryOutText = fs.readFileSync(ghOutDry, "utf-8");
    assert.match(dryOutText, /^verdict=NEEDS_REVIEW$/m);
    assert.match(dryOutText, /^live=false$/m);
    assert.match(dryOutText, /^oracle_passed=false$/m);
    const dryResult = JSON.parse(fs.readFileSync(path.join(outRoot, "out", "result.json"), "utf-8"));
    assert.equal(dryResult.verdict, "NEEDS_REVIEW");
    assert.equal(dryResult.live, false);
    assert.equal(dryResult.dry_run, true);
    assert.equal(dryResult.oracle_passed, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outRoot, { recursive: true, force: true });
  }
});
