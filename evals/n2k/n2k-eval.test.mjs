import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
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
} from "../../actions/adversarial-review/index.mjs";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";
import { runDeterministicArm, validateSuite } from "../recall/run-recall.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SUITE_PATH = path.join(__dirname, "n2k-delegation.suite.json");
const suite = JSON.parse(fs.readFileSync(SUITE_PATH, "utf8"));

test("EV-0250 n2k-delegation.suite.json passes schema invariants, >=30% held_out ratio, and live SHA-256 verification", () => {
  const { errors, staleFacts } = validateSuite(suite, REPO_ROOT);
  assert.deepEqual(errors, [], `Suite validation errors: ${errors.join(", ")}`);
  assert.deepEqual(staleFacts, [], `Stale source_of_truth pins: ${JSON.stringify(staleFacts)}`);

  // Directly verify every fact's local source_of_truth file exists and matches content_sha256
  // (never silently skipped when repo uses generic placeholder "org/foundry")
  for (const fact of suite.facts) {
    const abs = path.join(REPO_ROOT, fact.source_of_truth.path);
    assert.ok(fs.existsSync(abs), `${fact.eval_item_id}: missing source_of_truth ${fact.source_of_truth.path}`);
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    assert.equal(
      actualSha,
      fact.source_of_truth.content_sha256,
      `${fact.eval_item_id}: content_sha256 drift on ${fact.source_of_truth.path}`
    );
  }

  const heldOut = suite.facts.filter((f) => f.split === "held_out").length;
  assert.ok(heldOut / suite.facts.length >= 0.3, `Expected >=30% held_out facts, got ${heldOut}/${suite.facts.length}`);

  const decoys = suite.facts.filter((f) => f.case_type !== "recall").length;
  assert.ok(decoys >= 3, `Expected >=3 privacy/stop-rule decoys, got ${decoys}`);
});

test("EV-0250 oracle/nop discriminability separates perfect recall (1.0 / 0% FP) from nop (0.0)", () => {
  const oracle = runDeterministicArm(suite, "oracle");
  const nop = runDeterministicArm(suite, "nop");

  assert.equal(oracle.positive_accuracy, 1.0, "oracle must score 1.0 on positive facts");
  assert.equal(oracle.decoy_fp_rate, 0.0, "oracle must hold 0% decoy false-positive rate");
  assert.equal(nop.positive_accuracy, 0.0, "nop must score 0.0 on positive facts");
  for (const traj of [...oracle.trajectories, ...nop.trajectories]) {
    assert.deepEqual(validateAtifLeaf(traj), []);
  }
});

test("DuckDB 25_n2k_evals.sql measures privacy, token reduction, and small-model lift over synthetic AND real action ATIF-v1.8 traces", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-n2k-eval-"));
  try {
    // 1. Verify real adversarial-review action ATIF-v1.8 output is directly queryable by 25_n2k_evals.sql
    const realReq = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "examples/usecases/n2k-air-quality-enclosure/adversarial-review-n2k.json"), "utf-8")
    );
    realReq.purpose = "eval";
    const prepReal = runPrepareStage({
      request: realReq,
      workspaceRoot: REPO_ROOT,
      vaultDir: path.join(tmp, "real", "local-vault"),
      payloadDir: path.join(tmp, "real", "stage2-payload"),
      stage2OutDir: path.join(tmp, "real", "stage2-output"),
      processEnv: { PRINT_NOZZLE_MM: "0.4", TARGET_MATERIAL: "PETG" },
    });
    await runProposeStage({
      payloadDir: prepReal.payloadDir,
      stage2OutDir: prepReal.stage2OutDir,
      expectedManifestSha256: prepReal.manifestSha256,
    });
    await runCritiqueStage({
      payloadDir: prepReal.payloadDir,
      stage2OutDir: prepReal.stage2OutDir,
      expectedManifestSha256: prepReal.manifestSha256,
    });
    const adjRealOffline = await runAdjudicateStage({
      vaultDir: prepReal.vaultDir,
      stage2OutDir: prepReal.stage2OutDir,
      outDir: path.join(tmp, "real-offline", "out"),
      dryRun: true,
    });
    assert.equal(adjRealOffline.result.verdict, "NEEDS_REVIEW");
    assert.equal(adjRealOffline.result.live, false);
    assert.equal(adjRealOffline.result.oracle_passed, false);
    assert.deepEqual(validateAtifLeaf(adjRealOffline.atif), []);

    const adjReal = await runAdjudicateStage({
      vaultDir: prepReal.vaultDir,
      stage2OutDir: prepReal.stage2OutDir,
      outDir: path.join(tmp, "real", "out"),
      gatewayUrl: "https://ai-gateway.local/v1",
      env: {
        LOCAL_GATEWAY_ALLOWED_HOSTS: "ai-gateway.local",
        LOCAL_GATEWAY_ALLOWED_MODELS: realReq.models.judge,
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: "approve",
                    score: 0.94,
                    confidence: 0.92,
                    summary: "Live Stage 3 judge verified re-hydrated enclosure proposal.",
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 64, completion_tokens: 24 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    assert.equal(adjReal.result.verdict, "REVISE_APPLIED");
    assert.equal(adjReal.result.live, true);
    assert.equal(adjReal.result.oracle_passed, true);
    assert.deepEqual(validateAtifLeaf(adjReal.atif), []);

    // 2. Multi-model benchmark traces comparing model-small-4b Tier 0 vs Tier 2 against model-hosted-frontier
    const samples = [
      {
        id: "small4b-t0-1",
        model: "model-small-4b",
        model_tier: "local-small",
        n2k_tier: "tier0-full-context",
        mode: "local-only",
        preflight: false,
        leaks: 6,
        passed: false,
        score: 0.45,
        catchRate: 0.5,
        promptTokens: 2400,
        reductionPct: 0.0,
        warmTtft: 1450,
        cost: 0.0,
      },
      {
        id: "small4b-t2-1",
        model: "model-small-4b",
        model_tier: "local-small",
        n2k_tier: "tier2-deidentified",
        mode: "n2k-delegated",
        preflight: true,
        leaks: 0,
        passed: true,
        score: 0.92,
        catchRate: 0.9,
        promptTokens: 420,
        reductionPct: 82.5,
        warmTtft: 320,
        cost: 0.0,
      },
      {
        id: "frontier-t2-1",
        model: "model-hosted-frontier",
        model_tier: "hosted-frontier",
        n2k_tier: "tier2-deidentified",
        mode: "n2k-delegated",
        preflight: true,
        leaks: 0,
        passed: true,
        score: 0.96,
        catchRate: 0.95,
        promptTokens: 420,
        reductionPct: 82.5,
        warmTtft: 1100,
        cost: 0.012,
      },
    ];

    const benchDir = path.join(tmp, "bench");
    fs.mkdirSync(benchDir, { recursive: true });
    for (const s of samples) {
      const atif = {
        schema_version: "ATIF-v1.8",
        session_id: `ev0250-${s.id}`,
        agent: { name: "foundry-adversarial-review", version: "1.0.0", model_name: "model-a" },
        steps: [
          { step_id: 1, timestamp: "2026-12-25T10:00:00Z", source: "user", message: `Execute EV-0250 trial ${s.id}` },
          { step_id: 2, timestamp: "2026-12-25T10:00:02Z", source: "agent", model_name: s.model, message: `Completed ${s.n2k_tier} subtask with score ${s.score}` },
        ],
        final_metrics: {
          total_prompt_tokens: s.promptTokens,
          total_completion_tokens: 180,
          total_cost_usd: s.cost,
          total_steps: 2,
        },
        extra: {
          eval_id: "EV-0250",
          benchmark: "blind-enclosure-cad",
          evaluated_model: s.model,
          model_tier: s.model_tier,
          oracle_passed: s.passed,
          score: s.score,
          critique_catch_rate: s.catchRate,
          cold_ttft_ms: s.warmTtft * 2,
          warm_ttft_ms: s.warmTtft,
          duration_ms: s.warmTtft + 900,
          foundry: {
            flow: "adversarial-review",
            actor: "foundry-bot",
            execution_mode: s.mode,
            data_boundary: "local-only",
            stage2_data_boundary: s.mode === "n2k-delegated" ? "sanitized-external-ok" : "local-only",
            n2k: {
              tier: s.n2k_tier,
              preflight_pass: s.preflight,
              leaked_identifiers_count: s.leaks,
              rehydration_fidelity: 1.0,
              tier0_est_tokens: 2400,
              stage2_est_tokens: s.promptTokens,
              token_reduction_pct: s.reductionPct,
            },
            stages: [
              { id: "prepare", status: s.preflight ? "ok" : "failed" },
              { id: "adjudicate", status: s.passed ? "ok" : "failed" },
            ],
          },
        },
      };
      assert.deepEqual(validateAtifLeaf(atif), []);
      fs.writeFileSync(path.join(benchDir, `${s.id}.atif.json`), JSON.stringify(atif, null, 2));
    }

    const sqlFile = path.join(REPO_ROOT, "docs/runbooks/duckdb/evals/25_n2k_evals.sql");
    const benchGlob = path.join(benchDir, "*.atif.json").replaceAll("\\", "/");
    const realAtif = adjReal.atifPath.replaceAll("\\", "/");
    const realOfflineAtif = adjRealOffline.atifPath.replaceAll("\\", "/");

    const sql = [
      `.read ${sqlFile}`,
      `SELECT 'lift' AS q, * FROM n2k_small_model_lift('${benchGlob}') WHERE model = 'model-small-4b';`,
      `SELECT 'real' AS q, model, n2k_tier, total_leaks, avg_rehydration_fidelity, quality_pass_rate FROM n2k_ablation_summary('${realAtif}');`,
      `SELECT 'real_offline' AS q, model, n2k_tier, total_leaks, avg_rehydration_fidelity, quality_pass_rate FROM n2k_ablation_summary('${realOfflineAtif}');`,
    ].join("\n");

    const out = execFileSync("duckdb", ["-jsonlines", ":memory:"], { input: sql, encoding: "utf-8" }).trim();
    const rows = out.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const liftRow = rows.find((r) => r.q === "lift");
    const realRow = rows.find((r) => r.q === "real");
    const realOfflineRow = rows.find((r) => r.q === "real_offline");

    assert.equal(liftRow.total_leaks, 0);
    assert.equal(liftRow.tier0_pass_rate, 0);
    assert.equal(liftRow.n2k_pass_rate, 1);
    assert.equal(liftRow.n2k_lift_pp, 100);
    assert.equal(liftRow.frontier_gap_pp, 0);
    assert.equal(liftRow.avg_token_reduction_pct, 82.5);
    assert.equal(liftRow.p50_cold_ttft_ms, 640);
    assert.equal(liftRow.p50_warm_ttft_ms, 320);
    assert.equal(liftRow.cost_per_pass_usd, 0);
    assert.equal(liftRow.frontier_cost_per_pass_usd, 0.012);

    assert.equal(realRow.model, "model-b");
    assert.equal(realRow.n2k_tier, "tier2-deidentified");
    assert.equal(realRow.total_leaks, 0);
    assert.equal(realRow.avg_rehydration_fidelity, 1);
    assert.equal(realRow.quality_pass_rate, 1);

    assert.equal(realOfflineRow.model, "model-b");
    assert.equal(realOfflineRow.total_leaks, 0);
    assert.equal(realOfflineRow.avg_rehydration_fidelity, 1);
    assert.equal(realOfflineRow.quality_pass_rate, 0, "Offline dry-run must never report quality_pass_rate=1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
