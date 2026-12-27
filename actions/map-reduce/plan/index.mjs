// @ts-check
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeDataBoundary, runPiCell, sanitizeCellId } from "../../agent-cell/index.mjs";
import { validateScopedKey } from "../../s3-raw-artifact/index.mjs";

const VALID_TRANSPORTS = new Set(["auto", "oidc-http", "oidc-pages", "s3-raw", "shared-disk"]);

/**
 * Extract a bounded, deduplicated list of non-empty cell IDs from planner model output.
 * Accepts a raw JSON array, a fenced JSON array, or an object with `items` / `areas` / `subquestions`.
 * @param {string} raw
 * @param {number} [maxItems]
 * @returns {string[]}
 */
export function parsePlannedItems(raw, maxItems = 6) {
  const cap = Math.max(1, Math.min(24, Number(maxItems) || 6));
  const trimmed = String(raw ?? "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start === -1 || end <= start) {
      throw new Error("Planner output did not contain a valid JSON array of areas.");
    }
    parsed = JSON.parse(candidate.slice(start, end + 1));
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? /** @type {any} */ (parsed).items ?? /** @type {any} */ (parsed).areas ?? /** @type {any} */ (parsed).subquestions
      : null;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("Planner output must contain a non-empty list of areas.");
  }
  /** @type {string[]} */
  const items = [];
  const seen = new Set();
  for (const entry of list) {
    const rawVal =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? String(/** @type {any} */ (entry).id ?? /** @type {any} */ (entry).area ?? /** @type {any} */ (entry).name ?? "")
          : "";
    const val = rawVal.trim();
    if (!val) continue;
    const safe = sanitizeCellId(val);
    if (seen.has(safe)) continue;
    seen.add(safe);
    items.push(val);
    if (items.length >= cap) break;
  }
  if (items.length === 0) {
    throw new Error("Planner produced no usable non-empty area identifiers.");
  }
  return items;
}

/**
 * Clamp and validate max_parallel concurrency cap for matrix execution.
 * @param {number | string | undefined} raw
 * @returns {number}
 */
export function normalizeMaxParallel(raw) {
  const str = String(raw ?? "").trim();
  if (!str) return 4;
  const n = Number(str);
  if (!Number.isInteger(n) || n < 1 || n > 16) {
    throw new Error(`max_parallel must be an integer between 1 and 16 (got "${raw}").`);
  }
  return n;
}

/**
 * Validate map-reduce inputs and compute caller-scoped transport & artifact prefix.
 * @param {{ itemsRaw: string, repository?: string, runId?: string, transport?: string, s3PrefixOverride?: string, artifactUrl?: string, hasS3Creds?: boolean, maxParallel?: number | string, dataBoundary?: string }} opts
 */
export function planMapReduce(opts) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(opts.itemsRaw || "[]");
  } catch {
    throw new Error("items must be a valid JSON array of non-empty strings.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("items must be a non-empty JSON array (USC-0017 B1 guard).");
  }
  /** @type {string[]} */
  const items = [];
  const seen = new Set();
  for (const entry of parsed) {
    const val = typeof entry === "string" ? entry.trim() : "";
    if (!val) throw new Error("Every item in items must be a non-empty string.");
    const safe = sanitizeCellId(val);
    if (seen.has(safe)) throw new Error(`Duplicate item after sanitization: "${val}".`);
    seen.add(safe);
    items.push(val);
  }

  const maxParallel = normalizeMaxParallel(opts.maxParallel);
  const dataBoundary = normalizeDataBoundary(opts.dataBoundary);

  const requested = String(opts.transport || "auto").toLowerCase();
  if (!VALID_TRANSPORTS.has(requested)) {
    throw new Error(`Unsupported artifact_transport "${requested}" (expected auto, oidc-http, oidc-pages, s3-raw, or shared-disk).`);
  }
  if ((requested === "oidc-http" || requested === "oidc-pages") && !opts.artifactUrl) {
    throw new Error(`artifact_transport=${requested} requires artifact_url (or FOUNDRY_ARTIFACT_URL).`);
  }
  if (requested === "s3-raw" && !opts.hasS3Creds) {
    throw new Error("artifact_transport=s3-raw requires s3_endpoint, s3_access_key, and s3_secret_key.");
  }
  const transport =
    requested === "auto"
      ? opts.artifactUrl
        ? "oidc-pages"
        : opts.hasS3Creds
          ? "s3-raw"
          : "shared-disk"
      : requested;

  const repoSlug = (opts.repository || "local/foundry")
    .split("/")
    .map((s) => sanitizeCellId(s))
    .filter(Boolean)
    .join("/");
  const runId = sanitizeCellId(opts.runId || `run-${Date.now()}`);
  const repoScope = `runs/${repoSlug}/`;
  const defaultPrefix = `runs/${repoSlug}/${runId}`;
  const s3Prefix = opts.s3PrefixOverride
    ? validateScopedKey(opts.s3PrefixOverride.replace(/\/+$/, ""), repoScope)
    : validateScopedKey(defaultPrefix, repoScope);

  return {
    items,
    itemsJson: JSON.stringify(items),
    runId,
    transport,
    s3Prefix,
    maxParallel,
    dataBoundary,
  };
}

/**
 * Resolve map items either from an explicit `itemsRaw` JSON array or by running a planner agent
 * via `pi` CLI when `planPrompt` is provided with empty `itemsRaw`.
 * @param {{ itemsRaw?: string, planPrompt?: string, useCase?: string, target?: string, maxItems?: number, maxParallel?: number | string, dataBoundary?: string, model?: string, piThinking?: string, piBin?: string, timeoutMs?: number, clientName?: string, requireLive?: boolean, gatewayUrl?: string, gatewayToken?: string, gatewayOidcAudience?: string, repository?: string, runId?: string, transport?: string, s3PrefixOverride?: string, artifactUrl?: string, hasS3Creds?: boolean, fetchImpl?: typeof fetch }} opts
 * @param {typeof runPiCell} [runCell]
 */
export async function resolveMapReducePlan(opts, runCell = runPiCell) {
  let itemsRaw = String(opts.itemsRaw ?? "").trim();
  const planPrompt = String(opts.planPrompt ?? "").trim();
  let plannedBy = "static";

  if (!itemsRaw && planPrompt) {
    const maxItems = Math.max(1, Math.min(24, Number(opts.maxItems) || 6));
    if (opts.requireLive && !opts.gatewayUrl) {
      throw new Error("require_live=true with plan_prompt requires OPENAI_BASE_URL / OPENAI_API_KEY / AI_GATEWAY_URL.");
    }
    if (!opts.gatewayUrl) {
      plannedBy = "offline-dry-run";
      const count = Math.min(3, maxItems);
      itemsRaw = JSON.stringify(Array.from({ length: count }, (_, i) => `area-${i + 1}`));
    } else {
      const model = opts.model || "model-a";
      const fullPrompt = [
        `Decompose this ${opts.useCase || "map-reduce"} task into between 2 and ${maxItems} distinct, non-overlapping research/exploration area slugs (lowercase kebab-case identifiers).`,
        opts.target ? `Target: ${opts.target}` : "",
        `Instructions: ${planPrompt}`,
        `Respond ONLY with a JSON array of unique kebab-case strings, e.g. ["market-landscape","technical-risks","unit-economics"].`,
      ]
        .filter(Boolean)
        .join("\n\n");

      const res = await runCell({
        timeoutMs: opts.timeoutMs ?? 600_000,
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        oidcAudience: opts.gatewayOidcAudience,
        model,
        prompt: fullPrompt,
        clientName: opts.clientName,
        piTools: "none",
        piThinking: opts.piThinking || "low",
        piBin: opts.piBin,
        fetchImpl: opts.fetchImpl,
      });
      plannedBy = "live-pi";
      itemsRaw = JSON.stringify(parsePlannedItems(res.content, maxItems));
    }
  }

  const plan = planMapReduce({
    itemsRaw,
    repository: opts.repository,
    runId: opts.runId,
    transport: opts.transport,
    s3PrefixOverride: opts.s3PrefixOverride,
    artifactUrl: opts.artifactUrl,
    hasS3Creds: opts.hasS3Creds,
    maxParallel: opts.maxParallel,
    dataBoundary: opts.dataBoundary,
  });
  return { ...plan, plannedBy };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const dryRun = String(env.INPUT_DRY_RUN ?? "false").toLowerCase() === "true";
  const hasS3Creds = Boolean(env.INPUT_S3_ENDPOINT && env.INPUT_S3_ACCESS_KEY && env.INPUT_S3_SECRET_KEY);
  const apiKey = dryRun ? "" : env.INPUT_OPENAI_API_KEY || env.INPUT_GATEWAY_TOKEN || env.OPENAI_API_KEY || "";
  const baseUrl = dryRun
    ? ""
    : env.INPUT_OPENAI_BASE_URL ||
      env.INPUT_GATEWAY_URL ||
      env.OPENAI_BASE_URL ||
      env.AI_GATEWAY_URL ||
      (apiKey ? "https://api.openai.com/v1" : "");

  const plan = await resolveMapReducePlan({
    itemsRaw: env.INPUT_ITEMS ?? "",
    planPrompt: env.INPUT_PLAN_PROMPT || "",
    useCase: env.INPUT_USE_CASE || "map-reduce",
    target: env.INPUT_TARGET || "",
    maxItems: Number(env.INPUT_MAX_ITEMS) || 6,
    maxParallel: env.INPUT_MAX_PARALLEL || "4",
    dataBoundary: env.INPUT_DATA_BOUNDARY || "public",
    model: env.INPUT_MODEL || "model-a",
    piThinking: env.INPUT_PI_THINKING || "low",
    piBin: env.INPUT_PI_BIN || "pi",
    clientName: env.INPUT_CLIENT_NAME || "",
    requireLive: !dryRun && String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
    gatewayUrl: baseUrl,
    gatewayToken: apiKey,
    gatewayOidcAudience: env.INPUT_GATEWAY_OIDC_AUDIENCE || "",
    repository: env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY || "local/foundry",
    runId: env.INPUT_RUN_ID || env.GITHUB_RUN_ID || "local-run",
    transport: env.INPUT_ARTIFACT_TRANSPORT || "auto",
    s3PrefixOverride: env.INPUT_S3_PREFIX || "",
    artifactUrl: env.INPUT_ARTIFACT_URL || env.FOUNDRY_ARTIFACT_URL || "",
    hasS3Creds,
  });

  if (env.GITHUB_OUTPUT) {
    const out = [
      `items_json=${plan.itemsJson}`,
      `run_id=${plan.runId}`,
      `transport=${plan.transport}`,
      `s3_prefix=${plan.s3Prefix}`,
      `max_parallel=${plan.maxParallel}`,
      `data_boundary=${plan.dataBoundary}`,
      `planned_by=${plan.plannedBy}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  console.log(`OK: Planned ${plan.items.length} cells (planned_by=${plan.plannedBy}, max_parallel=${plan.maxParallel}, data_boundary=${plan.dataBoundary}, run_id=${plan.runId}, transport=${plan.transport}, s3_prefix=${plan.s3Prefix})`);
  return plan;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
