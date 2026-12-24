// @ts-check
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { sanitizeCellId } from "../../agent-cell/index.mjs";
import { validateScopedKey } from "../../s3-raw-artifact/index.mjs";

const VALID_TRANSPORTS = new Set(["auto", "oidc-http", "oidc-pages", "s3-raw", "shared-disk"]);

/**
 * Validate map-reduce inputs and compute caller-scoped transport & artifact prefix.
 * @param {{ itemsRaw: string, repository?: string, runId?: string, transport?: string, s3PrefixOverride?: string, artifactUrl?: string, hasS3Creds?: boolean }} opts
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
  };
}

/** @param {NodeJS.ProcessEnv} [env] */
export function runCli(env = process.env) {
  const hasS3Creds = Boolean(env.INPUT_S3_ENDPOINT && env.INPUT_S3_ACCESS_KEY && env.INPUT_S3_SECRET_KEY);
  const plan = planMapReduce({
    itemsRaw: env.INPUT_ITEMS ?? "",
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
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  console.log(`OK: Planned ${plan.items.length} cells (run_id=${plan.runId}, transport=${plan.transport}, s3_prefix=${plan.s3Prefix})`);
  return plan;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
