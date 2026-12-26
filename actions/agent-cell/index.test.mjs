import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPiArgs, buildPiEnv, parseCellJudgment, runAgentCell, runPiCell, searchDuckDuckGo } from "./index.mjs";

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

test("runPiCell mints Forgejo OIDC JWT when no static OPENAI_API_KEY is set and strips OIDC env from pi", async () => {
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
  hasOidcUrl: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL),
  hasOidcTok: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
}));
process.stdout.write("APPROVE: oidc staged cleanly");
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
    assert.match(res.content, /APPROVE/);
    const probe = JSON.parse(fs.readFileSync(probeOut, "utf8"));
    assert.equal(probe.token, "jwt-oidc-pi");
    assert.match(probe.apiKey, /^!cat /);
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

test("parseCellJudgment extracts structured score and runAgentCell records DuckDuckGo search in ATIF-v1.8", async () => {
  const j = parseCellJudgment('```json\n{"score":0.91,"confidence":0.95,"verdict":"APPROVE","summary":"Solid","findings":[{"source_url":"https://example.com/a"}]}\n```');
  assert.equal(j.score, 0.91);
  assert.equal(j.verdict, "APPROVE");
  assert.deepEqual(j.citations, ["https://example.com/a"]);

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

test("runAgentCell runs isolated tokenless pi CLI, stages models.json, and emits ATIF-v1.8", async () => {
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
fs.writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
  agentDir,
  hasForgejoToken: Boolean(process.env.FORGEJO_TOKEN),
  hasOidcToken: Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN),
  providerBaseUrl: models.providers["ai-gateway"].baseUrl,
  args: process.argv.slice(2),
}));
process.stdout.write(JSON.stringify({ score: 0.91, confidence: 0.88, verdict: "APPROVE", summary: "Pi cell verified cleanly." }));
`,
    { mode: 0o755 },
  );

  const prevFj = process.env.FORGEJO_TOKEN;
  process.env.FORGEJO_TOKEN = "should-not-leak";
  try {
    const { atif, receipt, receiptPath } = await runAgentCell({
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
    assert.equal(receipt.verdict, "APPROVE");
    assert.equal(receipt.score, 0.91);
    assert.equal(atif.schema_version, "ATIF-v1.8");
    assert.equal(fs.existsSync(receiptPath), true);

    const probe = JSON.parse(fs.readFileSync(probeOut, "utf8"));
    assert.equal(probe.hasForgejoToken, false);
    assert.equal(probe.hasOidcToken, false);
    assert.equal(probe.providerBaseUrl, "https://ai-gateway.example.com/v1");
    assert.equal(fs.existsSync(probe.agentDir), false, "temporary PI_CODING_AGENT_DIR must be cleaned up");
  } finally {
    if (prevFj === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = prevFj;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
