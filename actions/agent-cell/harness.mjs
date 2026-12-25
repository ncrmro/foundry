// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const HARNESSES = /** @type {const} */ (["http", "pi", "claude", "codex", "agy"]);
export const CLI_HARNESSES = /** @type {const} */ (["pi", "claude", "codex", "agy"]);
export const DEFAULT_HARNESS = "http";

const CLAUDE_BUILTINS = /** @type {Record<string, string>} */ ({
  read: "Read",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  grep: "Grep",
  find: "Glob",
  ls: "Glob",
});
const WRITE_TOOLS = new Set(["bash", "edit", "write"]);
const CLAUDE_EFFORT = new Set(["low", "medium", "high", "xhigh", "max"]);
const AGY_EFFORT = CLAUDE_EFFORT;
const CODEX_EFFORT = new Set(["minimal", "low", "medium", "high", "xhigh"]);

export const STRIPPED_ENV = [
  "IMPLEMENT_TOKEN",
  "REVIEW_TOKEN",
  "TRIAGE_TOKEN",
  "VEGA_TOKEN",
  "DRAGO_TOKEN",
  "LUCE_TOKEN",
  "IMPLEMENT_AUDIENCE",
  "REVIEW_AUDIENCE",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "FORGEJO_TOKEN",
  "GITHUB_TOKEN",
  "GITEA_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "LOCAL_OPENAI_API_KEY",
  "DELEGATED_OPENAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "S3_ACCESS_KEY",
  "S3_SECRET_KEY",
];

/**
 * @param {string | undefined | null} raw
 * @returns {"http" | "pi" | "claude" | "codex" | "agy"}
 */
export function normalizeHarness(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return DEFAULT_HARNESS;
  if (!HARNESSES.includes(/** @type {any} */ (value))) {
    throw new Error(`Unknown agent harness ${JSON.stringify(String(raw))}; expected one of ${HARNESSES.join(", ")}`);
  }
  return /** @type {"http" | "pi" | "claude" | "codex" | "agy"} */ (value);
}

/**
 * @param {string | string[] | undefined | null} raw
 * @returns {null | "none" | string[]}
 */
export function parseTools(raw) {
  if (raw === "none") return "none";
  if (Array.isArray(raw)) return raw.map((t) => String(t).trim()).filter(Boolean);
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value === "none") return "none";
  return value.split(",").map((tool) => tool.trim()).filter(Boolean);
}

/** @param {string[]} tools */
export function claudeTools(tools) {
  /** @type {string[]} */
  const builtins = [];
  /** @type {string[]} */
  const allowed = [];
  for (const tool of tools) {
    const mapped = CLAUDE_BUILTINS[tool];
    if (mapped) {
      if (!builtins.includes(mapped)) builtins.push(mapped);
      if (!allowed.includes(mapped)) allowed.push(mapped);
    } else {
      const name = tool.replace(/^(mcp__[A-Za-z0-9_-]+?)__\*$/, "$1");
      if (!allowed.includes(name)) allowed.push(name);
    }
  }
  return { builtins, allowed };
}

/** @param {string} value */
const toml = (value) => JSON.stringify(String(value));

/** @param {Record<string, string>} object */
export function tomlInlineTable(object) {
  return `{${Object.entries(object).map(([key, value]) => `${toml(key)} = ${toml(value)}`).join(", ")}}`;
}

/** @param {Record<string, string>} headers */
export function claudeCustomHeaders(headers) {
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join("\n");
}

/**
 * Build a pure CLI harness invocation spec `{ command, args, env, stdin?, lastMessageFile?, readOnly }`.
 * Credentials are passed ONLY through `env`, never `args`.
 * @param {{
 *   harness: string,
 *   prompt: string,
 *   model: string,
 *   gatewayUrl?: string,
 *   token?: string,
 *   api?: string,
 *   thinking?: string,
 *   tools?: string | string[] | null,
 *   readOnly?: boolean,
 *   clientName?: string,
 *   priorityClass?: string,
 *   provider?: string,
 *   sessionFile?: string,
 *   lastMessageFile?: string,
 *   claudeConfigDir?: string,
 * }} options
 * @returns {{ command: string, args: string[], env: Record<string, string>, stdin?: string, lastMessageFile?: string, readOnly: boolean }}
 */
export function buildHarnessCommand(options) {
  const harness = normalizeHarness(options.harness);
  if (harness === "http") {
    throw new Error("buildHarnessCommand is only for CLI harnesses (pi, claude, codex, agy).");
  }
  const prompt = options.prompt;
  const model = String(options.model ?? "").trim();
  const thinking = String(options.thinking ?? "").trim();
  const tools = parseTools(options.tools);
  const readOnly =
    typeof options.readOnly === "boolean"
      ? options.readOnly
      : tools === "none" || (Array.isArray(tools) && !tools.some((t) => WRITE_TOOLS.has(t)));

  if (typeof prompt !== "string" || !prompt) throw new Error("A prompt is required");
  if (!model) throw new Error("A model is required");

  const gateway = String(options.gatewayUrl ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");
  const token = String(options.token ?? "");
  if (harness !== "pi") {
    if (!gateway) throw new Error(`Harness ${harness} requires gatewayUrl`);
    if (!token) throw new Error(`Harness ${harness} requires a non-empty gateway token`);
  }

  /** @type {Record<string, string>} */
  const headers = {
    "x-ai-eg-model": model,
    "Client-Name": options.clientName || "forgejo-actions",
    ...(options.priorityClass ? { "X-Keystone-Priority": options.priorityClass } : {}),
  };

  if (harness === "pi") {
    const args = ["--offline", "--approve", "--print", "--mode", "json"];
    if (options.sessionFile) args.push("--session", options.sessionFile);
    args.push("--no-extensions");
    if (tools === "none") args.push("--no-mcp", "--no-builtin-tools");
    else if (Array.isArray(tools)) args.push("--extension", "builtin:mcp", "--tools", tools.join(","));
    else args.push("--extension", "builtin:mcp");
    args.push("--provider", options.provider || "ai-gateway", "--model", model);
    if (thinking) args.push("--thinking", thinking);
    args.push(prompt);
    /** @type {Record<string, string>} */
    const env = {};
    if (gateway) env.AI_GATEWAY_URL = gateway;
    if (token) env.AI_GATEWAY_BEARER_TOKEN = token;
    return { command: "pi", args, env, readOnly };
  }

  if (harness === "claude") {
    if (options.api && options.api !== "anthropic-messages") {
      throw new Error(`Harness claude requires an anthropic-messages model, got ${model} (${options.api})`);
    }
    const args = [
      "-p",
      "--model",
      model,
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
    ];
    if (CLAUDE_EFFORT.has(thinking)) args.push("--effort", thinking);
    if (tools === "none") args.push("--tools", "");
    else if (Array.isArray(tools)) {
      const mapped = claudeTools(tools);
      args.push("--tools", mapped.builtins.join(","), "--allowedTools", mapped.allowed.join(","));
    } else if (readOnly) {
      args.push("--tools", "Read,Grep,Glob");
    }
    args.push("--strict-mcp-config");
    /** @type {Record<string, string>} */
    const env = {
      ANTHROPIC_BASE_URL: `${gateway}/anthropic`,
      ANTHROPIC_AUTH_TOKEN: token,
      ANTHROPIC_CUSTOM_HEADERS: claudeCustomHeaders(headers),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    if (options.claudeConfigDir) env.CLAUDE_CONFIG_DIR = options.claudeConfigDir;
    return { command: "claude", args, stdin: prompt, env, readOnly };
  }

  if (harness === "codex") {
    if (tools === "none") {
      throw new Error("Harness codex cannot enforce tools=none; use pi or claude");
    }
    if (options.api && options.api !== "openai-responses") {
      throw new Error(`Harness codex requires an openai-responses model, got ${model} (${options.api})`);
    }
    const lastMessageFile = options.lastMessageFile || path.join(os.tmpdir(), `foundry-codex-${Date.now()}.txt`);
    const provider = "model_providers.ai-gateway";
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-o",
      lastMessageFile,
      "--model",
      model,
      "-c",
      `model_provider=${toml("ai-gateway")}`,
      "-c",
      `${provider}.name=${toml("ai-gateway")}`,
      "-c",
      `${provider}.base_url=${toml(`${gateway}/v1`)}`,
      "-c",
      `${provider}.wire_api=${toml("responses")}`,
      "-c",
      `${provider}.env_key=${toml("AI_GATEWAY_BEARER_TOKEN")}`,
      "-c",
      `${provider}.http_headers=${tomlInlineTable(headers)}`,
    ];
    if (CODEX_EFFORT.has(thinking)) args.push("-c", `model_reasoning_effort=${toml(thinking)}`);
    args.push("--sandbox", readOnly ? "read-only" : "workspace-write");
    args.push(prompt);
    return { command: "codex", args, env: { AI_GATEWAY_BEARER_TOKEN: token }, lastMessageFile, readOnly };
  }

  // agy
  if (tools === "none") {
    throw new Error("Harness agy cannot enforce tools=none; use pi or claude");
  }
  const args = [`-p=${prompt}`, "--output-format", "json", "--model", model];
  if (AGY_EFFORT.has(thinking)) args.push("--effort", thinking);
  args.push(readOnly ? "--sandbox" : "--dangerously-skip-permissions");
  return { command: "agy", args, env: { AI_GATEWAY_URL: gateway, AI_GATEWAY_BEARER_TOKEN: token }, readOnly };
}

/** @param {string} text */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** @param {string} text */
function jsonLines(text) {
  return String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"))
    .map(parseJson)
    .filter(Boolean);
}

/**
 * @param {any} value
 * @returns {string}
 */
function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("");
  if (value && typeof value === "object") {
    if (value.type && value.type !== "text" && value.type !== "output_text") return "";
    return textOf(value.text ?? value.content);
  }
  return "";
}

/**
 * Extract final assistant text from CLI harness stdout / lastMessage.
 * @param {string} harness
 * @param {{ stdout?: string, lastMessage?: string }} output
 */
export function extractHarnessResponse(harness, { stdout = "", lastMessage = "" } = {}) {
  const name = normalizeHarness(harness);
  const raw = String(stdout || "");
  if (name === "pi") {
    const events = jsonLines(raw);
    for (const event of [...events].reverse()) {
      const msg = event?.message ?? event;
      if (msg?.role === "assistant") {
        const text = textOf(msg.content ?? msg.text);
        if (text.trim()) return text.trim();
      }
    }
    return raw.trim();
  }
  if (name === "claude") {
    const parsed = parseJson(raw.trim());
    const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : jsonLines(raw);
    const result =
      events.filter((event) => event && event.type === "result").at(-1) ??
      (parsed && !Array.isArray(parsed) ? parsed : undefined);
    if (result) {
      if (result.is_error) throw new Error(`claude reported an error: ${result.subtype || "error"}`);
      if (typeof result.result === "string") return result.result.trim();
    }
    return raw.trim();
  }
  if (name === "codex") {
    if (String(lastMessage || "").trim()) return String(lastMessage).trim();
    let text = "";
    for (const event of jsonLines(raw)) {
      const item = event.item ?? event.msg;
      if (item?.type === "agent_message") text = textOf(item.text ?? item.message) || text;
    }
    return text.trim();
  }
  // agy
  const parsed = parseJson(raw.trim());
  const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : jsonLines(raw);
  for (const event of [...events].reverse()) {
    if (!event || typeof event !== "object") continue;
    if (event.is_error || event.error) {
      throw new Error(`agy reported an error: ${textOf(event.error) || event.subtype || "error"}`);
    }
    const text = textOf(event.result ?? event.response ?? event.text ?? event.output ?? event.message ?? event.content);
    if (text.trim()) return text.trim();
  }
  return events.length ? "" : raw.trim();
}

/**
 * Strip sensitive job credentials from a base environment object.
 * @param {NodeJS.ProcessEnv} baseEnv
 */
export function buildStrippedEnv(baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const clean = {};
  const blocked = new Set(STRIPPED_ENV);
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== "string") continue;
    if (blocked.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Execute a CLI harness synchronously with credential-stripped env and fail-closed error handling.
 * @param {Parameters<typeof buildHarnessCommand>[0] & { cwd?: string, timeoutMs?: number, baseEnv?: NodeJS.ProcessEnv, spawnImpl?: typeof spawnSync }} options
 */
export function runCliHarness(options) {
  const spec = buildHarnessCommand(options);
  const spawnImpl = options.spawnImpl ?? spawnSync;
  const env = { ...buildStrippedEnv(options.baseEnv ?? process.env), ...spec.env };
  const result = spawnImpl(spec.command, spec.args, {
    cwd: options.cwd || process.cwd(),
    env,
    input: spec.stdin,
    encoding: "utf8",
    timeout: Math.max(1000, Number(options.timeoutMs) || 120_000),
  });
  if (result.error) {
    throw new Error(`Failed to launch harness '${spec.command}': ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `Harness '${spec.command}' exited with code ${result.status}: ${String(result.stderr || result.stdout || "").slice(0, 400)}`,
    );
  }
  let lastMessage = "";
  if (spec.lastMessageFile && fs.existsSync(spec.lastMessageFile)) {
    lastMessage = fs.readFileSync(spec.lastMessageFile, "utf8");
    try {
      fs.rmSync(spec.lastMessageFile, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
  const content = extractHarnessResponse(options.harness, {
    stdout: String(result.stdout || ""),
    lastMessage,
  });
  return { content, command: spec.command, args: spec.args, readOnly: spec.readOnly };
}
