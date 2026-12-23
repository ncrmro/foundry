import http from "node:http";
import { buildValidatedAtif, callGatewayModel } from "../src/eval-models.js";
import { expect, test } from "../src/fixtures.js";

test.describe("B1: Harness Backoff Contract (503 + Retry-After)", () => {
  test("pauses on 503 Retry-After and recovers cleanly with Client-Name: evals", async ({
    evalModel,
  }, testInfo) => {
    test.skip(evalModel.kind === "nop", "Backoff contract is verified once under oracle/gateway");

    let attempts = 0;
    let observedClientName = "";

    const server = http.createServer((req, res) => {
      attempts += 1;
      observedClientName = String(req.headers["client-name"] ?? "");
      if (attempts === 1) {
        res.writeHead(503, {
          "Content-Type": "application/json",
          "Retry-After": "1",
        });
        res.end(
          JSON.stringify({
            error: { message: "Interactive human session active; retry later.", type: "overloaded_error" },
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "OK after backoff" } }],
          usage: { prompt_tokens: 18, completion_tokens: 4 },
        })
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock gateway");
    const mockUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const result = await callGatewayModel({
        model: {
          id: evalModel.id,
          slug: evalModel.slug,
          kind: "gateway",
          protocol: "openai-completions",
        },
        prompt: "Reply OK after preemption backoff.",
        gatewayUrl: mockUrl,
        gatewayToken: "eval-smoke-token",
      });

      expect(attempts).toBe(2);
      expect(observedClientName).toBe("evals");
      expect(result.httpStatus).toBe(200);
      expect(result.backoffCount).toBe(1);
      expect(result.backoffMs).toBeGreaterThanOrEqual(900);
      expect(result.text).toContain("OK");

      const atif = buildValidatedAtif({
        sessionId: `eval-b1-${evalModel.slug}-${Date.now()}`,
        benchmark: "B1-harness-backoff",
        model: evalModel,
        prompt: "Verify 503 + Retry-After backoff recovery",
        result,
        passed: true,
        oracleNotes: `Recovered after ${result.backoffCount} backoff (${result.backoffMs}ms) with Client-Name=${observedClientName}`,
      });

      await testInfo.attach("atif-v1.8.json", {
        body: JSON.stringify(atif, null, 2),
        contentType: "application/json",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
