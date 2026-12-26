// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeDataBoundary,
  normalizeFindings,
  normalizeVerdict,
  parseCellJudgment,
  runPiCell,
  sanitizeCellId,
} from "../../agent-cell/index.mjs";
import { getOidcArtifact, getRawArtifact, presignS3Url, putOidcArtifact, putRawArtifact } from "../../s3-raw-artifact/index.mjs";

/**
 * Validate a child cell's ATIF-v1.8 trajectory and extract its structured interop state.
 * Accepts canonical lowercase verdicts (`approve|reject|needs_review|error`) as well as legacy
 * uppercase verdicts (`APPROVE|REJECT|NEEDS_REVIEW|ERROR|DRY_RUN`) for non-breaking ATIF interop.
 * @param {any} atif
 * @param {string} expectedRunId
 * @param {string} expectedCell
 */
export function validateCellAtif(atif, expectedRunId, expectedCell) {
  if (!atif || typeof atif !== "object") {
    throw new Error(`Cell "${expectedCell}" ATIF artifact is not a JSON object.`);
  }
  if (atif.schema_version !== "ATIF-v1.8") {
    throw new Error(`Cell "${expectedCell}" artifact has invalid schema_version "${atif.schema_version}" (expected ATIF-v1.8).`);
  }
  if (!Array.isArray(atif.steps) || atif.steps.length === 0) {
    throw new Error(`Cell "${expectedCell}" ATIF trajectory has no steps.`);
  }
  const finalStep = atif.steps[atif.steps.length - 1];
  const meta = finalStep?.extra ?? {};
  const fmExtra = atif.final_metrics?.extra ?? {};
  const runId = meta.run_id ?? fmExtra.run_id;
  const cell = meta.cell ?? fmExtra.cell;
  const status = meta.status ?? fmExtra.status;
  const rawVerdict = String(meta.verdict ?? fmExtra.verdict ?? "");
  if (runId !== expectedRunId) {
    throw new Error(`Cell "${expectedCell}" ATIF run_id mismatch: got "${runId}", expected "${expectedRunId}".`);
  }
  if (cell !== expectedCell) {
    throw new Error(`Cell "${expectedCell}" ATIF identity mismatch: got "${cell}".`);
  }
  if (status !== "ok") {
    throw new Error(`Cell "${expectedCell}" did not succeed (status="${status}").`);
  }
  const isLegacyDryRun = rawVerdict.toUpperCase() === "DRY_RUN";
  const parsedVerdict = isLegacyDryRun ? "needs_review" : normalizeVerdict(rawVerdict);
  if (!parsedVerdict) {
    throw new Error(`Cell "${expectedCell}" has invalid verdict "${rawVerdict}".`);
  }
  const mode = String(meta.mode ?? fmExtra.mode ?? "unknown");
  const hasLive = typeof meta.live === "boolean" || typeof fmExtra.live === "boolean";
  const live =
    typeof meta.live === "boolean"
      ? meta.live
      : typeof fmExtra.live === "boolean"
        ? fmExtra.live
        : false;
  const hasSchemaValid = typeof meta.schema_valid === "boolean" || typeof fmExtra.schema_valid === "boolean";
  const explicitSchemaValid =
    typeof meta.schema_valid === "boolean"
      ? meta.schema_valid
      : typeof fmExtra.schema_valid === "boolean"
        ? fmExtra.schema_valid
        : false;
  const rawScore = meta.score !== undefined ? meta.score : fmExtra.score;
  const hasScore = typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1;
  const rawConfidence = meta.confidence !== undefined ? meta.confidence : fmExtra.confidence;
  const hasConfidence =
    typeof rawConfidence === "number" &&
    Number.isFinite(rawConfidence) &&
    rawConfidence >= 0 &&
    rawConfidence <= 1;

  /** @type {string[]} */
  const missingEvidence = [];
  if (!hasLive) missingEvidence.push("live");
  if (!hasSchemaValid) missingEvidence.push("schema_valid");
  if (!hasScore) missingEvidence.push("score");
  if (!hasConfidence) missingEvidence.push("confidence");

  const schemaValid = explicitSchemaValid && missingEvidence.length === 0;
  const score = hasScore ? rawScore : 0;
  const confidence = hasConfidence ? rawConfidence : 0;
  /** @type {"approve" | "reject" | "needs_review" | "error"} */
  const verdict = !schemaValid && parsedVerdict === "approve" ? "needs_review" : parsedVerdict;
  /** @type {string[]} */
  const observedUrls = Array.isArray(meta.observed_urls) ? meta.observed_urls.map(String) : [];
  /** @type {string[]} */
  const citations = Array.isArray(meta.citations) ? meta.citations.map(String) : [];
  const ungrounded = fmExtra.search_enabled
    ? citations.filter((u) => !observedUrls.includes(u))
    : [];
  const findings = normalizeFindings(meta.findings ?? meta.output?.findings);
  if (missingEvidence.length > 0) {
    findings.push({
      severity: "warning",
      message: `Cell "${expectedCell}" receipt missing or malformed required evidence field(s): ${missingEvidence.join(", ")}; defaulted fail-safe.`,
    });
  }

  return {
    session_id: String(atif.session_id || ""),
    run_id: runId,
    cell,
    mode,
    status,
    verdict,
    live,
    schema_valid: schemaValid,
    complete: schemaValid && verdict !== "error",
    score,
    confidence,
    model: String(atif.agent?.model_name ?? "model-a"),
    retries: Number(meta.retries) || 0,
    preempted: Boolean(meta.preempted),
    usage: {
      prompt_tokens: Number(atif.final_metrics?.total_prompt_tokens) || 0,
      completion_tokens: Number(atif.final_metrics?.total_completion_tokens) || 0,
    },
    summary: String(finalStep.message ?? ""),
    findings,
    output: meta.output ?? null,
    observed_urls: observedUrls,
    citations,
    ungrounded_citations: ungrounded,
    timestamp: String(finalStep.timestamp ?? new Date().toISOString()),
  };
}

const VERDICT_SEVERITY = {
  approve: 0,
  needs_review: 1,
  reject: 2,
  error: 3,
};

/**
 * Compute statistical judge consensus across cell ATIF states (mean, spread, quorum, fail-safe verdict).
 * Enforces explicit veto semantics: any explicit `error` cell escalates to `error`, and any explicit
 * `reject` cell blocks aggregate `approve` and aggregates to `reject`.
 * @param {Array<ReturnType<typeof validateCellAtif>>} cells
 * @param {{ approveThreshold?: number, maxSpread?: number }} [opts]
 */
export function aggregateJudgeScores(cells, opts = {}) {
  const approveThreshold = opts.approveThreshold ?? 0.7;
  const maxSpread = opts.maxSpread ?? 0.35;
  const dryCount = cells.filter((c) => !c.live).length;
  const schemaInvalidCells = cells.filter((c) => !c.schema_valid).length;
  const hasError = cells.some((c) => c.verdict === "error");
  const hasReject = cells.some((c) => c.verdict === "reject");
  const hasNeedsReview = cells.some((c) => c.verdict === "needs_review");
  const totalWeight = cells.reduce((acc, c) => acc + Math.max(0.1, c.confidence), 0);
  const meanScore = Number(
    (cells.reduce((acc, c) => acc + c.score * Math.max(0.1, c.confidence), 0) / totalWeight).toFixed(4),
  );
  const scores = cells.map((c) => c.score);
  const minScore = Math.min(...scores);
  const maxScore = Math.max(...scores);
  const spread = Number((maxScore - minScore).toFixed(4));
  const ungroundedCount = cells.reduce((acc, c) => acc + c.ungrounded_citations.length, 0);

  /** @type {"approve" | "reject" | "needs_review" | "error"} */
  let verdict = "reject";
  if (dryCount === cells.length) {
    verdict = "needs_review";
  } else if (hasError) {
    verdict = "error";
  } else if (hasReject) {
    verdict = "reject";
  } else if (schemaInvalidCells > 0 || hasNeedsReview || spread > maxSpread || ungroundedCount > 0) {
    verdict = "needs_review";
  } else if (meanScore >= approveThreshold) {
    verdict = "approve";
  }

  return {
    verdict,
    mean_score: meanScore,
    min_score: minScore,
    max_score: maxScore,
    spread,
    approve_threshold: approveThreshold,
    max_spread: maxSpread,
    ungrounded_citations: ungroundedCount,
    schema_invalid_cells: schemaInvalidCells,
  };
}

/**
 * Collect child ATIF-v1.8 trajectories, compute statistical consensus, optionally run an
 * agentic synthesis pass over the cell findings, and emit schema-validated conclusion.json
 * + aggregate ATIF-v1.8.
 * @param {{ items: string[], useCase: string, target?: string, runId: string, transport: string, dataBoundary?: string, requireLive?: boolean, approveThreshold?: number, maxSpread?: number, reducePrompt?: string, model?: string, piThinking?: string, piBin?: string, clientName?: string, gatewayUrl?: string, gatewayToken?: string, gatewayOidcAudience?: string, timeoutMs?: number, outDir: string, actOutFile?: string, actConclusionFile?: string, oidcArtifact?: { mode: "oidc-http" | "oidc-pages", baseUrl: string, prefix: string, audience?: string, jwt?: string }, s3?: { endpoint: string, bucket: string, region: string, accessKey: string, secretKey: string, prefix: string }, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} opts
 */
export async function reduceMapReduce(opts) {
  if (!Array.isArray(opts.items) || opts.items.length === 0) {
    throw new Error("items must be a non-empty array.");
  }
  const runId = sanitizeCellId(opts.runId);
  const dataBoundary = normalizeDataBoundary(opts.dataBoundary);
  const runDir = path.join(opts.outDir, runId);
  const cellsDir = path.join(runDir, "cells");
  fs.mkdirSync(cellsDir, { recursive: true });

  const isOidc = opts.transport === "oidc-http" || opts.transport === "oidc-pages";
  const cells = [];
  for (const cell of opts.items) {
    const safe = sanitizeCellId(cell);
    const filename = `cell-${safe}.atif.json`;
    let rawText = "";
    if (isOidc) {
      if (!opts.oidcArtifact?.baseUrl || !opts.oidcArtifact.prefix) {
        throw new Error(`oidcArtifact config is required when transport=${opts.transport}.`);
      }
      const res = await getOidcArtifact({
        mode: opts.oidcArtifact.mode,
        baseUrl: opts.oidcArtifact.baseUrl,
        key: `${opts.oidcArtifact.prefix}/cells/${filename}`,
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
        key: `${opts.s3.prefix}/cells/${filename}`,
        allowedPrefix: `${opts.s3.prefix}/cells/`,
        method: "GET",
      });
      const res = await getRawArtifact({ url, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
      rawText = res.body.toString("utf-8");
    } else {
      const file = path.join(cellsDir, filename);
      if (!fs.existsSync(file)) throw new Error(`Missing local cell ATIF trajectory: ${file}`);
      rawText = fs.readFileSync(file, "utf-8");
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`Malformed JSON in cell ATIF trajectory for "${cell}".`);
    }
    cells.push(validateCellAtif(parsed, runId, cell));
  }

  const dryCount = cells.filter((c) => !c.live).length;
  if (opts.requireLive && dryCount > 0) {
    throw new Error(`require_live=true rejected ${dryCount} offline dry-run cell trajectory(ies).`);
  }
  if (dryCount > 0 && dryCount < cells.length) {
    throw new Error(`Mixed offline dry-run (${dryCount}) and live trajectories are not allowed.`);
  }

  const live = dryCount === 0;
  const stats = aggregateJudgeScores(cells, {
    approveThreshold: opts.approveThreshold,
    maxSpread: opts.maxSpread,
  });
  let verdict = stats.verdict;
  const now = new Date().toISOString();

  /** @type {{ mode: "live-pi" | "offline-dry-run", summary: string, verdict: "approve" | "reject" | "needs_review" | "error", findings: Array<{ severity: "info" | "warning" | "error", message: string, file?: string, line?: number, source_url?: string }>, output: any, citations: string[], schema_valid: boolean } | null} */
  let synthesis = null;
  const reducePrompt = String(opts.reducePrompt ?? "").trim();
  if (reducePrompt) {
    if (opts.requireLive && !opts.gatewayUrl) {
      throw new Error("require_live=true with reduce_prompt requires OPENAI_BASE_URL / OPENAI_API_KEY / AI_GATEWAY_URL.");
    }
    if (!opts.gatewayUrl) {
      synthesis = {
        mode: "offline-dry-run",
        verdict: "needs_review",
        summary: `Offline dry-run synthesis across ${cells.length} cell(s) for use_case=${opts.useCase}.`,
        findings: [
          {
            severity: "info",
            message: `Deterministic offline dry-run synthesis across ${cells.length} cell(s); live synthesis skipped.`,
          },
        ],
        output: { verdict: "needs_review", live: false, cell_count: cells.length },
        citations: [],
        schema_valid: true,
      };
    } else {
      const model = opts.model || cells[0]?.model || "model-a";
      const digest = cells
        .map((c) => `- [${c.cell}] (score=${c.score}, verdict=${c.verdict}): ${c.summary}`)
        .join("\n");
      const fullPrompt = [
        `Synthesize findings across ${cells.length} map cells for use_case="${opts.useCase}"${opts.target ? ` (target: ${opts.target})` : ""}.`,
        `Instructions: ${reducePrompt}`,
        `Cell findings:\n${digest}`,
        'Respond with a single JSON object: {"verdict":"approve|reject|needs_review|error","summary":"...","findings":[{"severity":"info|warning|error","message":"..."}],"score":0.0,"confidence":0.0}.',
      ].join("\n\n");
      const res = await runPiCell({
        gatewayUrl: opts.gatewayUrl,
        token: opts.gatewayToken,
        oidcAudience: opts.gatewayOidcAudience,
        model,
        prompt: fullPrompt,
        clientName: opts.clientName,
        piTools: "none",
        piThinking: opts.piThinking || "low",
        piBin: opts.piBin,
        timeoutMs: opts.timeoutMs,
        fetchImpl: opts.fetchImpl,
      });
      const judged = parseCellJudgment(res.content);
      synthesis = {
        mode: "live-pi",
        verdict: judged.verdict,
        summary: judged.summary,
        findings: judged.findings,
        output: judged.output,
        citations: judged.citations,
        schema_valid: judged.schemaValid,
      };
      // Monotonic fail-safe verdict downgrade: synthesis can veto/downgrade an aggregate verdict
      // (`approve` < `needs_review` < `reject` < `error`), but can never upgrade a cell veto.
      if (!judged.schemaValid) {
        if (VERDICT_SEVERITY.needs_review > VERDICT_SEVERITY[verdict]) {
          verdict = "needs_review";
        }
      } else if (VERDICT_SEVERITY[judged.verdict] > VERDICT_SEVERITY[verdict]) {
        verdict = judged.verdict;
      }
    }
  }

  const complete =
    cells.length === opts.items.length &&
    cells.every((c) => c.status === "ok" && c.verdict !== "error" && c.schema_valid) &&
    (!synthesis || (synthesis.schema_valid && synthesis.verdict !== "error"));

  const findings = [
    ...cells.flatMap((c) => c.findings.map((f) => ({ cell: c.cell, ...f }))),
    ...(synthesis ? synthesis.findings.map((f) => ({ cell: "synthesis", ...f })) : []),
  ];

  const summary =
    synthesis?.summary ||
    `Reduced ${cells.length}/${opts.items.length} cells for use_case=${opts.useCase}: verdict=${verdict}, mean_score=${stats.mean_score}, spread=${stats.spread}, live=${live}.`;

  const conclusion = {
    schema_version: "foundry-map-reduce-conclusion-v1",
    run_id: runId,
    use_case: opts.useCase,
    target: opts.target || "",
    transport: opts.transport,
    verdict,
    summary,
    findings,
    complete,
    live,
    data_boundary: dataBoundary,
    cell_count: cells.length,
    stats,
    cells,
    ...(synthesis ? { synthesis } : {}),
    timestamp: now,
  };

  const totalPromptTokens = cells.reduce((acc, c) => acc + c.usage.prompt_tokens, 0);
  const totalCompletionTokens = cells.reduce((acc, c) => acc + c.usage.completion_tokens, 0);
  /** @type {any[]} */
  const atifSteps = [
    {
      step_id: 1,
      timestamp: now,
      source: "user",
      message: `Run map-reduce use_case=${opts.useCase} target=${opts.target || "none"} across ${cells.length} cells.`,
    },
    ...cells.map((c, idx) => ({
      step_id: idx + 2,
      timestamp: c.timestamp || now,
      source: "agent",
      message: `[${c.cell}] (${c.mode}) score=${c.score} verdict=${c.verdict}: ${c.summary}`,
      extra: {
        stage: "map",
        cell: c.cell,
        child_session_id: c.session_id,
        verdict: c.verdict,
        live: c.live,
        schema_valid: c.schema_valid,
        score: c.score,
        retries: c.retries,
        preempted: c.preempted,
      },
    })),
    {
      step_id: cells.length + 2,
      timestamp: now,
      source: "agent",
      message: `Reduce aggregated ${cells.length}/${opts.items.length} ATIF trajectories: mean_score=${stats.mean_score}, spread=${stats.spread}, verdict=${verdict}, live=${live}.`,
      extra: { stage: "reduce", verdict, complete, live, data_boundary: dataBoundary, stats, transport: opts.transport },
    },
  ];
  if (synthesis) {
    atifSteps.push({
      step_id: atifSteps.length + 1,
      timestamp: new Date().toISOString(),
      source: "agent",
      message: synthesis.summary,
      extra: {
        stage: "synthesize",
        mode: synthesis.mode,
        verdict: synthesis.verdict,
        schema_valid: synthesis.schema_valid,
        output: synthesis.output,
      },
    });
  }
  const atif = {
    schema_version: "ATIF-v1.8",
    session_id: `map-reduce-${runId}`,
    agent: {
      name: "foundry-map-reduce",
      version: "0.4.0",
      model_name: cells[0]?.model || "model-a",
    },
    steps: atifSteps,
    final_metrics: {
      total_steps: atifSteps.length,
      total_prompt_tokens: totalPromptTokens,
      total_completion_tokens: totalCompletionTokens,
      total_cost_usd: 0,
      extra: { ...stats, verdict, complete, live, data_boundary: dataBoundary },
    },
  };

  const conclusionPath = path.join(runDir, "conclusion.json");
  const atifPath = path.join(runDir, "atif.json");
  const conclusionBody = `${JSON.stringify(conclusion, null, 2)}\n`;
  const atifBody = `${JSON.stringify(atif, null, 2)}\n`;
  const conclusionSha256 = crypto.createHash("sha256").update(conclusionBody).digest("hex");
  const conclusionArtifactName = `foundry-conclusion-${sanitizeCellId(opts.useCase)}-${runId}`;

  fs.writeFileSync(conclusionPath, conclusionBody);
  fs.writeFileSync(atifPath, atifBody);

  if (opts.actOutFile) {
    fs.mkdirSync(path.dirname(opts.actOutFile), { recursive: true });
    fs.writeFileSync(opts.actOutFile, atifBody);
  }
  if (opts.actConclusionFile) {
    fs.mkdirSync(path.dirname(opts.actConclusionFile), { recursive: true });
    fs.writeFileSync(opts.actConclusionFile, conclusionBody);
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

  return {
    verdict,
    complete,
    live,
    dataBoundary,
    conclusionArtifactName,
    conclusionSha256,
    stats,
    conclusion,
    atif,
    conclusionPath,
    atifPath,
  };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function runCli(env = process.env) {
  const items = JSON.parse(env.INPUT_ITEMS_JSON || "[]");
  const transport = String(env.INPUT_TRANSPORT || "shared-disk").toLowerCase();
  const artifactBaseUrl = env.INPUT_ARTIFACT_URL || env.FOUNDRY_ARTIFACT_URL || "";
  const dryRun = String(env.INPUT_DRY_RUN ?? "false").toLowerCase() === "true";
  const isOidc = transport === "oidc-http" || transport === "oidc-pages";
  const actFlowDir = env.ACT_OUT_DIR ? path.join(env.ACT_OUT_DIR, env.ACT_FLOW_NAME || "map-reduce") : undefined;
  const actOutFile = actFlowDir ? path.join(actFlowDir, "atif.json") : undefined;
  const actConclusionFile = actFlowDir ? path.join(actFlowDir, "conclusion.json") : undefined;
  const apiKey = dryRun ? "" : env.INPUT_OPENAI_API_KEY || env.INPUT_GATEWAY_TOKEN || env.OPENAI_API_KEY || "";
  const baseUrl = dryRun
    ? ""
    : env.INPUT_OPENAI_BASE_URL ||
      env.INPUT_GATEWAY_URL ||
      env.OPENAI_BASE_URL ||
      env.AI_GATEWAY_URL ||
      (apiKey ? "https://api.openai.com/v1" : "");

  const res = await reduceMapReduce({
    items,
    useCase: env.INPUT_USE_CASE || "map-reduce",
    target: env.INPUT_TARGET || "",
    runId: env.INPUT_RUN_ID || env.GITHUB_RUN_ID || "local-run",
    transport,
    dataBoundary: env.INPUT_DATA_BOUNDARY || "public",
    requireLive: !dryRun && String(env.INPUT_REQUIRE_LIVE ?? "false").toLowerCase() === "true",
    approveThreshold: env.INPUT_APPROVE_THRESHOLD ? Number(env.INPUT_APPROVE_THRESHOLD) : undefined,
    maxSpread: env.INPUT_MAX_SPREAD ? Number(env.INPUT_MAX_SPREAD) : undefined,
    reducePrompt: env.INPUT_REDUCE_PROMPT || "",
    model: env.INPUT_MODEL || "",
    piThinking: env.INPUT_PI_THINKING || "low",
    piBin: env.INPUT_PI_BIN || "pi",
    clientName: env.INPUT_CLIENT_NAME || "",
    gatewayUrl: baseUrl,
    gatewayToken: apiKey,
    gatewayOidcAudience: env.INPUT_GATEWAY_OIDC_AUDIENCE || "",
    outDir: env.INPUT_OUT_DIR || env.ACT_OUT_DIR || ".foundry-out",
    actOutFile,
    actConclusionFile,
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
      `complete=${res.complete}`,
      `live=${res.live}`,
      `data_boundary=${res.dataBoundary}`,
      `conclusion_artifact_name=${res.conclusionArtifactName}`,
      `conclusion_sha256=${res.conclusionSha256}`,
      `mean_score=${res.stats.mean_score}`,
      `spread=${res.stats.spread}`,
      `atif_path=${res.atifPath}`,
      `conclusion_path=${res.conclusionPath}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  console.log(
    `OK: Reduced ${items.length} ATIF trajectories -> verdict=${res.verdict} complete=${res.complete} live=${res.live} data_boundary=${res.dataBoundary} conclusion_sha256=${res.conclusionSha256.slice(0, 12)}...`,
  );
  return res;
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
