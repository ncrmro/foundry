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

export const VALID_VERDICTS = new Set(["approve", "reject", "needs_review", "error"]);
export const VALID_DATA_BOUNDARIES = new Set(["public", "internal", "restricted"]);
const VALID_SEVERITIES = new Set(["info", "warning", "error"]);

/** @param {string} raw */
export const sanitizeCellId = (raw) => String(raw).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "cell";

/**
 * Validate and normalize a Foundry data classification boundary.
 * @param {string | undefined} raw
 * @returns {"public" | "internal" | "restricted"}
 */
export function normalizeDataBoundary(raw) {
  const val = String(raw ?? "").trim().toLowerCase() || "public";
  if (!VALID_DATA_BOUNDARIES.has(val)) {
    throw new Error(`Invalid data_boundary "${raw}" (expected public, internal, or restricted).`);
  }
  return /** @type {"public" | "internal" | "restricted"} */ (val);
}

/**
 * Normalize an arbitrary verdict string to the canonical lowercase enum (`approve|reject|needs_review|error`).
 * Returns null when the input is not an explicit valid verdict.
 * @param {unknown} raw
 * @returns {"approve" | "reject" | "needs_review" | "error" | null}
 */
export function normalizeVerdict(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!VALID_VERDICTS.has(v)) return null;
  return /** @type {"approve" | "reject" | "needs_review" | "error"} */ (v);
}

/**
 * Normalize findings into strict `{ severity, message, file?, line?, source_url? }` objects.
 * @param {unknown} rawFindings
 * @returns {Array<{ severity: "info" | "warning" | "error", message: string, file?: string, line?: number, source_url?: string }>}
 */
export function normalizeFindings(rawFindings) {
  if (!Array.isArray(rawFindings)) return [];
  /** @type {Array<{ severity: "info" | "warning" | "error", message: string, file?: string, line?: number, source_url?: string }>} */
  const out = [];
  for (const item of rawFindings) {
    if (typeof item === "string") {
      const msg = item.trim();
      if (msg) out.push({ severity: "info", message: msg });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const f = /** @type {any} */ (item);
    const msg = String(f.message ?? f.detail ?? f.summary ?? f.title ?? "").trim();
    if (!msg) continue;
    const rawSev = typeof f.severity === "string" ? f.severity.trim().toLowerCase() : "info";
    const severity = /** @type {"info" | "warning" | "error"} */ (VALID_SEVERITIES.has(rawSev) ? rawSev : "info");
    /** @type {{ severity: "info" | "warning" | "error", message: string, file?: string, line?: number, source_url?: string }} */
    const entry = { severity, message: msg };
    if (typeof f.file === "string" && f.file.trim()) entry.file = f.file.trim();
    if (Number.isInteger(f.line) && f.line >= 1) entry.line = f.line;
    if (typeof f.source_url === "string" && /^https?:\/\//.test(f.source_url.trim())) {
      entry.source_url = f.source_url.trim();
    }
    out.push(entry);
  }
  return out;
}

/**
 * Discover native Pi `agent-session` artifacts (`JSONL` + `HTML`) emitted inside a session directory.
 * Non-breaking passthrough alongside ATIF-v1.8.
 * @param {string} sessionDir
 * @returns {{ jsonl_path?: string, html_path?: string } | undefined}
 */
export function discoverNativeAgentSession(sessionDir) {
  if (!sessionDir || !fs.existsSync(sessionDir)) return undefined;
  const entries = fs.readdirSync(sessionDir).sort();
  const jsonl = entries.find((f) => f.endsWith(".jsonl"));
  const html = entries.find((f) => f.endsWith(".html"));
  if (!jsonl && !html) return undefined;
  return {
    ...(jsonl ? { jsonl_path: path.join(sessionDir, jsonl) } : {}),
    ...(html ? { html_path: path.join(sessionDir, html) } : {}),
  };
}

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
 * @param {{ gatewayUrl: string, token?: string, oidcAudience?: string, model: string, prompt: string, clientName?: string, enableSearch?: boolean, ddgMcpUrl?: string, piTools?: string, piThinking?: string, piWorkdir?: string, piBin?: string, sessionDir?: string, timeoutMs?: number, fetchImpl?: typeof fetch }} opts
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
    // Spark/DGX inference priority is derived server-side at the AI Gateway from verified
    // Forgejo OIDC claims (`event_name`, `workflow_ref`) rather than a client-supplied
    // `x-keystone-priority` header.
    /** @type {Record<string, string>} */
    const headers = { "x-ai-eg-model": opts.model };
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
    return {
      status: 200,
      content,
      usage: /** @type {{ prompt_tokens?: number, completion_tokens?: number } | null} */ (null),
      attempts: 1,
      retries: 0,
      preempted: false,
    };
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

const PERMANENT_MCP_SEARCH_RE =
  /\b(?:invalid\s+api\s+key|unauthorized|forbidden|authentication\s+failed|permission\s+denied|invalid\s+params?|method\s+not\s+found|bad\s+request)\b/i;

const PERMANENT_JSONRPC_CODES = new Set([-32600, -32601, -32602]);

/**
 * Classify an MCP search error into a narrowly matched allowlisted transient reason code,
 * or return `null` for permanent/non-transient errors (fail-closed).
 * Strips URLs before matching so incidental tokens inside echoed URLs/queries (e.g. `?id=429`)
 * never misclassify a permanent error as transient.
 * @param {any} data
 * @param {string} errText
 * @returns {"rate_limited" | "no_results" | "timeout" | "transient_error" | null}
 */
function classifyTransientMcpError(data, errText) {
  const rpcCode = data?.error?.code;
  if (typeof rpcCode === "number" && PERMANENT_JSONRPC_CODES.has(rpcCode)) return null;
  const sanitized = String(errText || "").replace(/https?:\/\/\S+/gi, "");
  if (PERMANENT_MCP_SEARCH_RE.test(sanitized)) return null;
  if (
    rpcCode === 429 ||
    /\b(?:RatelimitException|HTTP\s*429|status(?:\s+code)?\s*[:=]?\s*429|429\s+too\s+many\s+requests|too\s+many\s+requests|rate[\s_-]?limit(?:ed|ing)?(?:\s+exceeded)?)\b/i.test(
      sanitized,
    )
  ) {
    return "rate_limited";
  }
  if (
    /^(?:(?:Error\s+executing\s+tool\s+[\w.-]+|DDGSException):\s*)*No results found\.?$/i.test(sanitized.trim()) ||
    /\bDDGSException:\s*No results found\b/i.test(sanitized)
  ) {
    return "no_results";
  }
  if (
    /\b(?:TimeoutException|ReadTimeout|ConnectTimeout|ETIMEDOUT|request\s+timed\s+out|connection\s+timed\s+out)\b/i.test(
      sanitized,
    )
  ) {
    return "timeout";
  }
  if (
    /\b(?:HTTP\s*(?:502|503|504)|status(?:\s+code)?\s*[:=]?\s*(?:502|503|504)|service\s+unavailable|temporarily\s+unavailable|ECONNRESET)\b/i.test(
      sanitized,
    )
  ) {
    return "transient_error";
  }
  return null;
}

/**
 * Map any search exception to a fixed allowlisted error code so raw transport or JSON parser messages
 * (which may contain URLs, response bodies, or credentials) are never persisted in failure receipts.
 * @param {unknown} err
 * @returns {string}
 */
function classifySearchFailure(err) {
  const msg = err instanceof Error ? err.message : "";
  if (msg.includes("ddg_mcp_url")) return "search_config_missing";
  if (msg.includes("(rate_limited)")) return "search_rate_limited";
  if (msg.includes("(no_results)")) return "search_no_results";
  if (msg.includes("(timeout)")) return "search_timeout";
  if (msg.includes("(transient_error)")) return "search_transient_error";
  if (msg.startsWith("Search MCP request failed (HTTP ")) return "search_http_error";
  if (msg === "Search MCP tool failed.") return "search_mcp_error";
  if (msg === "Invalid search MCP response.") return "search_invalid_response";
  if (msg === "Search MCP returned no usable URLs.") return "search_no_usable_urls";
  return "search_transport_or_parse_error";
}

/**
 * Extract readable error detail from an MCP JSON-RPC error or `result.isError` payload.
 * @param {any} data
 */
function extractMcpErrorText(data) {
  const parts = [];
  if (data?.error?.message) parts.push(String(data.error.message));
  if (Array.isArray(data?.result?.content)) {
    for (const block of data.result.content) {
      if (block?.text) parts.push(String(block.text));
    }
  }
  return parts.join(" ").trim();
}

/**
 * Grounded web search via a configured DuckDuckGo / search MCP JSON-RPC endpoint (`ddg_mcp_url`).
 * Never scrapes anti-bot HTML pages directly; returns normalized `{ title, url, snippet }[]`.
 * Retries transient MCP-wrapped rate-limit/empty errors (e.g. Brave HTTP 429 or DDGS "No results found")
 * with exponential backoff and falls through to alternate backends (`auto` -> `bing` -> `duckduckgo`).
 * @param {{
 *   query: string,
 *   maxResults?: number,
 *   mcpUrl?: string,
 *   fetchImpl?: typeof fetch,
 *   backends?: string[],
 *   maxToolRetries?: number,
 *   toolRetryDelayMs?: number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   onTelemetry?: (t: { attempts: number, retries: number, rateLimited: boolean, backendUsed: string | null, latencyMs: number }) => void,
 * }} opts
 * @returns {Promise<Array<{ title: string, url: string, snippet: string }>>}
 */
export async function searchDuckDuckGo(opts) {
  const query = String(opts.query ?? "").trim();
  if (!query || !opts.mcpUrl) throw new Error("Search requires a query and ddg_mcp_url.");
  const maxResults = Math.max(1, Math.min(10, Number(opts.maxResults) || 5));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const backends = Array.isArray(opts.backends) && opts.backends.length ? opts.backends : ["auto", "bing", "duckduckgo"];
  const maxToolRetries = Math.max(0, Math.min(5, Number(opts.maxToolRetries ?? 2)));
  const toolRetryDelayMs = Math.max(0, Number(opts.toolRetryDelayMs ?? 1500));
  const sleepImpl = opts.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const startedAt = Date.now();
  let attempts = 0;
  let rateLimited = false;
  let lastTransientReason = "";
  /** @type {string | null} */
  let backendUsed = null;

  // DDGS auto can return only engine-relative redirects or hit upstream 429s (e.g. Brave).
  // Never cite relative paths; retry transient MCP tool errors and fall back across backends.
  try {
    for (const backend of backends) {
      for (let attempt = 0; attempt <= maxToolRetries; attempt++) {
        /** @type {typeof fetch} */
        const instrumentedFetch = async (input, init) => {
          attempts++;
          const response = await fetchImpl(input, init);
          if (response.status === 429) rateLimited = true;
          return response;
        };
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
          { fetchImpl: instrumentedFetch, maxRetries: 2, baseDelayMs: 300, sleep: sleepImpl },
        );
        if (!res.ok) {
          throw new Error(`Search MCP request failed (HTTP ${res.status}).`);
        }
        /** @type {any} */
        const data = await res.json();
        if (data?.error || data?.result?.isError) {
          const errText = extractMcpErrorText(data);
          const transientReason = classifyTransientMcpError(data, errText);
          if (!transientReason) {
            throw new Error("Search MCP tool failed.");
          }
          if (transientReason === "rate_limited") rateLimited = true;
          lastTransientReason = transientReason;
          if (attempt < maxToolRetries) {
            const delay = Math.round(toolRetryDelayMs * Math.pow(2, attempt));
            if (delay > 0) await sleepImpl(delay);
            continue;
          }
          // Exhausted retries on this backend; fall through to the next backend.
          break;
        }
        const rows = data?.result?.structuredContent?.result ??
          data?.result?.content?.flatMap((/** @type {any} */ block) => JSON.parse(block.text));
        if (!Array.isArray(rows)) {
          throw new Error("Invalid search MCP response.");
        }
        const results = rows.map((r) => ({
          title: String(r?.title ?? ""),
          url: String(r?.url ?? r?.href ?? ""),
          snippet: String(r?.snippet ?? r?.body ?? ""),
        })).filter((r) => /^https?:\/\//.test(r.url)).slice(0, maxResults);
        if (results.length) {
          backendUsed = backend;
          return results;
        }
        if (!rows.length) break;
        // Only relative redirect rows returned; move to next backend without retrying same backend.
        break;
      }
    }
    if (lastTransientReason) {
      throw new Error(`Search MCP tool failed after retries across backends (${lastTransientReason}).`);
    }
    throw new Error("Search MCP returned no usable URLs.");
  } finally {
    const retries = Math.max(0, attempts - 1);
    opts.onTelemetry?.({ attempts, retries, rateLimited, backendUsed, latencyMs: Date.now() - startedAt });
  }
}

/**
 * Parse a strict JSON judgment `{ verdict, score, confidence, summary, findings? }` from model output.
 * Never fails open on unstructured prose or partial JSON: requires an explicit valid `verdict`
 * (`approve | reject | needs_review | error`), finite numeric `score` (`0..1`), finite numeric
 * `confidence` (`0..1`), and non-empty string `summary` before setting `schemaValid: true`.
 * Any malformed or incomplete payload fails safe to `verdict: "needs_review"`, `schemaValid: false`.
 * @param {string} raw
 */
export function parseCellJudgment(raw) {
  const trimmed = String(raw ?? "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const verdict = normalizeVerdict(obj.verdict);
        const hasValidScore =
          typeof obj.score === "number" && Number.isFinite(obj.score) && obj.score >= 0 && obj.score <= 1;
        const hasValidConfidence =
          typeof obj.confidence === "number" &&
          Number.isFinite(obj.confidence) &&
          obj.confidence >= 0 &&
          obj.confidence <= 1;
        const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
        if (verdict && hasValidScore && hasValidConfidence && summary.length > 0) {
          const findings = normalizeFindings(obj.findings);
          const citations = Array.from(
            new Set(
              findings
                .map((f) => f.source_url ?? "")
                .filter((u) => /^https?:\/\//.test(u)),
            ),
          );
          return {
            score: obj.score,
            confidence: obj.confidence,
            verdict,
            schemaValid: true,
            summary,
            findings,
            output: obj,
            citations,
          };
        }
      }
    } catch {
      // Fall through to fail-safe needs_review below
    }
  }

  // Fail-safe: unstructured prose or JSON missing required strict fields MUST NEVER auto-approve.
  const urls = Array.from(new Set(trimmed.match(/https?:\/\/[^\s)>\]]+/g) ?? []));
  const summary = trimmed || "Agent returned empty output.";
  const findings = [
    {
      severity: /** @type {const} */ ("warning"),
      message:
        "Agent output did not match strict JSON judgment schema (verdict, finite score 0..1, finite confidence 0..1, non-empty summary); defaulted fail-safe to needs_review.",
    },
  ];
  return {
    score: 0.5,
    confidence: 0.0,
    verdict: /** @type {const} */ ("needs_review"),
    schemaValid: false,
    summary,
    findings,
    output: { verdict: "needs_review", schema_valid: false, summary },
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
 * emit a schema-validated cell output JSON (`schemas/agent-cell-output.schema.json`) alongside an ATIF-v1.8 trajectory
 * (plus optional native `agent-session` JSONL+HTML passthrough), and optionally upload via OIDC or S3.
 * @param {{ cell: string, useCase: string, target?: string, prompt?: string, model?: string, harness?: string, thinking?: string, tools?: string, piTools?: string, piThinking?: string, piWorkdir?: string, piBin?: string, priorityClass?: string, clientName?: string, dataBoundary?: string, requireLive?: boolean, enableSearch?: boolean, searchQuery?: string, ddgMcpUrl?: string, gatewayUrl?: string, gatewayToken?: string, gatewayOidcAudience?: string, runId: string, outDir: string, putUrl?: string, oidcArtifact?: { mode: "oidc-http" | "oidc-pages", baseUrl: string, key: string, allowedPrefix: string, audience?: string, jwt?: string }, s3?: { endpoint: string, bucket: string, region: string, accessKey: string, secretKey: string, key: string, allowedPrefix: string }, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function runAgentCell(opts) {
  const cell = String(opts.cell ?? "").trim();
  if (!cell) throw new Error("cell is required.");
  const runId = sanitizeCellId(opts.runId || "local-run");
  const safeCell = sanitizeCellId(cell);
  const model = opts.model || "model-a";
  const dataBoundary = normalizeDataBoundary(opts.dataBoundary);
  const now = new Date().toISOString();

  if (opts.enableSearch && dataBoundary === "restricted") {
    throw new Error(
      'External web search (enableSearch=true) is forbidden when data_boundary="restricted" (fail-closed).',
    );
  }

  if (opts.requireLive && !opts.gatewayUrl) {
    throw new Error("require_live=true but no OPENAI_BASE_URL / OPENAI_API_KEY / AI_GATEWAY_URL is configured.");
  }

  /** @type {Array<{ title: string, url: string, snippet: string }>} */
  let searchResults = [];
  /** @type {{ attempts: number, retries: number, rateLimited: boolean, backendUsed: string | null, latencyMs: number } | null} */
  let searchTelemetry = null;
  const query = opts.searchQuery || `${opts.useCase} ${cell} ${opts.target || ""}`.trim();
  if (opts.enableSearch) {
    try {
      searchResults = await searchDuckDuckGo({
        query,
        mcpUrl: opts.ddgMcpUrl || "",
        fetchImpl: opts.fetchImpl,
        sleepImpl: opts.sleep,
        onTelemetry: (t) => {
          searchTelemetry = t;
        },
      });
    } catch (err) {
      const errorCode = classifySearchFailure(err);
      const failTs = new Date().toISOString();
      const failHarness = opts.harness ? normalizeHarness(opts.harness) : "pi";
      const failMode = opts.gatewayUrl
        ? (failHarness === "pi" ? "live-pi" : failHarness === "http" ? "live-gateway" : `live-harness:${failHarness}`)
        : "offline-dry-run";
      const failSummary = `Search failed before model execution (${errorCode}).`;
      /** @type {Array<{ severity: "info" | "warning" | "error", message: string }>} */
      const failFindings = [{ severity: "error", message: failSummary }];
      const failCellOutput = {
        schema_version: "foundry-agent-cell-output-v1",
        run_id: runId,
        cell,
        use_case: opts.useCase || "agent-cell",
        target: opts.target || "",
        verdict: "error",
        summary: failSummary,
        findings: failFindings,
        complete: false,
        live: false,
        data_boundary: dataBoundary,
        score: 0,
        confidence: 0,
        model,
        mode: failMode,
        schema_valid: false,
        citations: [],
        observed_urls: [],
        timestamp: failTs,
      };
      const failSteps = [
        {
          step_id: 1,
          timestamp: now,
          source: "user",
          message: opts.prompt || `Evaluate "${opts.target || "target"}" for use case "${opts.useCase}" as cell "${cell}".`,
        },
        {
          step_id: 2,
          timestamp: failTs,
          source: "agent",
          message: failSummary,
          tool_calls: [{ tool_call_id: `ddg-${safeCell}-1`, function_name: "duckduckgo_search", arguments: { query } }],
          observation: {
            results: [{ source_call_id: `ddg-${safeCell}-1`, content: JSON.stringify({ error: errorCode }) }],
          },
          extra: {
            status: "error",
            observed_urls: [],
            ...(searchTelemetry ? { search_telemetry: searchTelemetry } : {}),
          },
        },
      ];
      const failAtif = {
        schema_version: "ATIF-v1.8",
        session_id: `cell-${runId}-${safeCell}`,
        agent: { name: "foundry-agent-cell", version: "0.4.0", model_name: model },
        steps: failSteps,
        final_metrics: {
          total_steps: failSteps.length,
          total_prompt_tokens: 0,
          total_completion_tokens: 0,
          total_cost_usd: 0,
          extra: {
            run_id: runId,
            cell,
            harness: failHarness,
            mode: failMode,
            status: "error",
            verdict: "error",
            complete: false,
            live: false,
            data_boundary: dataBoundary,
            schema_valid: false,
            score: 0,
            confidence: 0,
            search_enabled: Boolean(opts.enableSearch && opts.ddgMcpUrl),
          },
        },
      };
      const cellsDir = path.join(opts.outDir, runId, "cells");
      fs.mkdirSync(cellsDir, { recursive: true });
      const receiptPath = path.join(cellsDir, `cell-${safeCell}.atif.json`);
      const outputPath = path.join(cellsDir, `cell-${safeCell}.output.json`);
      const body = `${JSON.stringify(failAtif, null, 2)}\n`;
      fs.writeFileSync(receiptPath, body);
      fs.writeFileSync(outputPath, `${JSON.stringify(failCellOutput, null, 2)}\n`);
      try {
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
      } catch {
        // Preserve the fail-closed search error.
      }
      throw new Error(failSummary);
    }
  }
  const observedUrls = searchResults.map((r) => r.url);

  const searchContext =
    searchResults.length > 0
      ? `\n\nGrounded DuckDuckGo search results (cite ONLY these URLs):\n${searchResults
          .map((r, i) => `${i + 1}. ${r.title} — ${r.url}`)
          .join("\n")}`
      : "";
  const schemaInstruction =
    '\n\nRespond with a single JSON object matching foundry-agent-cell-output-v1: {"verdict":"approve|reject|needs_review|error","summary":"...","findings":[{"severity":"info|warning|error","message":"..."}],"score":0.0,"confidence":0.0}.';
  const basePrompt = opts.prompt
    ? `Assigned cell: ${cell}\n\n${opts.prompt}${searchContext}${schemaInstruction}`
    : `Evaluate "${opts.target || "target"}" for use case "${opts.useCase}" as cell "${cell}".${searchContext}${schemaInstruction}`;

  const harness = opts.harness ? normalizeHarness(opts.harness) : "pi";
  let mode = "offline-dry-run";
  let live = false;
  /** @type {"approve" | "reject" | "needs_review" | "error"} */
  let verdict = "needs_review";
  let schemaValid = true;
  let score = 0.0;
  let confidence = 1.0;
  let summary = `Offline dry-run cell output for cell=${cell} harness=${harness} (no OPENAI_API_KEY or gateway configured; live=false).`;
  /** @type {Array<{ severity: "info" | "warning" | "error", message: string, file?: string, line?: number, source_url?: string }>} */
  let findings = [
    {
      severity: "info",
      message: `Deterministic offline dry-run executed for cell=${cell}; live model evaluation skipped.`,
    },
  ];
  /** @type {any} */
  let output = { verdict: "needs_review", live: false, harness, summary, findings };
  /** @type {string[]} */
  let citations = [];
  let attempts = 0;
  let retries = 0;
  let preempted = false;
  /** @type {{ prompt_tokens?: number, completion_tokens?: number } | null} */
  let usage = null;
  /** @type {string | null} */
  let harnessCommand = null;
  /** @type {{ jsonl_path?: string, html_path?: string } | undefined} */
  let agentSession;

  if (harness !== "http" && !opts.gatewayUrl) {
    // Validate CLI harness command construction offline without leaking any secret.
    const spec = buildHarnessCommand({
      harness,
      prompt: basePrompt,
      model,
      gatewayUrl: "https://gateway.offline.invalid",
      token: "offline-dry-run-placeholder",
      thinking: opts.thinking,
      tools: opts.tools,
      clientName: opts.clientName,
      priorityClass: opts.priorityClass,
      readOnly: true,
    });
    harnessCommand = spec.command;
  }

  if (opts.gatewayUrl) {
    live = true;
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
      agentSession = discoverNativeAgentSession(piSessionDir);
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
    schemaValid = judged.schemaValid;
    score = judged.score;
    confidence = judged.confidence;
    summary = judged.summary;
    findings = judged.findings;
    output = judged.output;
    citations = judged.citations;
  }

  const complete = schemaValid && verdict !== "error";
  const finalTs = new Date().toISOString();

  const cellOutput = {
    schema_version: "foundry-agent-cell-output-v1",
    run_id: runId,
    cell,
    use_case: opts.useCase || "agent-cell",
    target: opts.target || "",
    verdict,
    summary,
    findings,
    complete,
    live,
    data_boundary: dataBoundary,
    score,
    confidence,
    model,
    mode,
    schema_valid: schemaValid,
    citations,
    observed_urls: observedUrls,
    ...(agentSession ? { agent_session: agentSession } : {}),
    timestamp: finalTs,
  };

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
      extra: {
        observed_urls: observedUrls,
        ...(searchTelemetry ? { search_telemetry: searchTelemetry } : {}),
      },
    });
  }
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
      complete,
      live,
      data_boundary: dataBoundary,
      schema_valid: schemaValid,
      score,
      confidence,
      attempts,
      retries,
      preempted,
      findings,
      output,
      citations,
      observed_urls: observedUrls,
      ...(agentSession ? { agent_session: agentSession } : {}),
    },
  });

  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `cell-${runId}-${safeCell}`,
    agent: {
      name: "foundry-agent-cell",
      version: "0.4.0",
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
        complete,
        live,
        data_boundary: dataBoundary,
        schema_valid: schemaValid,
        score,
        confidence,
        search_enabled: Boolean(opts.enableSearch && opts.ddgMcpUrl),
      },
    },
  };

  const cellsDir = path.join(opts.outDir, runId, "cells");
  fs.mkdirSync(cellsDir, { recursive: true });
  const receiptPath = path.join(cellsDir, `cell-${safeCell}.atif.json`);
  const outputPath = path.join(cellsDir, `cell-${safeCell}.output.json`);
  const body = `${JSON.stringify(atif, null, 2)}\n`;
  fs.writeFileSync(receiptPath, body);
  fs.writeFileSync(outputPath, `${JSON.stringify(cellOutput, null, 2)}\n`);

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
  return {
    atif,
    cellOutput,
    receipt: {
      status: "ok",
      verdict,
      score,
      confidence,
      complete,
      live,
      data_boundary: dataBoundary,
      schema_valid: schemaValid,
      attempts,
      retries,
      preempted,
      mode,
      summary,
      findings,
    },
    receiptPath,
    outputPath,
  };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const transport = String(env.INPUT_ARTIFACT_TRANSPORT ?? "").toLowerCase();
  const artifactBaseUrl = env.INPUT_ARTIFACT_URL || env.FOUNDRY_ARTIFACT_URL || "";
  const isOidcArtifact = (transport === "oidc-http" || transport === "oidc-pages") && Boolean(artifactBaseUrl);
  const dryRun = String(env.INPUT_DRY_RUN ?? "false").toLowerCase() === "true";
  const apiKey = dryRun ? "" : env.INPUT_OPENAI_API_KEY || env.INPUT_GATEWAY_TOKEN || env.OPENAI_API_KEY || "";
  const baseUrl = dryRun
    ? ""
    : env.INPUT_OPENAI_BASE_URL ||
      env.INPUT_GATEWAY_URL ||
      env.OPENAI_BASE_URL ||
      env.AI_GATEWAY_URL ||
      (apiKey ? "https://api.openai.com/v1" : "");

  const { receipt, receiptPath, outputPath } = await runAgentCell({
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
    clientName: env.INPUT_CLIENT_NAME || "",
    dataBoundary: env.INPUT_DATA_BOUNDARY || "public",
    requireLive: !dryRun && String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
    enableSearch: !dryRun && String(env.INPUT_ENABLE_SEARCH ?? "false").toLowerCase() === "true",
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
      `complete=${receipt.complete}`,
      `live=${receipt.live}`,
      `data_boundary=${receipt.data_boundary}`,
      `output_path=${outputPath}`,
      `receipt_path=${receiptPath}`,
      `attempts=${receipt.attempts}`,
      `retries=${receipt.retries}`,
      `preempted=${receipt.preempted}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  return { receipt, receiptPath, outputPath };
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
