import assert from "node:assert/strict";
import http from "node:http";
import { Writable } from "node:stream";
import test from "node:test";
import { emitMask, getRawArtifact, presignS3Url, putRawArtifact, validateScopedKey } from "./index.mjs";

test("validateScopedKey blocks pages/, traversal, and prefix escapes", () => {
  assert.equal(validateScopedKey("runs/org/repo/42/cells/a.json", "runs/org/repo/42/"), "runs/org/repo/42/cells/a.json");
  assert.equal(validateScopedKey("runs/org/repo/42/cells/a.json", "runs/org/repo/42/cells/a.json"), "runs/org/repo/42/cells/a.json");
  assert.throws(() => validateScopedKey("pages/public/index.html"), /pages\//);
  assert.throws(() => validateScopedKey("runs/org/../pages/evil.html", "runs/org/"), /traversal/);
  assert.throws(() => validateScopedKey("runs/other-repo/1/a.json", "runs/org/repo/42/"), /escapes/);
});

test("emitMask writes ::add-mask:: to stdout (not stderr)", () => {
  let captured = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      captured += chunk.toString();
      cb();
    },
  });
  emitMask("https://s3.example.test/foundry/a?X-Amz-Signature=secret", stream);
  assert.equal(captured, "::add-mask::https://s3.example.test/foundry/a?X-Amz-Signature=secret\n");
});

test("presignS3Url mints deterministic SigV4 URL with default 3600s TTL", () => {
  const url = presignS3Url({
    endpoint: "http://127.0.0.1:9000",
    accessKey: "foundry",
    secretKey: "foundry-dev-secret",
    bucket: "foundry",
    key: "runs/example/10/cells/mcp.json",
    allowedPrefix: "runs/example/10/",
    method: "PUT",
    now: new Date("2026-12-24T00:00:00Z"),
  });
  assert.match(url, /X-Amz-Expires=3600/);
  assert.match(url, /X-Amz-Signature=[0-9a-f]{64}$/);
});

test("putRawArtifact retries 503 and fails closed on 403", async () => {
  let putCalls = 0;
  /** @type {Buffer} */
  let stored = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    if (req.url === "/forbidden") {
      res.writeHead(403);
      res.end("AccessDenied");
      return;
    }
    if (req.method === "PUT") {
      putCalls++;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (putCalls === 1) {
          res.writeHead(503);
          res.end("SlowDown");
          return;
        }
        stored = Buffer.concat(chunks);
        res.writeHead(200);
        res.end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(stored);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const putRes = await putRawArtifact({
      url: `${base}/artifact.json`,
      body: '{"ok":true}',
      contentType: "application/json",
      baseDelayMs: 1,
      sleep: async () => {},
    });
    assert.equal(putRes.status, 200);
    assert.equal(putCalls, 2);

    const getRes = await getRawArtifact({ url: `${base}/artifact.json`, baseDelayMs: 1 });
    assert.equal(getRes.body.toString("utf-8"), '{"ok":true}');
    assert.equal(getRes.sha256, putRes.sha256);

    await assert.rejects(
      () => putRawArtifact({ url: `${base}/forbidden`, body: "x", baseDelayMs: 1 }),
      /HTTP 403/,
    );
  } finally {
    server.close();
  }
});
