// @ts-check
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fetchWithRetry, mintForgejoOidcToken, presignS3Url, putOidcArtifact, putRawArtifact } from "../s3-raw-artifact/index.mjs";
import { buildHarnessCommand, normalizeHarness, runCliHarness } from "./harness.mjs";

const execFileAsync = promisify(execFile);

const STRIPPED_PI_ENV_KEYS = new Set([
  "FORGEJO_TOKEN",
  "GITHUB_TOKEN",
  "GITEA_TOKEN",
  "AGENT_TOKEN",
  "FORGEJO_RO_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "OPENAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]);

/** @param {string} raw */
export const sanitizeCellId = (raw) => String(raw).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "cell";

/**
 * Determine the Pi provider API protocol for a model identifier.
 * @param {string} model
 * @returns {"anthropic-messages" | "openai-responses" | "openai-completions"}
 */
export function resolvePiApi(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("anthropic-api/") || m.startsWith("anthropic/")) return "anthropic-messages";
  if (m.includes("codex-subscription/")) return "openai-responses";
  return "openai-completions";
}

/**
 * Build a tokenless environment for a Pi subprocess so Forgejo/OIDC/S3/input secrets never leak.
 * @param {{ agentDir: string, baseEnv?: NodeJS.ProcessEnv }} opts
 * @returns {NodeJS.ProcessEnv}
 */
export function buildPiEnv(opts) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  const src = opts.baseEnv ?? process.env;
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined) continue;
    if (STRIPPED_PI_ENV_KEYS.has(key) || key.startsWith("INPUT_")) continue;
    env[key] = val;
  }
  env.PI_CODING_AGENT_DIR = opts.agentDir;
  env.PI_OFFLINE = "1";
  return env;
}

/**
 * Build deterministic Pi CLI arguments for a single non-interactive cell run.
 * @param {{ model: string, prompt: string, provider?: string, thinking?: string, tools?: string, enableMcp?: boolean, sessionDir?: string }} opts
 * @returns {string[]}
 */
export function buildPiArgs(opts) {
  const provider = opts.provider || "ai-gateway";
  const thinking = opts.thinking || "low";
  const tools = String(opts.tools ?? "").trim();
  /** @type {string[]} */
  const args = ["--offline", "--no-extensions"];
  if (opts.enableMcp) {
    args.push("--extension", "builtin:mcp");
  } else {
    args.push("--no-mcp");
  }
  if (!tools || tools.toLowerCase() === "none") {
    args.push("--no-tools");
  } else {
    args.push("--tools", tools);
  }
  args.push("--approve", "--print");
  if (opts.sessionDir) {
    args.push("--session-dir", opts.sessionDir);
  } else {
    args.push("--no-session");
  }
  args.push("--provider", provider, "--model", opts.model, "--thinking", thinking, "--", opts.prompt);
  return args;
}

/**
 * Execute a single bounded prompt via the `pi` CLI in a tokenless subprocess backed by
 * an OIDC-authenticated (or static-token) OpenAI-compatible AI Gateway `models.json`.
 * @param {{ gatewayUrl: string, token?: string, oidcAudience?: string, model: string, prompt: string, priorityClass?: string, clientName?: string, enableSearch?: boolean, ddgMcpUrl?: string, piTools?: string, piThinking?: string, piWorkdir?: string, piBin?: string, sessionDir?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} opts
 */
export async function runPiCell(opts) {
  const piBin = opts.piBin || "pi";
  const timeoutMs = Math.max(1_000, Number(opts.timeoutMs) || 120_000);
  const cleanBase = opts.gatewayUrl.replace(/\/+$/, "");
  const gatewayOrigin = cleanBase.endsWith("/v1") ? cleanBase.slice(0, -3) : cleanBase;
  const oidcAudience = opts.oidcAudience || new URL(gatewayOrigin).host;
  const api = resolvePiApi(opts.model);
  const baseUrl = api === "anthropic-messages" ? `${gatewayOrigin}/anthropic` : `${gatewayOrigin}/v1`;

  const token =
    opts.token ||
    (process.env.ACTIONS_ID_TOKEN_REQUEST_URL
      ? await mintForgejoOidcToken({ audience: oidcAudience, fetchImpl: opts.fetchImpl })
      : "");

  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-pi-agent-"));
  fs.chmodSync(agentDir, 0o700);
  try {
    let tokenFile = "";
    if (token) {
      tokenFile = path.join(agentDir, "ai-gateway-token");
      if (/[\s"'`$;|&<>\\]/.test(tokenFile)) {
        throw new Error(`Unsafe temporary token path for Pi apiKey command: ${tokenFile}`);
      }
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    }
    /** @type {Record<string, string>} */
    const headers = { "x-ai-eg-model": opts.model };
    if (opts.priorityClass) headers["x-keystone-priority"] = opts.priorityClass;
    if (opts.clientName) headers["Client-Name"] = opts.clientName;

    /** @type {Record<string, any>} */
    const modelEntry = {
      id: opts.model,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 16384,
    };
    if (api === "openai-completions") {
      modelEntry.compat = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true };
    }
    const modelsJson = {
      providers: {
        "ai-gateway": {
          baseUrl,
          api,
          apiKey: tokenFile ? `!cat ${tokenFile}` : "none",
          authHeader: Boolean(tokenFile),
          headers,
          models: [modelEntry],
        },
      },
    };
    fs.writeFileSync(path.join(agentDir, "models.json"), `${JSON.stringify(modelsJson, null, 2)}\n`, { mode: 0o600 });

    const enableMcp = Boolean(opts.enableSearch && opts.ddgMcpUrl);
    if (enableMcp && opts.ddgMcpUrl) {
      const mcpJson = { mcpServers: { ddgs: { url: opts.ddgMcpUrl, exposure: "direct" } } };
      fs.writeFileSync(path.join(agentDir, "mcp.json"), `${JSON.stringify(mcpJson, null, 2)}\n`, { mode: 0o600 });
    }

    if (opts.sessionDir) fs.mkdirSync(opts.sessionDir, { recursive: true });
    const args = buildPiArgs({
      model: opts.model,
      prompt: opts.prompt,
      thinking: opts.piThinking || "low",
      tools: opts.piTools || "",
      enableMcp,
      sessionDir: opts.sessionDir,
    });
    const env = buildPiEnv({ agentDir });
    let stdout;
    try {
      ({ stdout } = await execFileAsync(piBin, args, {
        cwd: opts.piWorkdir || process.cwd(),
        env,
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
      }));
    } catch (err) {
      const e = /** @type {any} */ (err);
      const stderr = String(e?.stderr || "").trim().slice(0, 400);
      const detail = stderr ? `: ${stderr}` : e?.message ? `: ${e.message}` : "";
      throw new Error(`pi CLI failed for model="${opts.model}"${detail}`);
    }
    const content = String(stdout || "").trim();
    if (!content) throw new Error(`pi CLI returned empty output for model="${opts.model}".`);
    return { status: 200, content, usage: null, attempts: 1, retries: 0, preempted: false };
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

/**
 * Grounded web search via a configured DuckDuckGo / search MCP JSON-RPC endpoint (`ddg_mcp_url`).
 * Never scrapes anti-bot HTML pages directly; returns normalized `{ title, url, snippet }[]`.
 * @param {{ query: string, maxResults?: number, mcpUrl?: string, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<Array<{ title: string, url: string, snippet: string }>>}
 */
export async function searchDuckDuckGo(opts) {
  const query = String(opts.query ?? "").trim();
  if (!query || !opts.mcpUrl) throw new Error("Search requires a query and ddg_mcp_url.");
  const maxResults = Math.max(1, Math.min(10, Number(opts.maxResults) || 5));
  const fetchImpl = opts.fetchImpl ?? fetch;

  // DDGS auto can return only engine-relative redirects. Never cite those paths.
  for (const backend of ["auto", "bing"]) {
    const res = await fetchWithRetry(
      opts.mcpUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_text", arguments: { query, max_results: maxResults, backend } },
        }),
      },
      { fetchImpl, maxRetries: 2, baseDelayMs: 300 },
    );
    if (!res.ok) throw new Error(`Search MCP request failed (HTTP ${res.status}).`);
    /** @type {any} */
    const data = await res.json();
    if (data?.error || data?.result?.isError) throw new Error("Search MCP tool failed.");
    const rows = data?.result?.structuredContent?.result ??
      data?.result?.content?.flatMap((/** @type {any} */ block) => JSON.parse(block.text));
    if (!Array.isArray(rows)) throw new Error("Invalid search MCP response.");
    const results = rows.map((r) => ({
      title: String(r?.title ?? ""),
      url: String(r?.url ?? r?.href ?? ""),
      snippet: String(r?.snippet ?? r?.body ?? ""),
    })).filter((r) => /^https?:\/\//.test(r.url)).slice(0, maxResults);
    if (results.length) return results;
    if (!rows.length) break;
  }
  throw new Error("Search MCP returned no usable URLs.");
}

/**
 * Parse an optional JSON judgment `{ score, confidence, verdict, summary, findings }` from model output.
 * Falls back cleanly to prose with heuristic score/verdict when the model replies in Markdown.
 * @param {string} raw
 */
export function parseCellJudgment(raw) {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object") {
        const rawScore = Number(obj.score);
        const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : null;
        const rawConf = Number(obj.confidence);
        const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : 0.8;
        const verdict =
          typeof obj.verdict === "string" && ["APPROVE", "REJECT", "NEEDS_REVIEW"].includes(obj.verdict.toUpperCase())
            ? obj.verdict.toUpperCase()
            : score !== null
              ? score >= 0.75
                ? "APPROVE"
                : "REJECT"
              : /\bREJECT\b/i.test(trimmed)
                ? "REJECT"
                : "APPROVE";
        const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : trimmed;
        const citations = Array.isArray(obj.findings)
          ? obj.findings.map((/** @type {any} */ f) => String(f?.source_url ?? "")).filter((/** @type {string} */ u) => /^https?:\/\//.test(u))
          : [];
        return { score: score ?? (verdict === "APPROVE" ? 0.85 : 0.25), confidence, verdict, summary, output: obj, citations };
      }
    } catch {
      // Fall through to prose extraction
    }
  }
  const verdict = /\bREJECT\b/i.test(trimmed) ? "REJECT" : "APPROVE";
  const urls = Array.from(new Set(trimmed.match(/https?:\/\/[^\s)>\]]+/g) ?? []));
  return {
    score: verdict === "APPROVE" ? 0.85 : 0.25,
    confidence: 0.7,
    verdict,
    summary: trimmed,
    output: { verdict, summary: trimmed },
    citations: urls,
  };
}

/**
 * Call an OpenAI-compatible chat completions endpoint with bounded retry on 429/503/X-Keystone-Preempted.
 * Uses static `OPENAI_API_KEY` when provided, or transparently refreshes a Forgejo OIDC JWT per attempt.
 * Intentionally does NOT retry AbortError/timeouts to avoid double-spending model tokens.
 * @param {{ gatewayUrl: string, token?: string, oidcAudience?: string, model: string, prompt: string, priorityClass?: string, clientName?: string, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function callGatewayWithRetry(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRetries = Math.max(1, Number(opts.maxRetries) || 4);
  const baseDelayMs = Math.max(1, Number(opts.baseDelayMs) || 15_000);
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 120_000);
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const cleanBase = opts.gatewayUrl.replace(/\/$/, "");
  const url = cleanBase.endsWith("/v1") ? `${cleanBase}/chat/completions` : `${cleanBase}/v1/chat/completions`;
  const oidcAudience = opts.oidcAudience || new URL(cleanBase).host;
  const payload = JSON.stringify({
    model: opts.model,
    messages: [{ role: "user", content: opts.prompt }],
    temperature: 0,
  });

  let attempts = 0;
  let retries = 0;
  let preempted = false;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    attempts = attempt;
    const token =
      opts.token ||
      (process.env.ACTIONS_ID_TOKEN_REQUEST_URL
        ? await mintForgejoOidcToken({ audience: oidcAudience, fetchImpl })
        : "");
    const headers = {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.priorityClass ? { "x-keystone-priority": opts.priorityClass } : {}),
      ...(opts.clientName ? { "client-name": opts.clientName } : {}),
    };
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const isPreempted = String(res.headers.get("x-keystone-preempted") ?? "").toLowerCase() === "true";
    if (isPreempted) preempted = true;

    const retryable = res.status === 429 || res.status === 503 || isPreempted;
    if (retryable && attempt < maxRetries) {
      retries++;
      const retryAfterSec = Number(res.headers.get("retry-after"));
      const expMs = Math.min(120_000, baseDelayMs * 2 ** (attempt - 1));
      const baseWait = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : expMs;
      const jittered = Math.round(baseWait * (0.75 + Math.random() * 0.5));
      await sleep(jittered);
      continue;
    }
    if (!res.ok) {
      throw new Error(`AI Gateway HTTP ${res.status} after ${attempts} attempt(s): ${text.slice(0, 200)}`);
    }
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`AI Gateway returned invalid JSON (HTTP ${res.status}): ${text.slice(0, 120)}`);
    }
    const content = String(parsed?.choices?.[0]?.message?.content ?? "").trim();
    return { status: res.status, content, usage: parsed?.usage ?? null, attempts, retries, preempted };
  }
  throw new Error(`AI Gateway exhausted ${maxRetries} attempts.`);
}

/**
 * Execute one agent cell via the configured harness (default tokenless `pi` CLI, or `http`/`claude`/`codex`/`agy`),
 * emit a standard ATIF-v1.8 trajectory (the sole inter-job contract), and optionally upload it via OIDC or S3.
 * @param {{ cell: string, useCase: string, target?: string, prompt?: string, model?: string, harness?: string, thinking?: string, tools?: string, piTools?: string, piThinking?: string, piWorkdir?: string, piBin?: string, priorityClass?: string, clientName?: string, requireLive?: boolean, enableSearch?: boolean, searchQuery?: string, ddgMcpUrl?: string, gatewayUrl?: string, gatewayToken?: string, gatewayOidcAudience?: string, runId: string, outDir: string, putUrl?: string, oidcArtifact?: { mode: "oidc-http" | "oidc-pages", baseUrl: string, key: string, allowedPrefix: string, audience?: string, jwt?: string }, s3?: { endpoint: string, bucket: string, region: string, accessKey: string, secretKey: string, key: string, allowedPrefix: string }, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function runAgentCell(opts) {
  const cell = String(opts.cell ?? "").trim();
  if (!cell) throw new Error("cell is required.");
  const runId = sanitizeCellId(opts.runId || "local-run");
  const safeCell = sanitizeCellId(cell);
  const model = opts.model || "model-a";
  const now = new Date().toISOString();

  if (opts.requireLive && !opts.gatewayUrl) {
    throw new Error("require_live=true but no OPENAI_BASE_URL / OPENAI_API_KEY / AI_GATEWAY_URL is configured.");
  }

  /** @type {Array<{ title: string, url: string, snippet: string }>} */
  let searchResults = [];
  const query = opts.searchQuery || `${opts.useCase} ${cell} ${opts.target || ""}`.trim();
  if (opts.enableSearch) {
    searchResults = await searchDuckDuckGo({
      query,
      mcpUrl: opts.ddgMcpUrl || "",
      fetchImpl: opts.fetchImpl,
    });
  }
  const observedUrls = searchResults.map((r) => r.url);

  const searchContext =
    searchResults.length > 0
      ? `\n\nGrounded DuckDuckGo search results (cite ONLY these URLs):\n${searchResults
          .map((r, i) => `${i + 1}. ${r.title} — ${r.url}`)
          .join("\n")}`
      : "";
  const basePrompt = opts.prompt
    ? `Assigned cell: ${cell}\n\n${opts.prompt}${searchContext}`
    : `Evaluate "${opts.target || "target"}" for use case "${opts.useCase}" as cell "${cell}".${searchContext}`;

  const harness = opts.harness ? normalizeHarness(opts.harness) : "pi";
  let mode = "offline-dry-run";
  let verdict = "DRY_RUN";
  let score = 0.0;
  let confidence = 1.0;
  let summary = `Offline dry-run ATIF trajectory for cell=${cell} harness=${harness} (no OPENAI_API_KEY or gateway configured).`;
  /** @type {any} */
  let output = { verdict: "DRY_RUN", harness, summary };
  /** @type {string[]} */
  let citations = [];
  let attempts = 0;
  let retries = 0;
  let preempted = false;
  let usage = null;
  /** @type {string | null} */
  let harnessCommand = null;

  if (harness !== "http" && !opts.gatewayUrl) {
    // Validate CLI harness command construction offline without leaking any secret.
    const spec = buildHarnessCommand({
      harness,
      prompt: basePrompt,
      model,
      gatewayUrl: "https://gateway.offline.invalid",
      token: "offline-dry-run-placeholder",
      thinking: /** @type {any} */ (opts).thinking,
      tools: /** @type {any} */ (opts).tools,
      clientName: opts.clientName,
      priorityClass: opts.priorityClass,
      readOnly: true,
    });
    harnessCommand = spec.command;
  }

  if (opts.gatewayUrl) {
    let rawContent = "";
    if (harness === "pi") {
      mode = "live-pi";
      const piSessionDir = path.join(opts.outDir, runId, "sessions", safeCell);
      const gw = await runPiCell({
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        oidcAudience: opts.gatewayOidcAudience,
        model,
        prompt: basePrompt,
        priorityClass: opts.priorityClass,
        clientName: opts.clientName,
        enableSearch: opts.enableSearch,
        ddgMcpUrl: opts.ddgMcpUrl,
        piTools: opts.piTools || opts.tools || "",
        piThinking: opts.piThinking || opts.thinking || "low",
        piWorkdir: opts.piWorkdir,
        piBin: opts.piBin,
        sessionDir: piSessionDir,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
      });
      attempts = gw.attempts;
      retries = gw.retries;
      preempted = gw.preempted;
      usage = gw.usage;
      rawContent = gw.content;
    } else if (harness === "http") {
      mode = "live-gateway";
      const gw = await callGatewayWithRetry({
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        oidcAudience: opts.gatewayOidcAudience,
        model,
        prompt: basePrompt,
        priorityClass: opts.priorityClass,
        clientName: opts.clientName,
        maxRetries: opts.maxRetries,
        baseDelayMs: opts.baseDelayMs,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
        sleep: opts.sleep,
      });
      attempts = gw.attempts;
      retries = gw.retries;
      preempted = gw.preempted;
      usage = gw.usage;
      rawContent = gw.content;
    } else {
      mode = `live-harness:${harness}`;
      attempts = 1;
      const token =
        opts.gatewayToken ||
        (await mintForgejoOidcToken({ audience: opts.gatewayOidcAudience || new URL(opts.gatewayUrl).host }));
      const res = runCliHarness({
        harness,
        prompt: basePrompt,
        model,
        gatewayUrl: opts.gatewayUrl,
        token,
        thinking: opts.thinking,
        tools: opts.tools,
        clientName: opts.clientName,
        priorityClass: opts.priorityClass,
        timeoutMs: opts.timeoutMs,
        readOnly: true,
      });
      harnessCommand = res.command;
      rawContent = res.content;
    }
    if (!rawContent) throw new Error(`Harness "${harness}" returned empty content for cell="${cell}".`);
    const judged = parseCellJudgment(rawContent);
    verdict = judged.verdict;
    score = judged.score;
    confidence = judged.confidence;
    summary = judged.summary;
    output = judged.output;
    citations = judged.citations;
  }

  /** @type {any[]} */
  const steps = [
    { step_id: 1, timestamp: now, source: "user", message: basePrompt },
  ];
  if (opts.enableSearch) {
    steps.push({
      step_id: 2,
      timestamp: new Date().toISOString(),
      source: "agent",
      message: `Searched DuckDuckGo for "${query}" (${searchResults.length} results).`,
      tool_calls: [
        {
          tool_call_id: `ddg-${safeCell}-1`,
          function_name: "duckduckgo_search",
          arguments: { query },
        },
      ],
      observation: {
        results: [{ source_call_id: `ddg-${safeCell}-1`, content: JSON.stringify(searchResults) }],
      },
      extra: { observed_urls: observedUrls },
    });
  }
  const finalTs = new Date().toISOString();
  steps.push({
    step_id: steps.length + 1,
    timestamp: finalTs,
    source: "agent",
    message: summary,
    extra: {
      run_id: runId,
      cell,
      use_case: opts.useCase || "agent-cell",
      target: opts.target || "",
      mode,
      status: "ok",
      verdict,
      score,
      confidence,
      attempts,
      retries,
      preempted,
      output,
      citations,
      observed_urls: observedUrls,
    },
  });

  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `cell-${runId}-${safeCell}`,
    agent: {
      name: "foundry-agent-cell",
      version: "0.3.0",
      model_name: model,
    },
    steps,
    final_metrics: {
      total_steps: steps.length,
      total_prompt_tokens: Number(usage?.prompt_tokens) || 0,
      total_completion_tokens: Number(usage?.completion_tokens) || 0,
      total_cost_usd: 0,
      extra: {
        run_id: runId,
        cell,
        harness,
        harness_command: harnessCommand,
        mode,
        status: "ok",
        verdict,
        score,
        confidence,
        search_enabled: Boolean(opts.enableSearch && opts.ddgMcpUrl),
      },
    },
  };

  const cellsDir = path.join(opts.outDir, runId, "cells");
  fs.mkdirSync(cellsDir, { recursive: true });
  const receiptPath = path.join(cellsDir, `cell-${safeCell}.atif.json`);
  const body = `${JSON.stringify(atif, null, 2)}\n`;
  fs.writeFileSync(receiptPath, body);

  if (opts.oidcArtifact?.baseUrl && opts.oidcArtifact.key) {
    await putOidcArtifact({
      ...opts.oidcArtifact,
      body,
      contentType: "application/json; charset=utf-8",
      fetchImpl: opts.fetchImpl,
      sleep: opts.sleep,
    });
  } else {
    let uploadUrl = opts.putUrl || "";
    if (!uploadUrl && opts.s3?.endpoint && opts.s3.accessKey && opts.s3.secretKey && opts.s3.key) {
      uploadUrl = presignS3Url({ ...opts.s3, method: "PUT", expiresSeconds: 3600 });
    }
    if (uploadUrl) {
      await putRawArtifact({
        url: uploadUrl,
        body,
        contentType: "application/json; charset=utf-8",
        fetchImpl: opts.fetchImpl,
        sleep: opts.sleep,
      });
    }
  }
  return { atif, receipt: { status: "ok", verdict, score, confidence, attempts, retries, preempted, mode, summary }, receiptPath };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const transport = String(env.INPUT_ARTIFACT_TRANSPORT ?? "").toLowerCase();
  const artifactBaseUrl = env.INPUT_ARTIFACT_URL || env.FOUNDRY_ARTIFACT_URL || "";
  const isOidcArtifact = (transport === "oidc-http" || transport === "oidc-pages") && Boolean(artifactBaseUrl);
  const apiKey = env.INPUT_OPENAI_API_KEY || env.INPUT_GATEWAY_TOKEN || env.OPENAI_API_KEY || "";
  const baseUrl =
    env.INPUT_OPENAI_BASE_URL ||
    env.INPUT_GATEWAY_URL ||
    env.OPENAI_BASE_URL ||
    env.AI_GATEWAY_URL ||
    (apiKey ? "https://api.openai.com/v1" : "");

  const { receipt, receiptPath } = await runAgentCell({
    cell: env.INPUT_CELL ?? "",
    useCase: env.INPUT_USE_CASE || "agent-cell",
    target: env.INPUT_TARGET || "",
    prompt: env.INPUT_PROMPT || "",
    model: env.INPUT_MODEL || "model-a",
    harness: env.INPUT_HARNESS || "pi",
    thinking: env.INPUT_THINKING || "",
    tools: env.INPUT_TOOLS || "",
    piTools: env.INPUT_PI_TOOLS || "",
    piThinking: env.INPUT_PI_THINKING || "low",
    piWorkdir: env.INPUT_PI_WORKDIR || "",
    piBin: env.INPUT_PI_BIN || "pi",
    priorityClass: env.INPUT_PRIORITY_CLASS || "actions-medium",
    clientName: env.INPUT_CLIENT_NAME || "",
    requireLive: String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
    enableSearch: String(env.INPUT_ENABLE_SEARCH ?? "false").toLowerCase() === "true",
    searchQuery: env.INPUT_SEARCH_QUERY || "",
    ddgMcpUrl: env.INPUT_DDG_MCP_URL || env.DUCKDUCKGO_MCP_URL || "",
    gatewayUrl: baseUrl,
    gatewayToken: apiKey,
    gatewayOidcAudience: env.INPUT_GATEWAY_OIDC_AUDIENCE || "",
    runId: env.INPUT_RUN_ID || env.GITHUB_RUN_ID || "local-run",
    outDir: env.INPUT_OUT_DIR || env.ACT_OUT_DIR || ".foundry-out",
    putUrl: env.INPUT_PUT_URL || "",
    oidcArtifact: isOidcArtifact
      ? {
          mode: /** @type {"oidc-http" | "oidc-pages"} */ (transport),
          baseUrl: artifactBaseUrl,
          key: env.INPUT_S3_KEY || "",
          allowedPrefix: env.INPUT_S3_ALLOWED_PREFIX || "",
          audience: env.INPUT_ARTIFACT_OIDC_AUDIENCE || "",
        }
      : undefined,
    s3:
      !isOidcArtifact && env.INPUT_S3_ENDPOINT
        ? {
            endpoint: env.INPUT_S3_ENDPOINT,
            bucket: env.INPUT_S3_BUCKET || "foundry",
            region: env.INPUT_S3_REGION || "us-east-1",
            accessKey: env.INPUT_S3_ACCESS_KEY || "",
            secretKey: env.INPUT_S3_SECRET_KEY || "",
            key: env.INPUT_S3_KEY || "",
            allowedPrefix: env.INPUT_S3_ALLOWED_PREFIX || "",
          }
        : undefined,
    timeoutMs: Number(env.INPUT_TIMEOUT_MS) || 120_000,
  });

  if (env.GITHUB_OUTPUT) {
    const out = [
      `status=${receipt.status}`,
      `verdict=${receipt.verdict}`,
      `score=${receipt.score}`,
      `receipt_path=${receiptPath}`,
      `attempts=${receipt.attempts}`,
      `retries=${receipt.retries}`,
      `preempted=${receipt.preempted}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  return { receipt, receiptPath };
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
