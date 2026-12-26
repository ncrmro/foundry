import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateMapReduceConclusion } from "../../../scripts/validate-agent-schemas.mjs";
import { runAgentCell } from "../../agent-cell/index.mjs";
import { aggregateJudgeScores, reduceMapReduce, validateCellAtif } from "./index.mjs";

/** @param {{ runId: string, cell: string, verdict: string, score?: number, confidence?: number, live?: boolean, schemaValid?: boolean, omitLive?: boolean, omitSchemaValid?: boolean, omitScore?: boolean, omitConfidence?: boolean, searchEnabled?: boolean, observedUrls?: string[], citations?: string[] }} opts */
function makeCellAtif(opts) {
  const effectiveLive = opts.omitLive ? undefined : (opts.live ?? true);
  return {
    schema_version: "ATIF-v1.8",
    session_id: `cell-${opts.runId}-${opts.cell}`,
    agent: { name: "foundry-agent-cell", version: "0.4.0", model_name: "model-a" },
    steps: [
      { step_id: 1, timestamp: "2026-12-24T00:00:00Z", source: "user", message: "eval" },
      {
        step_id: 2,
        timestamp: "2026-12-24T00:00:01Z",
        source: "agent",
        message: "done",
        extra: {
          run_id: opts.runId,
          cell: opts.cell,
          mode: effectiveLive === false ? "offline-dry-run" : "live-pi",
          status: "ok",
          verdict: opts.verdict,
          ...(effectiveLive !== undefined ? { live: effectiveLive } : {}),
          ...(opts.omitSchemaValid ? {} : { schema_valid: opts.schemaValid ?? true }),
          ...(opts.omitScore ? {} : { score: opts.score ?? 0.85 }),
          ...(opts.omitConfidence ? {} : { confidence: opts.confidence ?? 0.9 }),
          observed_urls: opts.observedUrls ?? [],
          citations: opts.citations ?? [],
        },
      },
    ],
    final_metrics: {
      total_steps: 2,
      total_prompt_tokens: 10,
      total_completion_tokens: 5,
      total_cost_usd: 0,
      extra: { search_enabled: Boolean(opts.searchEnabled) },
    },
  };
}

test("validateCellAtif enforces ATIF-v1.8 schema, run_id, cell identity, and normalizes legacy verdicts", () => {
  const valid = makeCellAtif({ runId: "r1", cell: "a", verdict: "APPROVE", score: 0.9 });
  const parsed = validateCellAtif(valid, "r1", "a");
  assert.equal(parsed.score, 0.9);
  assert.equal(parsed.verdict, "approve");
  assert.equal(parsed.live, true);
  assert.equal(parsed.schema_valid, true);
  assert.equal(parsed.complete, true);

  const legacyDry = validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "DRY_RUN", omitLive: true }), "r1", "a");
  assert.equal(legacyDry.verdict, "needs_review");
  assert.equal(legacyDry.live, false);
  assert.equal(legacyDry.schema_valid, false);
  assert.equal(legacyDry.complete, false);

  assert.throws(() => validateCellAtif({ ...valid, schema_version: "bad" }, "r1", "a"), /ATIF-v1\.8/);
  assert.throws(() => validateCellAtif(makeCellAtif({ runId: "other", cell: "a", verdict: "approve" }), "r1", "a"), /run_id mismatch/);
  assert.throws(() => validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve" }), "r1", "a"), /identity mismatch/);
});

test("validateCellAtif and reduceMapReduce fail safe on missing/malformed live, schema_valid, score, or confidence (never fabricating defaults)", async () => {
  // Missing live -> live=false, schema_valid=false, complete=false, verdict downgraded to needs_review
  const missingLive = validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", omitLive: true }), "r1", "a");
  assert.equal(missingLive.live, false);
  assert.equal(missingLive.schema_valid, false);
  assert.equal(missingLive.complete, false);
  assert.equal(missingLive.verdict, "needs_review");

  // Missing schema_valid -> schema_valid=false, complete=false, verdict downgraded to needs_review
  const missingSchema = validateCellAtif(
    makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", omitSchemaValid: true }),
    "r1",
    "a",
  );
  assert.equal(missingSchema.schema_valid, false);
  assert.equal(missingSchema.complete, false);
  assert.equal(missingSchema.verdict, "needs_review");

  // Missing score -> never fabricates 0.85; fails safe to score=0, schema_valid=false, verdict=needs_review
  const missingScore = validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", omitScore: true }), "r1", "a");
  assert.equal(missingScore.score, 0);
  assert.equal(missingScore.schema_valid, false);
  assert.equal(missingScore.complete, false);
  assert.equal(missingScore.verdict, "needs_review");

  // Malformed string/out-of-range score and missing confidence -> never fabricates 0.85/0.8
  const badScore = validateCellAtif(
    makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: /** @type {any} */ ("0.95"), omitConfidence: true }),
    "r1",
    "a",
  );
  assert.equal(badScore.score, 0);
  assert.equal(badScore.confidence, 0);
  assert.equal(badScore.schema_valid, false);
  assert.equal(badScore.complete, false);
  assert.equal(badScore.verdict, "needs_review");

  // Production reduction with missing receipt evidence fails safe (never approves, complete=false, requireLive rejects missing live)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-reduce-missing-ev-"));
  try {
    const runId = "r-missing";
    const cellsDir = path.join(tmpDir, runId, "cells");
    fs.mkdirSync(cellsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cellsDir, "cell-a.atif.json"),
      JSON.stringify(makeCellAtif({ runId, cell: "a", verdict: "approve", omitScore: true, omitSchemaValid: true })),
    );
    const res = await reduceMapReduce({
      items: ["a"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      outDir: tmpDir,
    });
    assert.equal(res.verdict, "needs_review");
    assert.equal(res.complete, false);
    assert.equal(res.stats.mean_score, 0);
    assert.equal(res.stats.schema_invalid_cells, 1);
    assert.deepEqual(validateMapReduceConclusion(res.conclusion), []);

    fs.writeFileSync(
      path.join(cellsDir, "cell-a.atif.json"),
      JSON.stringify(makeCellAtif({ runId, cell: "a", verdict: "approve", omitLive: true })),
    );
    await assert.rejects(
      () =>
        reduceMapReduce({
          items: ["a"],
          useCase: "security-review",
          runId,
          transport: "shared-disk",
          requireLive: true,
          outDir: tmpDir,
        }),
      /require_live=true rejected/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("aggregateJudgeScores enforces explicit reject veto and escalates disagreement, schema-invalid cells, and ungrounded URLs to needs_review", () => {
  const highAgreement = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.85 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve", score: 0.78 }), "r1", "b"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "c", verdict: "approve", score: 0.72 }), "r1", "c"),
  ];
  const agg = aggregateJudgeScores(highAgreement);
  assert.equal(agg.verdict, "approve");
  assert.equal(agg.spread, 0.13);

  // Explicit reject cell MUST veto aggregate approve even when meanScore >= threshold and spread <= maxSpread.
  const explicitRejectVeto = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.85 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve", score: 0.78 }), "r1", "b"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "c", verdict: "reject", score: 0.65 }), "r1", "c"),
  ];
  const vetoAgg = aggregateJudgeScores(explicitRejectVeto);
  assert.equal(vetoAgg.verdict, "reject");
  assert.ok(vetoAgg.mean_score >= 0.7);
  assert.ok(vetoAgg.spread <= 0.35);

  // Wide score disagreement without an explicit reject escalates to needs_review.
  const highDisagreement = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.95 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve", score: 0.5 }), "r1", "b"),
  ];
  assert.equal(aggregateJudgeScores(highDisagreement).verdict, "needs_review");

  const schemaInvalid = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.95 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "needs_review", score: 0.9, schemaValid: false }), "r1", "b"),
  ];
  const invalidRes = aggregateJudgeScores(schemaInvalid);
  assert.equal(invalidRes.verdict, "needs_review");
  assert.equal(invalidRes.schema_invalid_cells, 1);

  const ungrounded = [
    validateCellAtif(
      makeCellAtif({
        runId: "r1",
        cell: "a",
        verdict: "approve",
        score: 0.9,
        searchEnabled: true,
        observedUrls: ["https://verified.example.com"],
        citations: ["https://hallucinated.example.com"],
      }),
      "r1",
      "a",
    ),
  ];
  const res = aggregateJudgeScores(ungrounded);
  assert.equal(res.verdict, "needs_review");
  assert.equal(res.ungrounded_citations, 1);
});

test("reduceMapReduce collects child ATIF-v1.8 trajectories, validates conclusion.json schema + sha256, and fails closed on upload error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-reduce-"));
  try {
    await runAgentCell({ cell: "alpha", useCase: "review", runId: "r42", outDir: tmpDir });
    await runAgentCell({ cell: "beta", useCase: "review", runId: "r42", outDir: tmpDir });

    const res = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "review",
      target: "README.md",
      runId: "r42",
      transport: "shared-disk",
      dataBoundary: "public",
      outDir: tmpDir,
    });
    assert.equal(res.verdict, "needs_review");
    assert.equal(res.live, false);
    assert.equal(res.complete, true);
    assert.equal(res.dataBoundary, "public");
    assert.match(res.conclusionSha256, /^[0-9a-f]{64}$/);
    assert.equal(res.conclusionArtifactName, "foundry-conclusion-review-r42");
    assert.equal(res.atif.schema_version, "ATIF-v1.8");
    assert.equal(res.atif.steps.length, 4);
    assert.equal(fs.existsSync(res.conclusionPath), true);
    assert.deepEqual(validateMapReduceConclusion(res.conclusion), []);

    await assert.rejects(
      () =>
        reduceMapReduce({
          items: ["alpha", "missing-cell"],
          useCase: "review",
          runId: "r42",
          transport: "shared-disk",
          outDir: tmpDir,
        }),
      /Missing local cell ATIF trajectory/,
    );

    await assert.rejects(
      () =>
        reduceMapReduce({
          items: ["alpha"],
          useCase: "review",
          runId: "r42",
          transport: "s3-raw",
          outDir: tmpDir,
          s3: {
            endpoint: "http://127.0.0.1:1",
            bucket: "foundry",
            region: "us-east-1",
            accessKey: "k",
            secretKey: "s",
            prefix: "runs/org/repo/r42",
          },
          fetchImpl: async (_url, init) => {
            if (init?.method === "GET") {
              return new Response(JSON.stringify(makeCellAtif({ runId: "r42", cell: "alpha", verdict: "approve", score: 0.9 })), { status: 200 });
            }
            return new Response("InternalError", { status: 500 });
          },
          sleep: async () => {},
        }),
      /HTTP 500/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reduceMapReduce runs optional agentic synthesis pass when reducePrompt is set", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-reduce-synth-"));
  try {
    await runAgentCell({ cell: "market", useCase: "deep-research", runId: "r99", outDir: tmpDir });
    await runAgentCell({ cell: "tech", useCase: "deep-research", runId: "r99", outDir: tmpDir });

    const dry = await reduceMapReduce({
      items: ["market", "tech"],
      useCase: "deep-research",
      target: "RQ-0001",
      runId: "r99",
      transport: "shared-disk",
      reducePrompt: "Synthesize the research areas into one executive recommendation.",
      outDir: tmpDir,
    });
    assert.equal(dry.conclusion.synthesis?.mode, "offline-dry-run");
    assert.equal(dry.conclusion.synthesis?.verdict, "needs_review");
    assert.equal(dry.atif.steps[dry.atif.steps.length - 1].extra.stage, "synthesize");
    assert.deepEqual(validateMapReduceConclusion(dry.conclusion), []);

    const mockPi = path.join(tmpDir, "mock-pi.mjs");
    fs.writeFileSync(
      mockPi,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  verdict: "approve",
  score: 0.89,
  confidence: 0.9,
  summary: "Both market and technical cells converge on proceeding.",
  findings: [{ severity: "info", message: "Strong consensus across market and tech cells." }],
}));
`,
      { mode: 0o755 },
    );

    const live = await reduceMapReduce({
      items: ["market", "tech"],
      useCase: "deep-research",
      target: "RQ-0001",
      runId: "r99",
      transport: "shared-disk",
      reducePrompt: "Synthesize the research areas into one executive recommendation.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: mockPi,
      outDir: tmpDir,
    });
    assert.equal(live.conclusion.synthesis?.mode, "live-pi");
    assert.equal(live.conclusion.synthesis?.verdict, "approve");
    assert.match(live.conclusion.synthesis?.summary || "", /converge on proceeding/);
    assert.equal(live.atif.steps[live.atif.steps.length - 1].extra.stage, "synthesize");
    assert.deepEqual(validateMapReduceConclusion(live.conclusion), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reduceMapReduce enforces synthesis veto downgrades (reject/needs_review/error/malformed), complete=false on synthesis error, and preserves cell reject veto", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-reduce-veto-"));
  try {
    const runId = "r-veto";
    const cellsDir = path.join(tmpDir, runId, "cells");
    fs.mkdirSync(cellsDir, { recursive: true });
    // Seed two live approving cells so aggregate stats start at `approve`.
    fs.writeFileSync(
      path.join(cellsDir, "cell-alpha.atif.json"),
      JSON.stringify(makeCellAtif({ runId, cell: "alpha", verdict: "approve", score: 0.92, live: true })),
    );
    fs.writeFileSync(
      path.join(cellsDir, "cell-beta.atif.json"),
      JSON.stringify(makeCellAtif({ runId, cell: "beta", verdict: "approve", score: 0.88, live: true })),
    );

    const makeMockPi = (name, payload) => {
      const p = path.join(tmpDir, `${name}.mjs`);
      fs.writeFileSync(p, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(payload))});\n`, {
        mode: 0o755,
      });
      return p;
    };

    // 1. Schema-valid synthesis verdict = reject MUST downgrade aggregate approve -> reject.
    const rejectPi = makeMockPi("mock-reject", {
      verdict: "reject",
      score: 0.2,
      confidence: 0.95,
      summary: "Synthesis found a cross-cell security blocker.",
      findings: [{ severity: "error", message: "Cross-cell credential escalation vector." }],
    });
    const rejRes = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      reducePrompt: "Check for cross-cell blockers.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: rejectPi,
      outDir: tmpDir,
    });
    assert.equal(rejRes.verdict, "reject");
    assert.equal(rejRes.complete, true);
    assert.equal(rejRes.atif.final_metrics.extra.verdict, "reject");
    assert.deepEqual(validateMapReduceConclusion(rejRes.conclusion), []);

    // 2. Schema-valid synthesis verdict = needs_review MUST downgrade aggregate approve -> needs_review.
    const reviewPi = makeMockPi("mock-review", {
      verdict: "needs_review",
      score: 0.55,
      confidence: 0.7,
      summary: "Ambiguity remains between cells; human sign-off required.",
      findings: [{ severity: "warning", message: "Need manual confirmation on quota cap." }],
    });
    const revRes = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      reducePrompt: "Check for ambiguity.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: reviewPi,
      outDir: tmpDir,
    });
    assert.equal(revRes.verdict, "needs_review");
    assert.equal(revRes.complete, true);
    assert.deepEqual(validateMapReduceConclusion(revRes.conclusion), []);

    // 3. Schema-valid synthesis verdict = error MUST downgrade aggregate approve -> error AND set complete=false.
    const errorPi = makeMockPi("mock-error", {
      verdict: "error",
      score: 0.0,
      confidence: 1.0,
      summary: "Synthesis pass failed to verify required evidence.",
      findings: [{ severity: "error", message: "Missing mandatory verification ledger." }],
    });
    const errRes = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      reducePrompt: "Synthesize evidence.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: errorPi,
      outDir: tmpDir,
    });
    assert.equal(errRes.verdict, "error");
    assert.equal(errRes.complete, false);
    assert.equal(errRes.atif.final_metrics.extra.verdict, "error");
    assert.deepEqual(validateMapReduceConclusion(errRes.conclusion), []);

    // 4. Malformed synthesis payload (bare {"verdict":"approve"}) MUST downgrade approve -> needs_review AND complete=false.
    const malformedPi = makeMockPi("mock-malformed", { verdict: "approve" });
    const malRes = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      reducePrompt: "Synthesize evidence.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: malformedPi,
      outDir: tmpDir,
    });
    assert.equal(malRes.verdict, "needs_review");
    assert.equal(malRes.complete, false);
    assert.equal(malRes.conclusion.synthesis?.schema_valid, false);
    assert.deepEqual(validateMapReduceConclusion(malRes.conclusion), []);

    // 5. Synthesis approve MUST NEVER override an explicit cell-level reject veto.
    fs.writeFileSync(
      path.join(cellsDir, "cell-beta.atif.json"),
      JSON.stringify(makeCellAtif({ runId, cell: "beta", verdict: "reject", score: 0.72, live: true })),
    );
    const approvePi = makeMockPi("mock-approve", {
      verdict: "approve",
      score: 0.95,
      confidence: 0.95,
      summary: "Synthesis attempts to approve despite cell veto.",
      findings: [],
    });
    const cellVetoRes = await reduceMapReduce({
      items: ["alpha", "beta"],
      useCase: "security-review",
      runId,
      transport: "shared-disk",
      reducePrompt: "Synthesize evidence.",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: approvePi,
      outDir: tmpDir,
    });
    assert.equal(cellVetoRes.verdict, "reject");
    assert.equal(cellVetoRes.complete, true);
    assert.deepEqual(validateMapReduceConclusion(cellVetoRes.conclusion), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
