import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";

export interface EvalModelSpec {
  id: string;
  slug: string;
  kind: "oracle" | "nop" | "gateway";
  protocol: "oracle" | "nop" | "openai-completions" | "openai-responses" | "anthropic-messages";
}

export interface EvalCallResult {
  model: string;
  text: string;
  toolCall?: { name: string; arguments: Record<string, unknown> };
  durationMs: number;
  backoffCount: number;
  backoffMs: number;
  inputTokens: number;
  outputTokens: number;
  httpStatus: number;
}

export interface EvalToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function slugifyModel(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}

export function resolveEvalModels(): EvalModelSpec[] {
  const raw = (process.env.EVAL_MODELS ?? "").trim();
  const ids = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : ["oracle", "nop"];

  return ids.map((id) => {
    if (id === "oracle") {
      return { id, slug: "oracle", kind: "oracle", protocol: "oracle" };
    }
    if (id === "nop") {
      return { id, slug: "nop", kind: "nop", protocol: "nop" };
    }
    let protocol: EvalModelSpec["protocol"] = "openai-completions";
    if (id.includes("/codex-subscription/")) {
      protocol = "openai-responses";
    } else if (id.includes("/anthropic-api/")) {
      protocol = "anthropic-messages";
    }
    return { id, slug: slugifyModel(id), kind: "gateway", protocol };
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const secs = Number.parseFloat(headerVal);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.round(secs * 1000), 60_000);
    }
  }
  return Math.min(1000 * 2 ** attempt, 30_000);
}

/**
 * Fetch wrapper implementing Foundry's B1 Harness Backoff Contract:
 * honors 503/429 + Retry-After with bounded backoff so unattended evals
 * pause cleanly when interactive traffic preempts a local GPU lane.
 */
export async function fetchWithBackoff(
  url: string,
  init: RequestInit,
  opts: { maxAttempts?: number; maxTotalBackoffMs?: number } = {}
): Promise<{ response: Response; backoffCount: number; backoffMs: number }> {
  const maxAttempts = opts.maxAttempts ?? 6;
  const maxTotalBackoffMs = opts.maxTotalBackoffMs ?? 120_000;
  let backoffCount = 0;
  let backoffMs = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await fetch(url, init);
    if (response.status !== 429 && response.status !== 503) {
      return { response, backoffCount, backoffMs };
    }
    if (attempt === maxAttempts - 1) {
      return { response, backoffCount, backoffMs };
    }
    const waitMs = parseRetryAfterMs(response.headers.get("retry-after"), attempt);
    if (backoffMs + waitMs > maxTotalBackoffMs) {
      return { response, backoffCount, backoffMs };
    }
    backoffCount += 1;
    backoffMs += waitMs;
    await sleep(waitMs);
  }
  throw new Error(`fetchWithBackoff exhausted attempts for ${url}`);
}

export interface EvalImageInput {
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  dataBase64: string;
}

/**
 * Call a model through Envoy AI Gateway (OpenAI Completions, OpenAI Responses,
 * or Anthropic Messages) with Client-Name: evals (x-vllm-priority: 10).
 */
export async function callGatewayModel(opts: {
  model: EvalModelSpec;
  prompt: string;
  system?: string;
  tool?: EvalToolDef;
  images?: EvalImageInput[];
  gatewayUrl?: string;
  gatewayToken?: string;
}): Promise<EvalCallResult> {
  const baseUrl = (opts.gatewayUrl ?? process.env.AI_GATEWAY_URL ?? "").replace(/\/$/, "");
  const token = opts.gatewayToken ?? process.env.AI_GATEWAY_TOKEN ?? "";
  if (!baseUrl) {
    throw new Error(
      `AI_GATEWAY_URL is required to run live model "${opts.model.id}" (or run with EVAL_MODELS=oracle,nop)`
    );
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Client-Name": "evals",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const started = Date.now();

  if (opts.model.protocol === "anthropic-messages") {
    const userContent = opts.images?.length
      ? [
          ...opts.images.map((img) => ({
            type: "image",
            source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 },
          })),
          { type: "text", text: opts.prompt },
        ]
      : opts.prompt;
    const body: Record<string, unknown> = {
      model: opts.model.id,
      max_tokens: 2048,
      ...(opts.system ? { system: opts.system } : {}),
      messages: [{ role: "user", content: userContent }],
      ...(opts.tool
        ? {
            tools: [
              {
                name: opts.tool.name,
                description: opts.tool.description,
                input_schema: opts.tool.parameters,
              },
            ],
            tool_choice: { type: "tool", name: opts.tool.name },
          }
        : {}),
    };
    const { response, backoffCount, backoffMs } = await fetchWithBackoff(
      `${baseUrl}/anthropic/v1/messages`,
      {
        method: "POST",
        headers: { ...headers, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(body),
      }
    );
    const json = (await response.json()) as Record<string, unknown>;
    const content = Array.isArray(json.content) ? (json.content as Array<Record<string, unknown>>) : [];
    const toolBlock = content.find((c) => c.type === "tool_use");
    const textBlock = content.find((c) => c.type === "text");
    const usage = (json.usage ?? {}) as Record<string, number>;
    return {
      model: opts.model.id,
      text: typeof textBlock?.text === "string" ? textBlock.text : "",
      toolCall: toolBlock
        ? {
            name: String(toolBlock.name ?? ""),
            arguments: (toolBlock.input as Record<string, unknown>) ?? {},
          }
        : undefined,
      durationMs: Date.now() - started,
      backoffCount,
      backoffMs,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      httpStatus: response.status,
    };
  }

  if (opts.model.protocol === "openai-responses") {
    const userContent = opts.images?.length
      ? [
          { type: "input_text", text: opts.prompt },
          ...opts.images.map((img) => ({
            type: "input_image",
            image_url: `data:${img.mediaType};base64,${img.dataBase64}`,
          })),
        ]
      : opts.prompt;
    const body: Record<string, unknown> = {
      model: opts.model.id,
      store: false,
      stream: true,
      ...(opts.system ? { instructions: opts.system } : {}),
      input: [{ role: "user", content: userContent }],
      ...(opts.tool
        ? {
            tools: [
              {
                type: "function",
                name: opts.tool.name,
                description: opts.tool.description,
                parameters: opts.tool.parameters,
              },
            ],
          }
        : {}),
    };
    const { response, backoffCount, backoffMs } = await fetchWithBackoff(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const rawBody = await response.text();
    let json: Record<string, unknown> = {};
    let streamedText = "";
    if (rawBody.trimStart().startsWith("{")) {
      json = JSON.parse(rawBody) as Record<string, unknown>;
    } else {
      for (const line of rawBody.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        try {
          const ev = JSON.parse(dataStr) as Record<string, unknown>;
          if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
            streamedText += ev.delta;
          } else if (ev.type === "response.completed" && ev.response && typeof ev.response === "object") {
            json = ev.response as Record<string, unknown>;
          }
        } catch {
          // ignore non-JSON SSE keepalives
        }
      }
    }
    const output = Array.isArray(json.output) ? (json.output as Array<Record<string, unknown>>) : [];
    const fnCall = output.find((o) => o.type === "function_call");
    const msg = output.find((o) => o.type === "message");
    let text = streamedText || (typeof json.output_text === "string" ? json.output_text : "");
    if (!text && Array.isArray(msg?.content)) {
      const first = (msg.content as Array<Record<string, unknown>>).find((c) => typeof c.text === "string");
      text = typeof first?.text === "string" ? first.text : "";
    }
    let parsedArgs: Record<string, unknown> | undefined;
    if (fnCall && typeof fnCall.arguments === "string") {
      try {
        parsedArgs = JSON.parse(fnCall.arguments) as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
    }
    const usage = (json.usage ?? {}) as Record<string, number>;
    return {
      model: opts.model.id,
      text,
      toolCall: fnCall ? { name: String(fnCall.name ?? ""), arguments: parsedArgs ?? {} } : undefined,
      durationMs: Date.now() - started,
      backoffCount,
      backoffMs,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      httpStatus: response.status,
    };
  }

  // Default: OpenAI Chat Completions (/v1/chat/completions)
  const chatUserContent = opts.images?.length
    ? [
        { type: "text", text: opts.prompt },
        ...opts.images.map((img) => ({
          type: "image_url",
          image_url: { url: `data:${img.mediaType};base64,${img.dataBase64}` },
        })),
      ]
    : opts.prompt;
  const body: Record<string, unknown> = {
    model: opts.model.id,
    temperature: 0,
    messages: [
      ...(opts.system ? [{ role: "system", content: opts.system }] : []),
      { role: "user", content: chatUserContent },
    ],
    ...(opts.tool
      ? {
          tools: [
            {
              type: "function",
              function: {
                name: opts.tool.name,
                description: opts.tool.description,
                parameters: opts.tool.parameters,
              },
            },
          ],
          tool_choice: { type: "function", function: { name: opts.tool.name } },
        }
      : {}),
  };
  const { response, backoffCount, backoffMs } = await fetchWithBackoff(
    `${baseUrl}/v1/chat/completions`,
    { method: "POST", headers, body: JSON.stringify(body) }
  );
  const json = (await response.json()) as Record<string, unknown>;
  const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
  const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
  const toolCalls = Array.isArray(message.tool_calls)
    ? (message.tool_calls as Array<Record<string, unknown>>)
    : [];
  let toolCall: EvalCallResult["toolCall"];
  if (toolCalls[0]) {
    const fn = (toolCalls[0].function ?? {}) as Record<string, unknown>;
    let args: Record<string, unknown> = {};
    if (typeof fn.arguments === "string") {
      try {
        args = JSON.parse(fn.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
    }
    toolCall = { name: String(fn.name ?? ""), arguments: args };
  }
  const usage = (json.usage ?? {}) as Record<string, number>;
  return {
    model: opts.model.id,
    text: typeof message.content === "string" ? message.content : "",
    toolCall,
    durationMs: Date.now() - started,
    backoffCount,
    backoffMs,
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    httpStatus: response.status,
  };
}

/**
 * Build and strictly validate an ATIF-v1.8 trajectory for an eval test run.
 */
export function buildValidatedAtif(opts: {
  sessionId: string;
  benchmark: string;
  model: EvalModelSpec;
  prompt: string;
  result: EvalCallResult;
  passed: boolean;
  oracleNotes: string;
}): Record<string, unknown> {
  const now = new Date().toISOString();
  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: opts.sessionId,
    agent: {
      name: "foundry-playwright-eval",
      version: "0.1.0",
      model_name: opts.model.id,
    },
    steps: [
      {
        step_id: 1,
        timestamp: now,
        source: "user",
        message: opts.prompt,
      },
      {
        step_id: 2,
        timestamp: now,
        source: "agent",
        message: opts.result.toolCall
          ? `Invoked ${opts.result.toolCall.name}`
          : opts.result.text.slice(0, 240) || "(empty response)",
        model_name: opts.model.id,
        ...(opts.result.toolCall
          ? {
              tool_calls: [
                {
                  tool_call_id: "call-1",
                  function_name: opts.result.toolCall.name,
                  arguments: opts.result.toolCall.arguments,
                },
              ],
            }
          : {}),
        metrics: {
          prompt_tokens: opts.result.inputTokens,
          completion_tokens: opts.result.outputTokens,
        },
      },
      {
        step_id: 3,
        timestamp: now,
        source: "system",
        message: `Oracle ${opts.passed ? "PASS" : "FAIL"} (${opts.benchmark}): ${opts.oracleNotes}`,
      },
    ],
    final_metrics: {
      total_prompt_tokens: opts.result.inputTokens,
      total_completion_tokens: opts.result.outputTokens,
      total_cost_usd: 0,
      total_steps: 3,
    },
    extra: {
      benchmark: opts.benchmark,
      model_kind: opts.model.kind,
      protocol: opts.model.protocol,
      duration_ms: opts.result.durationMs,
      backoff_count: opts.result.backoffCount,
      backoff_ms: opts.result.backoffMs,
      oracle_passed: opts.passed,
    },
  };

  const errors = validateAtifLeaf(atif);
  if (errors.length > 0) {
    throw new Error(`Invalid ATIF-v1.8 emitted by ${opts.benchmark}: ${errors.join("; ")}`);
  }
  return atif;
}
