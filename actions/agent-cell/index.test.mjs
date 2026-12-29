import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateAgentCellOutput } from "../../scripts/validate-agent-schemas.mjs";
import { buildPiArgs, buildPiEnv, normalizeDataBoundary, parseCellJudgment, runAgentCell, runPiCell, searchDuckDuckGo } from "./index.mjs";

test("runAgentCell writes schema-valid offline-dry-run receipt (live=false, verdict=needs_review) and fails closed on upload error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-agent-cell-"));
  try {
    const { cellOutput, receipt, receiptPath, outputPath } = await runAgentCell({
      cell: "skeptical-buyer",
      useCase: "persona-review",
      target: "wiki/preview/index.html",
      dataBoundary: "internal",
      runId: "run-99",
      outDir: tmpDir,
    });
    assert.equal(receipt.mode, "offline-dry-run");
    assert.equal(receipt.verdict, "needs_review");
    assert.equal(receipt.live, false);
    assert.equal(receipt.complete, true);
    assert.equal(receipt.data_boundary, "internal");
    assert.equal(fs.existsSync(receiptPath), true);
    assert.equal(fs.existsSync(outputPath), true);
    assert.deepEqual(validateAgentCellOutput(cellOutput), []);
    assert.deepEqual(validateAgentCellOutput(JSON.parse(fs.readFileSync(outputPath, "utf8"))), []);

    assert.throws(() => normalizeDataBoundary("secret-tier"), /Invalid data_boundary/);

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

test("runPiCell mints Forgejo OIDC JWT, omits dead x-keystone-priority header, and strips OIDC env from pi", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pi-oidc-"));
  const mockPi = path.join(tmpDir, "mock-pi.mjs");
  const probeOut = path.join(tmpDir, "probe.json");
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const agentDir = process.env.PI_CODING_AGENT_DIR;
const models = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"));
const token = fs.readFileSync(path.join(agentDir, "ai-gateway-token"), "utf8").trim();
fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
  token,
  apiKey: models.providers["ai-gateway"].apiKey,
  headers: models.providers["ai-gateway"].headers,
  hasOidcUrl: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL),
  hasOidcTok: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
}));
process.stdout.write(JSON.stringify({ verdict: "approve", summary: "oidc staged cleanly", findings: [] }));
`,
    { mode: 0o755 },
  );
  const prevUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const prevTok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://git.example.com/oidc?run=1";
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "req-tok";
  let mints = 0;
  try {
    const res = await runPiCell({
      gatewayUrl: "https://ai-gateway.example.com/v1",
      model: "model-a",
      prompt: "hi",
      clientName: "evals",
      piBin: mockPi,
      fetchImpl: async (url) => {
        if (String(url).includes("/oidc")) {
          mints++;
          return new Response(JSON.stringify({ value: "jwt-oidc-pi" }), { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    });
    assert.equal(mints, 1);
    assert.match(res.content, /approve/);
    const probe = JSON.parse(fs.readFileSync(probeOut, "utf8"));
    assert.equal(probe.token, "jwt-oidc-pi");
    assert.match(probe.apiKey, /^!cat /);
    assert.equal(probe.headers["x-ai-eg-model"], "model-a");
    assert.equal(probe.headers["Client-Name"], "evals");
    assert.equal("x-keystone-priority" in probe.headers, false, "dead x-keystone-priority header must never be sent");
    assert.equal(probe.hasOidcUrl, false);
    assert.equal(probe.hasOidcTok, false);
  } finally {
    if (prevUrl === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = prevUrl;
    if (prevTok === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = prevTok;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseCellJudgment parses strict JSON verdicts and fails safe to needs_review on unstructured prose", async () => {
  const j = parseCellJudgment(
    '```json\n{"score":0.91,"confidence":0.95,"verdict":"APPROVE","summary":"Solid","findings":[{"severity":"info","message":"Verified","source_url":"https://example.com/a"}]}\n```',
  );
  assert.equal(j.score, 0.91);
  assert.equal(j.verdict, "approve");
  assert.equal(j.schemaValid, true);
  assert.deepEqual(j.citations, ["https://example.com/a"]);
  assert.equal(j.findings.length, 1);

  // Unstructured prose without the word REJECT must NEVER auto-approve!
  const prose = parseCellJudgment("Looks great to me, ship it whenever you are ready.");
  assert.equal(prose.verdict, "needs_review");
  assert.equal(prose.schemaValid, false);
  assert.equal(prose.confidence, 0);
  assert.equal(prose.findings[0].severity, "warning");

  // JSON missing an explicit valid verdict must also fail safe to needs_review.
  const noVerdict = parseCellJudgment(JSON.stringify({ score: 0.99, confidence: 0.9, summary: "High score without verdict" }));
  assert.equal(noVerdict.verdict, "needs_review");
  assert.equal(noVerdict.schemaValid, false);

  // Bare {"verdict":"approve"} or any JSON missing required score/confidence/summary MUST NOT fail open!
  const malformedPayloads = [
    JSON.stringify({ verdict: "approve" }),
    JSON.stringify({ verdict: "approve", summary: "Missing score and confidence" }),
    JSON.stringify({ verdict: "approve", score: 0.9, summary: "Missing confidence" }),
    JSON.stringify({ verdict: "approve", confidence: 0.9, summary: "Missing score" }),
    JSON.stringify({ verdict: "approve", score: 0.9, confidence: 0.9, summary: "   " }),
    JSON.stringify({ verdict: "approve", score: 1.5, confidence: 0.9, summary: "Out-of-range score" }),
    JSON.stringify({ verdict: "approve", score: -0.1, confidence: 0.9, summary: "Negative score" }),
    JSON.stringify({ verdict: "approve", score: "0.9", confidence: 0.9, summary: "String score" }),
    JSON.stringify({ verdict: "approve", score: 0.9, confidence: 1.2, summary: "Out-of-range confidence" }),
    JSON.stringify({ verdict: "approve", score: 0.9, confidence: null, summary: "Null confidence" }),
    JSON.stringify({ verdict: "ship_it", score: 0.9, confidence: 0.9, summary: "Invalid verdict enum" }),
  ];
  for (const payload of malformedPayloads) {
    const parsed = parseCellJudgment(payload);
    assert.equal(parsed.verdict, "needs_review", `Expected needs_review for ${payload}`);
    assert.equal(parsed.schemaValid, false, `Expected schemaValid=false for ${payload}`);
    assert.equal(parsed.confidence, 0, `Expected confidence=0 for ${payload}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-ddg-cell-"));
  try {
    const { atif, receiptPath } = await runAgentCell({
      cell: "ai-watch",
      useCase: "weekly-research",
      runId: "r7",
      outDir: tmpDir,
      enableSearch: true,
      searchQuery: "local vllm release",
      ddgMcpUrl: "https://ddg-mcp.example.com/mcp",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: JSON.stringify([{ title: "vLLM Release", url: "https://example.com/vllm", snippet: "new" }]) }],
            },
          }),
          { status: 200 },
        ),
    });
    assert.equal(atif.schema_version, "ATIF-v1.8");
    assert.equal(atif.steps.length, 3);
    assert.equal(atif.steps[1].tool_calls[0].function_name, "duckduckgo_search");
    assert.deepEqual(atif.steps[1].extra.observed_urls, ["https://example.com/vllm"]);
    assert.match(receiptPath, /cell-ai-watch\.atif\.json$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DDGS search_text accepts structured results and individual MCP content blocks", async () => {
  const rows = ["a", "b"].map((id) => ({ title: id, href: "https://example.com/" + id, body: id }));
  for (const result of [
    { structuredContent: { result: rows } },
    { content: rows.map((row) => ({ type: "text", text: JSON.stringify(row) })) },
  ]) {
    const hits = await searchDuckDuckGo({
      query: "term", mcpUrl: "https://example.com/mcp",
      fetchImpl: async (_, init) => {
        assert.equal(init.headers.accept, "application/json, text/event-stream");
        assert.deepEqual(JSON.parse(init.body).params, {
          name: "search_text", arguments: { query: "term", max_results: 5, backend: "auto" },
        });
        return Response.json({ result });
      },
    });
    assert.deepEqual(hits, rows.map(({ title, href, body }) => ({ title, url: href, snippet: body })));
  }
});

test("requested grounding fails closed on missing configuration, MCP errors or empty results", async () => {
  await assert.rejects(searchDuckDuckGo({ query: "term" }), /ddg_mcp_url/);
  for (const body of [{ error: {} }, { result: { isError: true } }, { result: { content: [] } }, {}]) {
    await assert.rejects(searchDuckDuckGo({
      query: "term", mcpUrl: "https://example.com/mcp", fetchImpl: async () => Response.json(body),
    }), /MCP/);
  }
});

test("DDGS retries relative redirects without inventing a citation host", async () => {
  const backends = [];
  const hits = await searchDuckDuckGo({
    query: "term", mcpUrl: "https://example.com/mcp",
    fetchImpl: async (_, init) => {
      const { backend } = JSON.parse(init.body).params.arguments;
      backends.push(backend);
      const href = backend === "auto" ? "/go/v1/opaque" : "https://example.org/source";
      return Response.json({ result: { structuredContent: { result: [{ href }] } } });
    },
  });
  assert.deepEqual(backends, ["auto", "bing"]);
  assert.deepEqual(hits.map(hit => hit.url), ["https://example.org/source"]);
});

test("DDGS retries MCP-wrapped 429 rate-limit errors and falls back to alternate backend with telemetry", async () => {
  const calls = [];
  const sleeps = [];
  /** @type {any} */
  let telemetry = null;
  const hits = await searchDuckDuckGo({
    query: "houston yoga",
    mcpUrl: "https://example.com/mcp",
    maxToolRetries: 1,
    toolRetryDelayMs: 50,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    onTelemetry: (t) => {
      telemetry = t;
    },
    fetchImpl: async (_, init) => {
      const { backend } = JSON.parse(init.body).params.arguments;
      calls.push(backend);
      if (backend === "auto") {
        return Response.json({
          result: { isError: true, content: [{ type: "text", text: "RatelimitException: HTTP 429 from brave" }] },
        });
      }
      return Response.json({
        result: { structuredContent: { result: [{ title: "Studio", href: "https://example.org/yoga", body: "ok" }] } },
      });
    },
  });
  assert.deepEqual(calls, ["auto", "auto", "bing"]);
  assert.deepEqual(sleeps, [50]);
  assert.equal(hits[0].url, "https://example.org/yoga");
  assert.ok(telemetry);
  assert.equal(telemetry.rateLimited, true);
  assert.equal(telemetry.backendUsed, "bing");
  assert.equal(telemetry.attempts, 3);
  assert.equal(telemetry.retries, 2);
});

test("DDGS instruments HTTP 429 retries inside fetchWithRetry in search telemetry", async () => {
  const sleeps = [];
  let httpCalls = 0;
  /** @type {any} */
  let telemetry = null;
  const hits = await searchDuckDuckGo({
    query: "houston yoga",
    mcpUrl: "https://example.com/mcp",
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    onTelemetry: (t) => {
      telemetry = t;
    },
    fetchImpl: async () => {
      httpCalls++;
      if (httpCalls === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return Response.json({
        result: { structuredContent: { result: [{ title: "Studio", href: "https://example.org/yoga", body: "ok" }] } },
      });
    },
  });
  assert.equal(httpCalls, 2);
  assert.equal(sleeps.length, 1);
  assert.equal(hits[0].url, "https://example.org/yoga");
  assert.ok(telemetry);
  assert.equal(telemetry.attempts, 2);
  assert.equal(telemetry.retries, 1);
  assert.equal(telemetry.rateLimited, true);
  assert.equal(telemetry.backendUsed, "auto");
});

test("DDGS fails closed after exhausting transient MCP errors across all backends without leaking upstream details", async () => {
  const calls = [];
  await assert.rejects(
    searchDuckDuckGo({
      query: "california",
      mcpUrl: "https://example.com/mcp",
      backends: ["auto", "bing"],
      maxToolRetries: 1,
      toolRetryDelayMs: 0,
      fetchImpl: async (_, init) => {
        calls.push(JSON.parse(init.body).params.arguments.backend);
        return Response.json({
          result: {
            isError: true,
            content: [{ type: "text", text: "DDGSException: No results found for https://internal.secret.local/?token=xyz123" }],
          },
        });
      },
    }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Search MCP tool failed after retries across backends \(no_results\)\./);
      assert.doesNotMatch(err.message, /internal\.secret\.local|xyz123/);
      return true;
    },
  );
  assert.deepEqual(calls, ["auto", "auto", "bing", "bing"]);
});

test("DDGS fails closed immediately on permanent MCP errors even when URLs or queries contain transient-looking tokens", async () => {
  const calls = [];
  /** @type {any} */
  let telemetry = null;
  await assert.rejects(
    searchDuckDuckGo({
      query: "status 429 timeout",
      mcpUrl: "https://example.com/mcp",
      backends: ["auto", "bing"],
      maxToolRetries: 2,
      toolRetryDelayMs: 0,
      onTelemetry: (t) => {
        telemetry = t;
      },
      fetchImpl: async (_, init) => {
        calls.push(JSON.parse(init.body).params.arguments.backend);
        return Response.json({
          result: {
            isError: true,
            content: [{ type: "text", text: "Invalid API key for https://example.com/?id=429&q=timeout" }],
          },
        });
      },
    }),
    /^Error: Search MCP tool failed\.$/m,
  );
  assert.deepEqual(calls, ["auto"]);
  assert.ok(telemetry);
  assert.equal(telemetry.attempts, 1);
  assert.equal(telemetry.retries, 0);
  assert.equal(telemetry.rateLimited, false);
  assert.equal(telemetry.backendUsed, null);
});

test("DDGS retries JSON-RPC error with code and exact No results found message and falls back", async () => {
  const calls = [];
  const hits = await searchDuckDuckGo({
    query: "houston yoga",
    mcpUrl: "https://example.com/mcp",
    backends: ["auto", "bing"],
    maxToolRetries: 1,
    toolRetryDelayMs: 0,
    fetchImpl: async (_, init) => {
      const { backend } = JSON.parse(init.body).params.arguments;
      calls.push(backend);
      if (backend === "auto") {
        return Response.json({ error: { code: -32603, message: "No results found" } });
      }
      return Response.json({
        result: { structuredContent: { result: [{ title: "Studio", href: "https://example.org/yoga", body: "ok" }] } },
      });
    },
  });
  assert.deepEqual(calls, ["auto", "auto", "bing"]);
  assert.equal(hits[0].url, "https://example.org/yoga");
});

test("DDGS retries MCP wrapped tool error for No results found and falls back", async () => {
  const calls = [];
  const hits = await searchDuckDuckGo({
    query: "houston yoga",
    mcpUrl: "https://example.com/mcp",
    backends: ["auto", "bing"],
    maxToolRetries: 1,
    toolRetryDelayMs: 0,
    fetchImpl: async (_, init) => {
      const { backend } = JSON.parse(init.body).params.arguments;
      calls.push(backend);
      if (backend === "auto") {
        return Response.json({
          result: { isError: true, content: [{ type: "text", text: "Error executing tool search_text: No results found" }] },
        });
      }
      return Response.json({
        result: { structuredContent: { result: [{ title: "Studio", href: "https://example.org/yoga", body: "ok" }] } },
      });
    },
  });
  assert.deepEqual(calls, ["auto", "auto", "bing"]);
  assert.equal(hits[0].url, "https://example.org/yoga");
});

test("runAgentCell persists failure ATIF receipt with search_telemetry and stays fail-closed on exhausted 429s", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-ddg-fail-"));
  try {
    await assert.rejects(
      runAgentCell({
        cell: "ai-watch",
        useCase: "weekly-research",
        runId: "r-fail-429",
        outDir: tmpDir,
        enableSearch: true,
        searchQuery: "local vllm release",
        ddgMcpUrl: "https://ddg-mcp.example.com/mcp",
        gatewayUrl: "https://ai-gateway.example.com/v1",
        sleep: async () => {},
        fetchImpl: async () =>
          Response.json({
            result: { isError: true, content: [{ type: "text", text: "RatelimitException: HTTP 429 from brave" }] },
          }),
      }),
      /Search failed before model execution \(search_rate_limited\)\./,
    );
    const receiptPath = path.join(tmpDir, "r-fail-429", "cells", "cell-ai-watch.atif.json");
    const outputPath = path.join(tmpDir, "r-fail-429", "cells", "cell-ai-watch.output.json");
    assert.equal(fs.existsSync(receiptPath), true);
    assert.equal(fs.existsSync(outputPath), true);
    const atif = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    const cellOutput = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    assert.deepEqual(validateAgentCellOutput(cellOutput), []);
    assert.equal(cellOutput.verdict, "error");
    assert.equal(cellOutput.complete, false);
    assert.equal(cellOutput.live, false);
    assert.equal(atif.final_metrics.extra.status, "error");
    assert.equal(atif.final_metrics.extra.live, false);
    assert.equal(atif.steps[1].extra.status, "error");
    assert.equal(atif.steps[1].extra.search_telemetry.rateLimited, true);
    assert.equal(atif.steps[1].extra.search_telemetry.backendUsed, null);
    assert.equal(atif.steps[1].extra.search_telemetry.attempts, 9);
    assert.equal(atif.steps[1].extra.search_telemetry.retries, 8);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAgentCell records telemetry and strips raw secrets from thrown error and receipts on transport and malformed JSON failures", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-ddg-transport-fail-"));
  try {
    let calls = 0;
    await assert.rejects(
      runAgentCell({
        cell: "transport-watch",
        useCase: "weekly-research",
        runId: "r-transport",
        outDir: tmpDir,
        enableSearch: true,
        searchQuery: "test",
        ddgMcpUrl: "https://ddg-mcp.example.com/mcp",
        sleep: async () => {},
        fetchImpl: async () => {
          calls++;
          if (calls === 1) return new Response("Too Many Requests", { status: 429 });
          throw new Error("ECONNRESET https://internal.example.local/?secret=sentinel-transport-secret-999");
        },
      }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Search failed before model execution \(search_transport_or_parse_error\)\./);
        assert.doesNotMatch(err.message, /sentinel-transport-secret-999|internal\.example\.local/);
        assert.equal(err.cause, undefined);
        return true;
      },
    );
    const tReceiptRaw = fs.readFileSync(path.join(tmpDir, "r-transport", "cells", "cell-transport-watch.atif.json"), "utf8");
    const tOutputRaw = fs.readFileSync(path.join(tmpDir, "r-transport", "cells", "cell-transport-watch.output.json"), "utf8");
    assert.doesNotMatch(tReceiptRaw, /sentinel-transport-secret-999|internal\.example\.local/);
    assert.doesNotMatch(tOutputRaw, /sentinel-transport-secret-999|internal\.example\.local/);
    const tAtif = JSON.parse(tReceiptRaw);
    assert.deepEqual(validateAgentCellOutput(JSON.parse(tOutputRaw)), []);
    assert.equal(tAtif.steps[1].extra.search_telemetry.attempts, 2);
    assert.equal(tAtif.steps[1].extra.search_telemetry.retries, 1);
    assert.equal(tAtif.steps[1].extra.search_telemetry.rateLimited, true);
    assert.equal(tAtif.steps[1].extra.search_telemetry.backendUsed, null);
    assert.match(tAtif.steps[1].message, /search_transport_or_parse_error/);

    await assert.rejects(
      runAgentCell({
        cell: "parse-watch",
        useCase: "weekly-research",
        runId: "r-parse",
        outDir: tmpDir,
        enableSearch: true,
        searchQuery: "test",
        ddgMcpUrl: "https://ddg-mcp.example.com/mcp",
        sleep: async () => {},
        fetchImpl: async () => new Response("<html>sentinel-json-secret-888</html>", { status: 200 }),
      }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Search failed before model execution \(search_transport_or_parse_error\)\./);
        assert.doesNotMatch(err.message, /sentinel-json-secret-888/);
        assert.equal(err.cause, undefined);
        return true;
      },
    );
    const pReceiptRaw = fs.readFileSync(path.join(tmpDir, "r-parse", "cells", "cell-parse-watch.atif.json"), "utf8");
    const pOutputRaw = fs.readFileSync(path.join(tmpDir, "r-parse", "cells", "cell-parse-watch.output.json"), "utf8");
    assert.doesNotMatch(pReceiptRaw, /sentinel-json-secret-888/);
    assert.doesNotMatch(pOutputRaw, /sentinel-json-secret-888/);
    const pAtif = JSON.parse(pReceiptRaw);
    assert.deepEqual(validateAgentCellOutput(JSON.parse(pOutputRaw)), []);
    assert.equal(pAtif.steps[1].extra.search_telemetry.attempts, 1);
    assert.equal(pAtif.steps[1].extra.search_telemetry.retries, 0);
    assert.equal(pAtif.steps[1].extra.search_telemetry.rateLimited, false);
    assert.equal(pAtif.steps[1].extra.search_telemetry.backendUsed, null);
    assert.match(pAtif.steps[1].message, /search_transport_or_parse_error/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildPiEnv strips Forgejo/OIDC/S3/INPUT secrets and sets PI_CODING_AGENT_DIR", () => {
  const env = buildPiEnv({
    agentDir: "/tmp/pi-test",
    baseEnv: {
      PATH: "/usr/bin",
      FORGEJO_TOKEN: "secret-fj",
      GITHUB_TOKEN: "secret-gh",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-oidc",
      AWS_SECRET_ACCESS_KEY: "secret-aws",
      INPUT_GATEWAY_TOKEN: "secret-input",
      HOME: "/home/runner",
    },
  });
  assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/pi-test");
  assert.equal(env.PI_OFFLINE, "1");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.FORGEJO_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.INPUT_GATEWAY_TOKEN, undefined);
});

test("buildPiArgs configures offline mode, MCP toggle, and tool allowlist", () => {
  const noTools = buildPiArgs({ model: "model-a", prompt: "hello", enableMcp: false, tools: "" });
  assert.ok(noTools.includes("--offline"));
  assert.ok(noTools.includes("--no-mcp"));
  assert.ok(noTools.includes("--no-tools"));
  assert.equal(noTools[noTools.length - 1], "hello");

  const withMcp = buildPiArgs({ model: "model-a", prompt: "search", enableMcp: true, tools: "read,write" });
  assert.ok(withMcp.includes("builtin:mcp"));
  assert.ok(withMcp.includes("--tools"));
  assert.ok(withMcp.includes("read,write"));
});

test("runAgentCell runs isolated tokenless pi CLI, passes through native agent-session JSONL+HTML, and emits schema-valid output + ATIF-v1.8", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pi-cell-"));
  const mockPi = path.join(tmpDir, "mock-pi.mjs");
  const probeOut = path.join(tmpDir, "probe.json");
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const agentDir = process.env.PI_CODING_AGENT_DIR;
const models = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"));
const sessIdx = process.argv.indexOf("--session-dir");
if (sessIdx !== -1 && process.argv[sessIdx + 1]) {
  fs.writeFileSync(path.join(process.argv[sessIdx + 1], "session.jsonl"), '{"type":"session"}\\n');
  fs.writeFileSync(path.join(process.argv[sessIdx + 1], "session.html"), '<html><body>ok</body></html>\\n');
}
fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
  agentDir,
  hasForgejoToken: Boolean(process.env.FORGEJO_TOKEN),
  hasOidcToken: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
  providerBaseUrl: models.providers["ai-gateway"].baseUrl,
  headers: models.providers["ai-gateway"].headers,
  args: process.argv.slice(2),
}));
process.stdout.write(JSON.stringify({
  score: 0.91,
  confidence: 0.88,
  verdict: "approve",
  summary: "Pi cell verified cleanly.",
  findings: [{ severity: "info", message: "Visual hierarchy passes contrast and spacing checks." }],
}));
`,
    { mode: 0o755 },
  );

  const prevFj = process.env.FORGEJO_TOKEN;
  process.env.FORGEJO_TOKEN = "should-not-leak";
  try {
    const { atif, cellOutput, receipt, receiptPath, outputPath } = await runAgentCell({
      cell: "design-critic",
      useCase: "persona-review",
      target: "preview/index.html",
      prompt: "Review visual hierarchy",
      model: "model-a",
      piBin: mockPi,
      piTools: "read",
      piThinking: "medium",
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "static-test-token",
      runId: "pi-run-1",
      outDir: tmpDir,
    });
    assert.equal(receipt.mode, "live-pi");
    assert.equal(receipt.verdict, "approve");
    assert.equal(receipt.live, true);
    assert.equal(receipt.complete, true);
    assert.equal(receipt.score, 0.91);
    assert.equal(atif.schema_version, "ATIF-v1.8");
    assert.equal(fs.existsSync(receiptPath), true);
    assert.equal(fs.existsSync(outputPath), true);
    assert.match(cellOutput.agent_session?.jsonl_path || "", /session\.jsonl$/);
    assert.match(cellOutput.agent_session?.html_path || "", /session\.html$/);
    assert.deepEqual(validateAgentCellOutput(cellOutput), []);

    const probe = JSON.parse(fs.readFileSync(probeOut, "utf8"));
    assert.equal(probe.hasForgejoToken, false);
    assert.equal(probe.hasOidcToken, false);
    assert.equal("x-keystone-priority" in probe.headers, false);
    assert.equal(probe.providerBaseUrl, "https://ai-gateway.example.com/v1");
    assert.equal(fs.existsSync(probe.agentDir), false, "temporary PI_CODING_AGENT_DIR must be cleaned up");
  } finally {
    if (prevFj === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = prevFj;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAgentCell fails closed when enableSearch=true and data_boundary=restricted without calling search MCP", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-restricted-search-"));
  let fetchCalled = false;
  try {
    await assert.rejects(
      () =>
        runAgentCell({
          cell: "private-audit",
          useCase: "security-review",
          runId: "r-restricted",
          dataBoundary: "restricted",
          enableSearch: true,
          searchQuery: "internal secret codename",
          ddgMcpUrl: "https://ddg-mcp.example.com/mcp",
          outDir: tmpDir,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("should never execute", { status: 200 });
          },
        }),
      /data_boundary="restricted"/,
    );
    assert.equal(fetchCalled, false, "restricted data_boundary must block search before any outbound fetch");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
