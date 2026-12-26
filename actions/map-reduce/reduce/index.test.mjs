import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateMapReduceConclusion } from "../../../scripts/validate-agent-schemas.mjs";
import { runAgentCell } from "../../agent-cell/index.mjs";
import { aggregateJudgeScores, reduceMapReduce, validateCellAtif } from "./index.mjs";

/** @param {{ runId: string, cell: string, verdict: string, score?: number, live?: boolean, schemaValid?: boolean, searchEnabled?: boolean, observedUrls?: string[], citations?: string[] }} opts */
function makeCellAtif(opts) {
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
          mode: opts.live === false ? "offline-dry-run" : "live-pi",
          status: "ok",
          verdict: opts.verdict,
          ...(opts.live !== undefined ? { live: opts.live } : {}),
          schema_valid: opts.schemaValid ?? true,
          score: opts.score ?? 0.85,
          confidence: 0.9,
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

  const legacyDry = validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "DRY_RUN", live: undefined }), "r1", "a");
  assert.equal(legacyDry.verdict, "needs_review");
  assert.equal(legacyDry.live, false);

  assert.throws(() => validateCellAtif({ ...valid, schema_version: "bad" }, "r1", "a"), /ATIF-v1\.8/);
  assert.throws(() => validateCellAtif(makeCellAtif({ runId: "other", cell: "a", verdict: "approve" }), "r1", "a"), /run_id mismatch/);
  assert.throws(() => validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve" }), "r1", "a"), /identity mismatch/);
});

test("aggregateJudgeScores returns canonical lowercase verdicts and escalates disagreement, schema-invalid cells, and ungrounded URLs to needs_review", () => {
  const highAgreement = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.85 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "approve", score: 0.78 }), "r1", "b"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "c", verdict: "reject", score: 0.65 }), "r1", "c"),
  ];
  const agg = aggregateJudgeScores(highAgreement);
  assert.equal(agg.verdict, "approve");
  assert.equal(agg.spread, 0.2);

  const highDisagreement = [
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "a", verdict: "approve", score: 0.95 }), "r1", "a"),
    validateCellAtif(makeCellAtif({ runId: "r1", cell: "b", verdict: "reject", score: 0.2 }), "r1", "b"),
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
