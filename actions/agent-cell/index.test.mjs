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
