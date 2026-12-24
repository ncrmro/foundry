// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeCellId } from "../../agent-cell/index.mjs";
import { getOidcArtifact, getRawArtifact, presignS3Url, putOidcArtifact, putRawArtifact } from "../../s3-raw-artifact/index.mjs";

/**
 * Validate one cell receipt against expected run_id and cell identity.
 * @param {any} receipt
 * @param {string} expectedRunId
 * @param {string} expectedCell
 */
export function validateCellReceipt(receipt, expectedRunId, expectedCell) {
  if (!receipt || typeof receipt !== "object") {
    throw new Error(`Cell "${expectedCell}" receipt is not a JSON object.`);
  }
  if (receipt.schema_version !== "foundry-cell-receipt-v1") {
    throw new Error(`Cell "${expectedCell}" receipt has invalid schema_version "${receipt.schema_version}".`);
  }
  if (receipt.run_id !== expectedRunId) {
    throw new Error(`Cell "${expectedCell}" receipt run_id mismatch: got "${receipt.run_id}", expected "${expectedRunId}".`);
  }
  if (receipt.cell !== expectedCell) {
    throw new Error(`Cell "${expectedCell}" receipt identity mismatch: got "${receipt.cell}".`);
  }
  if (receipt.status !== "ok") {
    throw new Error(`Cell "${expectedCell}" did not succeed (status="${receipt.status}").`);
  }
  if (!["APPROVE", "REJECT", "DRY_RUN"].includes(receipt.verdict)) {
    throw new Error(`Cell "${expectedCell}" has invalid verdict "${receipt.verdict}".`);
  }
  return receipt;
}

/**
 * Collect all cell receipts, validate them, write run-scoped conclusion.json + ATIF-v1.8, and upload via OIDC or S3.
 * @param {{ items: string[], useCase: string, target?: string, runId: string, transport: string, requireLive?: boolean, outDir: string, actOutFile?: string, oidcArtifact?: { mode: "oidc-http" | "oidc-pages", baseUrl: string, prefix: string, audience?: string, jwt?: string }, s3?: { endpoint: string, bucket: string, region: string, accessKey: string, secretKey: string, prefix: string }, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function reduceMapReduce(opts) {
  if (!Array.isArray(opts.items) || opts.items.length === 0) {
    throw new Error("items must be a non-empty array.");
  }
  const runId = sanitizeCellId(opts.runId);
  const runDir = path.join(opts.outDir, runId);
  const cellsDir = path.join(runDir, "cells");
  fs.mkdirSync(cellsDir, { recursive: true });

  const isOidc = opts.transport === "oidc-http" || opts.transport === "oidc-pages";
  const receipts = [];
  for (const cell of opts.items) {
    const safe = sanitizeCellId(cell);
    let rawText = "";
    if (isOidc) {
      if (!opts.oidcArtifact?.baseUrl || !opts.oidcArtifact.prefix) {
        throw new Error(`oidcArtifact config is required when transport=${opts.transport}.`);
      }
      const res = await getOidcArtifact({
        mode: opts.oidcArtifact.mode,
        baseUrl: opts.oidcArtifact.baseUrl,
        key: `${opts.oidcArtifact.prefix}/cells/cell-${safe}.json`,
        allowedPrefix: `${opts.oidcArtifact.prefix}/cells/`,
        audience: opts.oidcArtifact.audience,
        jwt: opts.oidcArtifact.jwt,
        fetchImpl: opts.fetchImpl,
        sleep: opts.sleep,
      });
      rawText = res.body.toString("utf-8");
    } else if (opts.transport === "s3-raw") {
      if (!opts.s3?.endpoint || !opts.s3.prefix) throw new Error("s3 config is required when transport=s3-raw.");
      const url = presignS3Url({
        endpoint: opts.s3.endpoint,
        accessKey: opts.s3.accessKey,
        secretKey: opts.s3.secretKey,
        bucket: opts.s3.bucket,
        region: opts.s3.region,
        key: `${opts.s3.prefix}/cells/cell-${safe}.json`,
        allowedPrefix: `${opts.s3.prefix}/cells/`,
        method: "GET",
      });
      const res = await getRawArtifact({ url, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
      rawText = res.body.toString("utf-8");
    } else {
      const file = path.join(cellsDir, `cell-${safe}.json`);
      if (!fs.existsSync(file)) throw new Error(`Missing local cell receipt: ${file}`);
      rawText = fs.readFileSync(file, "utf-8");
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`Malformed JSON in cell receipt for "${cell}".`);
    }
    receipts.push(validateCellReceipt(parsed, runId, cell));
  }

  const dryCount = receipts.filter((r) => r.verdict === "DRY_RUN").length;
  if (opts.requireLive && dryCount > 0) {
    throw new Error(`require_live=true rejected ${dryCount} offline DRY_RUN cell receipt(s).`);
  }
  if (dryCount > 0 && dryCount < receipts.length) {
    throw new Error(`Mixed offline DRY_RUN (${dryCount}) and live receipts are not allowed.`);
  }

  const verdict = receipts.some((r) => r.verdict === "REJECT")
    ? "REJECT"
    : dryCount === receipts.length
      ? "DRY_RUN"
      : "APPROVE";

  const now = new Date().toISOString();
  const conclusion = {
    schema_version: "foundry-map-reduce-conclusion-v1",
    run_id: runId,
    use_case: opts.useCase,
    target: opts.target || "",
    transport: opts.transport,
    verdict,
    cell_count: receipts.length,
    cells: receipts,
    timestamp: now,
  };

  const totalPromptTokens = receipts.reduce((acc, r) => acc + (Number(r.usage?.prompt_tokens) || 0), 0);
  const totalCompletionTokens = receipts.reduce((acc, r) => acc + (Number(r.usage?.completion_tokens) || 0), 0);
  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `map-reduce-${runId}`,
    agent: {
      name: "foundry-map-reduce",
      version: "0.2.0",
      model_name: receipts[0]?.model || "model-a",
    },
    steps: [
      {
        step_id: 1,
        timestamp: now,
        source: "user",
        message: `Run map-reduce use_case=${opts.useCase} target=${opts.target || "none"} across ${receipts.length} cells.`,
      },
      ...receipts.map((r, idx) => ({
        step_id: idx + 2,
        timestamp: r.timestamp || now,
        source: "agent",
        message: `[${r.cell}] (${r.mode}) verdict=${r.verdict}: ${r.summary}`,
        extra: { stage: "map", cell: r.cell, verdict: r.verdict, retries: r.retries, preempted: r.preempted },
      })),
      {
        step_id: receipts.length + 2,
        timestamp: now,
        source: "agent",
        message: `Reduce validated ${receipts.length}/${opts.items.length} cell receipts with verdict=${verdict}.`,
        extra: { stage: "reduce", verdict, transport: opts.transport },
      },
    ],
    final_metrics: {
      total_steps: receipts.length + 2,
      total_prompt_tokens: totalPromptTokens,
      total_completion_tokens: totalCompletionTokens,
      total_cost_usd: 0,
    },
  };

  const conclusionPath = path.join(runDir, "conclusion.json");
  const atifPath = path.join(runDir, "atif.json");
  const conclusionBody = `${JSON.stringify(conclusion, null, 2)}\n`;
  const atifBody = `${JSON.stringify(atif, null, 2)}\n`;
  fs.writeFileSync(conclusionPath, conclusionBody);
  fs.writeFileSync(atifPath, atifBody);

  if (opts.actOutFile) {
    fs.mkdirSync(path.dirname(opts.actOutFile), { recursive: true });
    fs.writeFileSync(opts.actOutFile, atifBody);
  }

  if (isOidc && opts.oidcArtifact) {
    for (const [name, body] of [
      ["conclusion.json", conclusionBody],
      ["atif.json", atifBody],
    ]) {
      await putOidcArtifact({
        mode: opts.oidcArtifact.mode,
        baseUrl: opts.oidcArtifact.baseUrl,
        key: `${opts.oidcArtifact.prefix}/${name}`,
        allowedPrefix: `${opts.oidcArtifact.prefix}/`,
        body,
        contentType: "application/json; charset=utf-8",
        audience: opts.oidcArtifact.audience,
        jwt: opts.oidcArtifact.jwt,
        fetchImpl: opts.fetchImpl,
        sleep: opts.sleep,
      });
    }
  } else if (opts.transport === "s3-raw" && opts.s3) {
    for (const [name, body] of [
      ["conclusion.json", conclusionBody],
      ["atif.json", atifBody],
    ]) {
      const url = presignS3Url({
        endpoint: opts.s3.endpoint,
        accessKey: opts.s3.accessKey,
        secretKey: opts.s3.secretKey,
        bucket: opts.s3.bucket,
        region: opts.s3.region,
        key: `${opts.s3.prefix}/${name}`,
        allowedPrefix: `${opts.s3.prefix}/`,
        method: "PUT",
      });
      await putRawArtifact({
        url,
        body,
        contentType: "application/json; charset=utf-8",
        fetchImpl: opts.fetchImpl,
        sleep: opts.sleep,
      });
    }
  }

  return { verdict, conclusion, atif, conclusionPath, atifPath };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const items = JSON.parse(env.INPUT_ITEMS_JSON || "[]");
  const transport = String(env.INPUT_TRANSPORT || "shared-disk").toLowerCase();
  const artifactBaseUrl = env.INPUT_ARTIFACT_URL || env.FOUNDRY_ARTIFACT_URL || "";
  const isOidc = transport === "oidc-http" || transport === "oidc-pages";
  const actOutFile = env.ACT_OUT_DIR ? path.join(env.ACT_OUT_DIR, "map-reduce", "atif.json") : undefined;

  const res = await reduceMapReduce({
    items,
    useCase: env.INPUT_USE_CASE || "map-reduce",
    target: env.INPUT_TARGET || "",
    runId: env.INPUT_RUN_ID || env.GITHUB_RUN_ID || "local-run",
    transport,
    requireLive: String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
    outDir: env.INPUT_OUT_DIR || env.ACT_OUT_DIR || ".foundry-out",
    actOutFile,
    oidcArtifact: isOidc
      ? {
          mode: /** @type {"oidc-http" | "oidc-pages"} */ (transport),
          baseUrl: artifactBaseUrl,
          prefix: env.INPUT_S3_PREFIX || "",
          audience: env.INPUT_ARTIFACT_OIDC_AUDIENCE || "",
        }
      : undefined,
    s3:
      !isOidc && env.INPUT_S3_ENDPOINT
        ? {
            endpoint: env.INPUT_S3_ENDPOINT,
            bucket: env.INPUT_S3_BUCKET || "foundry",
            region: env.INPUT_S3_REGION || "us-east-1",
            accessKey: env.INPUT_S3_ACCESS_KEY || "",
            secretKey: env.INPUT_S3_SECRET_KEY || "",
            prefix: env.INPUT_S3_PREFIX || "",
          }
        : undefined,
  });

  if (env.GITHUB_OUTPUT) {
    const out = [
      `verdict=${res.verdict}`,
      `atif_path=${res.atifPath}`,
      `conclusion_path=${res.conclusionPath}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  console.log(`OK: Reduced ${items.length} cells -> verdict=${res.verdict} (${res.atifPath})`);
  return res;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
