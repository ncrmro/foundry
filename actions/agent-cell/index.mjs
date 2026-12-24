// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintForgejoOidcToken, presignS3Url, putOidcArtifact, putRawArtifact } from "../s3-raw-artifact/index.mjs";

/** @param {string} raw */
export const sanitizeCellId = (raw) => String(raw).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "cell";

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
    // Standard OPENAI_API_KEY if supplied; otherwise transparently mint a fresh OIDC JWT per attempt
    // so long 429/503 preemption backoffs never fail with an expired short-lived JWT.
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
 * Execute one agent cell, persist its receipt locally, and upload via OIDC or S3 when configured.
 * @param {{ cell: string, useCase: string, target?: string, prompt?: string, model?: string, priorityClass?: string, clientName?: string, requireLive?: boolean, gatewayUrl?: string, gatewayToken?: string, gatewayOidcAudience?: string, runId: string, outDir: string, putUrl?: string, oidcArtifact?: { mode: "oidc-http" | "oidc-pages", baseUrl: string, key: string, allowedPrefix: string, audience?: string, jwt?: string }, s3?: { endpoint: string, bucket: string, region: string, accessKey: string, secretKey: string, key: string, allowedPrefix: string }, maxRetries?: number, baseDelayMs?: number, timeoutMs?: number, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function runAgentCell(opts) {
  const cell = String(opts.cell ?? "").trim();
  if (!cell) throw new Error("cell is required.");
  const runId = sanitizeCellId(opts.runId || "local-run");
  const model = opts.model || "model-a";
  const prompt = opts.prompt
    ? `Assigned cell: ${cell}\n\n${opts.prompt}`
    : `Evaluate "${opts.target || "target"}" for use case "${opts.useCase}" as cell "${cell}".`;

  if (opts.requireLive && !opts.gatewayUrl) {
    throw new Error("require_live=true but no gateway_url / AI_GATEWAY_URL is configured.");
  }

  let mode = "offline-dry-run";
  let status = "ok";
  let verdict = "DRY_RUN";
  let summary = `Offline dry-run receipt for cell=${cell} (no gateway_url configured).`;
  let attempts = 0;
  let retries = 0;
  let preempted = false;
  let usage = null;

  if (opts.gatewayUrl) {
    mode = "live-gateway";
    const gw = await callGatewayWithRetry({
      gatewayUrl: opts.gatewayUrl,
      token: opts.gatewayToken,
      oidcAudience: opts.gatewayOidcAudience,
      model,
      prompt,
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
    summary = gw.content;
    if (!summary) {
      throw new Error(`AI Gateway returned empty content for cell="${cell}".`);
    }
    verdict = /\bREJECT\b/i.test(summary) ? "REJECT" : "APPROVE";
  }

  const receipt = {
    schema_version: "foundry-cell-receipt-v1",
    run_id: runId,
    cell,
    use_case: opts.useCase || "agent-cell",
    target: opts.target || "",
    mode,
    status,
    verdict,
    model,
    attempts,
    retries,
    preempted,
    usage,
    summary,
    timestamp: new Date().toISOString(),
  };

  const cellsDir = path.join(opts.outDir, runId, "cells");
  fs.mkdirSync(cellsDir, { recursive: true });
  const receiptPath = path.join(cellsDir, `cell-${sanitizeCellId(cell)}.json`);
  const body = `${JSON.stringify(receipt, null, 2)}\n`;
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
  return { receipt, receiptPath };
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
    priorityClass: env.INPUT_PRIORITY_CLASS || "actions-medium",
    clientName: env.INPUT_CLIENT_NAME || "",
    requireLive: String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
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
    maxRetries: Number(env.INPUT_MAX_RETRIES) || 4,
    baseDelayMs: Number(env.INPUT_BASE_DELAY_MS) || 15_000,
    timeoutMs: Number(env.INPUT_TIMEOUT_MS) || 120_000,
  });

  if (env.GITHUB_OUTPUT) {
    const out = [
      `status=${receipt.status}`,
      `verdict=${receipt.verdict}`,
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
