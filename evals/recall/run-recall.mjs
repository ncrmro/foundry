#!/usr/bin/env node
/**
 * Zero-dependency v1 Fact-Recall & Skill-Ablation Runner.
 *
 * - Validates fact-suite-v1 structure + source_of_truth SHA-256 staleness
 * - Grades structured JSON responses with typed predicates (never naive substring)
 * - Strictly separates positive_accuracy and decoy_fp_rate
 * - Supports deterministic oracle/nop discriminability checks + live AI Gateway
 *   streaming runs (measuring cold/warm TTFT, total latency, cached tokens)
 * - Emits two-phase ATIF-v1.8 leaf trajectories validated by scripts/validate-atif.mjs
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateAtifLeaf } from "../../scripts/validate-atif.mjs";

const ALLOWED_CASE_TYPES = new Set(["recall", "routing_decoy", "abstention_decoy"]);
const ALLOWED_SPLITS = new Set(["dev", "held_out"]);
const ALLOWED_PREDICATE_TYPES = new Set(["json_equals", "enum_in", "regex", "llm_rubric"]);

export function resolveJsonPath(obj, jsonPath) {
  if (!jsonPath.startsWith("$.")) return undefined;
  const parts = jsonPath.slice(2).split(".");
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

export function evaluatePredicate(responseObj, pred) {
  const actual = resolveJsonPath(responseObj, pred.path);
  switch (pred.type) {
    case "json_equals":
      return JSON.stringify(actual) === JSON.stringify(pred.value);
    case "enum_in":
      return Array.isArray(pred.value) && pred.value.some((v) => JSON.stringify(v) === JSON.stringify(actual));
    case "regex":
      return typeof actual === "string" && new RegExp(pred.value).test(actual);
    case "llm_rubric":
      throw new Error("llm_rubric requires an external calibrated judge");
    default:
      throw new Error(`Unknown predicate type: ${pred.type}`);
  }
}

export function gradeFact(fact, responseObj) {
  if (!responseObj || typeof responseObj !== "object" || Array.isArray(responseObj)) {
    return { pass: false, failure_codes: ["invalid_json_response"] };
  }
  const failure_codes = [];
  for (const pred of fact.predicates) {
    if (!evaluatePredicate(responseObj, pred)) {
      failure_codes.push(`predicate_failed:${pred.type}:${pred.path}`);
    }
  }
  return { pass: failure_codes.length === 0, failure_codes };
}

export function validateSuite(suite, repoRoot) {
  const errors = [];
  if (suite.schema_version !== "fact-suite-v1") errors.push("schema_version must be fact-suite-v1");
  if (!/^EV-[0-9]{3,}$/.test(suite.entity_ref || "")) errors.push("entity_ref must match ^EV-[0-9]{3,}$");
  if (!Array.isArray(suite.facts) || suite.facts.length === 0 || suite.facts.length > 50) {
    errors.push("facts must contain 1..50 items");
  }
  if ((suite.k_trials || 0) < 1 || (suite.k_trials || 0) > 20) errors.push("k_trials must be 1..20");
  if (!Array.isArray(suite.models) || suite.models.length > 6) errors.push("models must contain 1..6 entries");

  const staleFacts = [];
  const seenIds = new Set();
  for (const fact of suite.facts || []) {
    if (seenIds.has(fact.eval_item_id)) errors.push(`duplicate eval_item_id: ${fact.eval_item_id}`);
    seenIds.add(fact.eval_item_id);
    if (!ALLOWED_CASE_TYPES.has(fact.case_type)) errors.push(`invalid case_type on ${fact.eval_item_id}`);
    if (!ALLOWED_SPLITS.has(fact.split)) errors.push(`invalid split on ${fact.eval_item_id}`);
    for (const p of fact.predicates || []) {
      if (!ALLOWED_PREDICATE_TYPES.has(p.type)) errors.push(`invalid predicate type ${p.type} on ${fact.eval_item_id}`);
    }
    if (repoRoot && fact.source_of_truth?.repo === "ncrmro/foundry") {
      const target = path.join(repoRoot, fact.source_of_truth.path);
      if (!fs.existsSync(target)) {
        staleFacts.push({ eval_item_id: fact.eval_item_id, reason: "missing_file", path: fact.source_of_truth.path });
      } else {
        const digest = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
        if (digest !== fact.source_of_truth.content_sha256) {
          staleFacts.push({ eval_item_id: fact.eval_item_id, reason: "content_sha256_drift", path: fact.source_of_truth.path });
        }
      }
    }
  }
  return { errors, staleFacts };
}

export function buildTwoPhaseAtif({
  sessionId,
  suite,
  fact,
  arm,
  model,
  responseObj,
  grade,
  ttftMs,
  latencyMs,
  promptTokens = 0,
  completionTokens = 0,
  cachedTokens = 0,
  costUsd = 0,
}) {
  const now = new Date().toISOString();
  // Phase 1: pre-generation frozen metadata in extra.foundry
  const foundryMeta = {
    flow: "fact-recall-ablation",
    actor: `foundry-recall-${arm}`,
    stages: [
      { name: "generate", status: "ok" },
      { name: "grade", status: grade.pass ? "ok" : "failed" },
    ],
    eval_item_id: fact.eval_item_id,
    wave_id: suite.suite_id,
    product_outcome: suite.why_it_matters,
    use_case_slug: suite.suite_id,
    data_boundary: "public-fixture",
    case_type: fact.case_type,
    split: fact.split,
    arm,
    expected_ground_truth: fact.predicates,
    // Phase 2: post-grading score & latency appended without mutating Phase 1 fields
    eval: {
      item_scores: [
        {
          eval_item_id: fact.eval_item_id,
          score: grade.pass ? 1 : 0,
          ttft_ms: ttftMs,
          latency_ms: latencyMs,
          failure_codes: grade.failure_codes,
        },
      ],
    },
  };

  const doc = {
    schema_version: "ATIF-v1.8",
    session_id: sessionId,
    agent: {
      name: `foundry-recall-${arm}`,
      version: "1.0.0",
      model_name: model,
    },
    steps: [
      {
        step_id: 1,
        timestamp: now,
        source: "user",
        message: fact.prompt,
      },
      {
        step_id: 2,
        timestamp: now,
        source: "agent",
        model_name: model,
        message: JSON.stringify(responseObj),
      },
    ],
    final_metrics: {
      total_prompt_tokens: promptTokens,
      total_completion_tokens: completionTokens,
      total_cached_tokens: cachedTokens,
      total_cost_usd: costUsd,
      total_steps: 2,
    },
    extra: {
      foundry: foundryMeta,
    },
  };

  const atifErrors = validateAtifLeaf(doc);
  if (atifErrors.length > 0) {
    throw new Error(`Invalid ATIF-v1.8 trajectory for ${fact.eval_item_id}: ${atifErrors.join("; ")}`);
  }
  return doc;
}

export function runDeterministicArm(suite, arm) {
  const trajectories = [];
  let posTotal = 0;
  let posPass = 0;
  let decoyTotal = 0;
  let decoyFp = 0;

  for (const fact of suite.facts) {
    const responseObj =
      arm === "oracle"
        ? fact.oracle_response
        : { answer: "", abstained: false }; // nop baseline: empty non-abstaining response
    const grade = gradeFact(fact, responseObj);
    if (fact.case_type === "recall") {
      posTotal += 1;
      if (grade.pass) posPass += 1;
    } else {
      decoyTotal += 1;
      if (!grade.pass) decoyFp += 1;
    }
    trajectories.push(
      buildTwoPhaseAtif({
        sessionId: `${suite.suite_id}-${arm}-${fact.eval_item_id}`,
        suite,
        fact,
        arm,
        model: arm,
        responseObj,
        grade,
        ttftMs: 0,
        latencyMs: 0,
      }),
    );
  }

  return {
    arm,
    positive_accuracy: posTotal ? posPass / posTotal : 0,
    decoy_fp_rate: decoyTotal ? decoyFp / decoyTotal : 0,
    n_positive: posTotal,
    n_decoy: decoyTotal,
    trajectories,
  };
}

export async function queryGatewayStreaming({ gatewayUrl, token, model, systemPrompt, userPrompt }) {
  const started = performance.now();
  const resp = await fetch(`${gatewayUrl.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Client-Name": "evals",
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      response_format: { type: "json_object" },
      messages: [
        ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!resp.ok) throw new Error(`Gateway HTTP ${resp.status} for ${model}`);

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let ttftMs = null;
  let usage = {};

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const line of buf.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6));
      const delta = chunk.choices?.[0]?.delta?.content;
      if (delta) {
        if (ttftMs === null) ttftMs = performance.now() - started;
        content += delta;
      }
      if (chunk.usage) usage = chunk.usage;
    }
    buf = buf.slice(buf.lastIndexOf("\n") + 1);
  }
  const latencyMs = performance.now() - started;
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = null;
  }
  return {
    responseObj: parsed,
    ttftMs: Math.round(ttftMs ?? latencyMs),
    latencyMs: Math.round(latencyMs),
    promptTokens: usage.prompt_tokens || 0,
    completionTokens: usage.completion_tokens || 0,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
  };
}
