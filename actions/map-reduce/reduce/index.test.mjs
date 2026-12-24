import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runAgentCell } from "../../agent-cell/index.mjs";
import { reduceMapReduce, validateCellReceipt } from "./index.mjs";

test("validateCellReceipt rejects mismatched run_id, cell, schema, or status", () => {
  const valid = {
    schema_version: "foundry-cell-receipt-v1",
    run_id: "r1",
    cell: "a",
    status: "ok",
    verdict: "APPROVE",
  };
  assert.equal(validateCellReceipt(valid, "r1", "a").verdict, "APPROVE");
  assert.throws(() => validateCellReceipt({ ...valid, run_id: "other" }, "r1", "a"), /run_id mismatch/);
  assert.throws(() => validateCellReceipt({ ...valid, cell: "b" }, "r1", "a"), /identity mismatch/);
  assert.throws(() => validateCellReceipt({ ...valid, schema_version: "bad" }, "r1", "a"), /schema_version/);
});

test("reduceMapReduce collects local receipts, emits ATIF-v1.8, and fails closed on upload error", async () => {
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
      outDir: tmpDir,
    });
    assert.equal(res.verdict, "DRY_RUN");
    assert.equal(res.atif.schema_version, "ATIF-v1.8");
    assert.equal(res.atif.steps.length, 4);
    assert.equal(fs.existsSync(res.conclusionPath), true);

    // Missing receipt fails closed
    await assert.rejects(
      () =>
        reduceMapReduce({
          items: ["alpha", "missing-cell"],
          useCase: "review",
          runId: "r42",
          transport: "shared-disk",
          outDir: tmpDir,
        }),
      /Missing local cell receipt/,
    );

    // Failed S3 PUT on conclusion.json fails closed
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
              return new Response(
                JSON.stringify({
                  schema_version: "foundry-cell-receipt-v1",
                  run_id: "r42",
                  cell: "alpha",
                  mode: "live-gateway",
                  status: "ok",
                  verdict: "APPROVE",
                  model: "model-a",
                  summary: "ok",
                }),
                { status: 200 },
              );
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
