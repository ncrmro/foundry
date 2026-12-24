import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { callGatewayWithRetry, runAgentCell } from "./index.mjs";

test("callGatewayWithRetry retries 429 + X-Keystone-Preempted and succeeds", async () => {
  let calls = 0;
  let seenPriority = "";
  const server = http.createServer((req, res) => {
    calls++;
    seenPriority = String(req.headers["x-keystone-priority"] ?? "");
    req.resume();
    req.on("end", () => {
      if (calls === 1) {
        res.writeHead(429, { "retry-after": "0.01", "x-keystone-preempted": "true" });
        res.end("preempted");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "APPROVE: looks clean" } }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  try {
    const res = await callGatewayWithRetry({
      gatewayUrl: `http://127.0.0.1:${addr.port}`,
      model: "model-a",
      prompt: "review",
      priorityClass: "evals-low",
      baseDelayMs: 5,
      sleep: async () => {},
    });
    assert.equal(res.attempts, 2);
    assert.equal(res.retries, 1);
    assert.equal(res.preempted, true);
    assert.equal(seenPriority, "evals-low");
    assert.match(res.content, /APPROVE/);
  } finally {
    server.close();
  }
});

test("callGatewayWithRetry does NOT retry timed-out POSTs and rejects malformed JSON", async () => {
  let timeoutCalls = 0;
  await assert.rejects(
    () =>
      callGatewayWithRetry({
        gatewayUrl: "http://127.0.0.1:1",
        model: "model-a",
        prompt: "p",
        fetchImpl: async () => {
          timeoutCalls++;
          const err = new Error("The operation was aborted due to timeout");
          err.name = "TimeoutError";
          throw err;
        },
      }),
    /timeout/,
  );
  assert.equal(timeoutCalls, 1);

  await assert.rejects(
    () =>
      callGatewayWithRetry({
        gatewayUrl: "http://127.0.0.1:1",
        model: "model-a",
        prompt: "p",
        fetchImpl: async () => new Response("not-json", { status: 200 }),
      }),
    /invalid JSON/,
  );
});

test("runAgentCell writes explicit offline-dry-run receipt and fails closed on upload error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-agent-cell-"));
  try {
    const { receipt, receiptPath } = await runAgentCell({
      cell: "skeptical-buyer",
      useCase: "persona-review",
      target: "wiki/preview/index.html",
      runId: "run-99",
      outDir: tmpDir,
    });
    assert.equal(receipt.mode, "offline-dry-run");
    assert.equal(receipt.verdict, "DRY_RUN");
    assert.equal(fs.existsSync(receiptPath), true);

    await assert.rejects(
      () =>
        runAgentCell({
          cell: "skeptical-buyer",
          useCase: "persona-review",
          runId: "run-99",
          outDir: tmpDir,
          putUrl: "http://127.0.0.1:1/forbidden",
          fetchImpl: async () => new Response("Forbidden", { status: 403 }),
          sleep: async () => {},
        }),
      /HTTP 403/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("callGatewayWithRetry refreshes Forgejo OIDC JWT per attempt when no static OPENAI_API_KEY is set", async () => {
  const prevUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const prevTok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://git.example.com/oidc?run=1";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "req-tok";
  let mints = 0;
  /** @type {string[]} */
  const seenAuth = [];
  try {
    const res = await callGatewayWithRetry({
      gatewayUrl: "https://ai-gateway.example.com/v1",
      model: "model-a",
      prompt: "hi",
      baseDelayMs: 1,
      sleep: async () => {},
      fetchImpl: async (url, init) => {
        if (String(url).includes("/oidc")) {
          mints++;
          return new Response(JSON.stringify({ value: `jwt-attempt-${mints}` }), { status: 200 });
        }
        seenAuth.push(String(/** @type {Record<string, string>} */ (init?.headers)?.authorization));
        if (seenAuth.length === 1) {
          return new Response("busy", { status: 429, headers: { "x-keystone-preempted": "true" } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "APPROVE" } }] }), { status: 200 });
      },
    });
    assert.equal(res.attempts, 2);
    assert.equal(mints, 2);
    assert.deepEqual(seenAuth, ["Bearer jwt-attempt-1", "Bearer jwt-attempt-2"]);
  } finally {
    if (prevUrl === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = prevUrl;
    if (prevTok === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = prevTok;
  }
});
