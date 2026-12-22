#!/usr/bin/env node
/**
 * Strict ATIF-v1.8 leaf trajectory & eval-dag-v1 manifest validator.
 * Absorbed from ncrmro/evals/harness/atif.mjs (zero external dependencies).
 *
 * Usage:
 *   node scripts/validate-atif.mjs <file.json> [...]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TRAJECTORY_KEYS = new Set([
  "schema_version",
  "session_id",
  "trajectory_id",
  "agent",
  "steps",
  "notes",
  "final_metrics",
  "continued_trajectory_ref",
  "extra",
  "subagent_trajectories",
]);
const AGENT_KEYS = new Set(["name", "version", "model_name", "tool_definitions", "extra"]);
const STEP_KEYS = new Set([
  "step_id",
  "timestamp",
  "source",
  "model_name",
  "reasoning_effort",
  "message",
  "reasoning_content",
  "tool_calls",
  "observation",
  "metrics",
  "is_copied_context",
  "llm_call_count",
  "extra",
]);
const FINAL_METRICS_KEYS = new Set([
  "total_prompt_tokens",
  "total_completion_tokens",
  "total_cached_tokens",
  "total_cost_usd",
  "total_steps",
  "extra",
]);
const VALID_SOURCES = new Set(["system", "user", "agent"]);
const VALID_CELL_STATUSES = new Set([
  "ok",
  "failed",
  "not_run_upstream_failed",
  "infrastructure_failed",
]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validates an ATIF-v1.8 leaf trajectory (including lossless extra.* strip invariant).
 * Returns an array of error strings (empty === valid).
 */
export function validateAtifLeaf(doc) {
  const errors = [];
  if (!isPlainObject(doc)) return ["Root must be a JSON object"];

  for (const key of Object.keys(doc)) {
    if (!TRAJECTORY_KEYS.has(key)) errors.push(`Unknown root key "${key}" (must live under extra.*)`);
  }
  if (doc.schema_version !== "ATIF-v1.8") {
    errors.push(`schema_version must be "ATIF-v1.8", got ${JSON.stringify(doc.schema_version)}`);
  }
  if (typeof doc.session_id !== "string" || doc.session_id.trim() === "") {
    errors.push("session_id must be a non-empty string");
  }
  if ("subagent_trajectories" in doc) {
    errors.push("Leaf trajectory must not contain subagent_trajectories");
  }

  if (!isPlainObject(doc.agent)) {
    errors.push("agent must be an object");
  } else {
    for (const k of Object.keys(doc.agent)) {
      if (!AGENT_KEYS.has(k)) errors.push(`Unknown agent key "${k}"`);
    }
    if (typeof doc.agent.name !== "string" || !doc.agent.name) errors.push("agent.name is required");
    if (typeof doc.agent.version !== "string" || !doc.agent.version) errors.push("agent.version is required");
    if (doc.agent.model_name !== null && typeof doc.agent.model_name !== "string") {
      errors.push("agent.model_name must be a string or null");
    }
  }

  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    errors.push("steps must be a non-empty array");
  } else {
    let prevId = 0;
    for (let i = 0; i < doc.steps.length; i++) {
      const s = doc.steps[i];
      if (!isPlainObject(s)) {
        errors.push(`steps[${i}] must be an object`);
        continue;
      }
      for (const k of Object.keys(s)) {
        if (!STEP_KEYS.has(k)) errors.push(`steps[${i}] has unknown key "${k}"`);
      }
      if (!Number.isInteger(s.step_id) || s.step_id <= prevId) {
        errors.push(`steps[${i}].step_id must be strictly increasing integer (prev=${prevId}, got=${s.step_id})`);
      }
      prevId = Number.isInteger(s.step_id) ? s.step_id : prevId;
      if (!VALID_SOURCES.has(s.source)) {
        errors.push(`steps[${i}].source must be one of system|user|agent`);
      }
      if (typeof s.message !== "string" || s.message.trim() === "") {
        errors.push(`steps[${i}].message must be a non-empty verbatim string`);
      }
    }
  }

  if (!isPlainObject(doc.final_metrics)) {
    errors.push("final_metrics must be an object");
  } else {
    for (const k of Object.keys(doc.final_metrics)) {
      if (!FINAL_METRICS_KEYS.has(k)) errors.push(`Unknown final_metrics key "${k}"`);
    }
    for (const metric of [
      "total_prompt_tokens",
      "total_completion_tokens",
      "total_cost_usd",
      "total_steps",
    ]) {
      const val = doc.final_metrics[metric];
      if (val !== null && (typeof val !== "number" || !Number.isFinite(val))) {
        errors.push(`final_metrics.${metric} must be a finite number or null`);
      }
    }
    if (Array.isArray(doc.steps) && doc.final_metrics.total_steps !== doc.steps.length) {
      errors.push(`final_metrics.total_steps (${doc.final_metrics.total_steps}) != steps.length (${doc.steps.length})`);
    }
  }

  // Validate extra.foundry if present
  if (doc.extra !== undefined) {
    if (!isPlainObject(doc.extra)) {
      errors.push("extra must be an object");
    } else if (doc.extra.foundry !== undefined) {
      const f = doc.extra.foundry;
      if (!isPlainObject(f)) {
        errors.push("extra.foundry must be an object");
      } else {
        if (typeof f.flow !== "string" || !f.flow) errors.push("extra.foundry.flow is required");
        if (typeof f.actor !== "string" || !f.actor) errors.push("extra.foundry.actor is required");
        if (!Array.isArray(f.stages) || f.stages.length === 0) {
          errors.push("extra.foundry.stages must be a non-empty array");
        } else {
          for (const st of f.stages) {
            if (!VALID_CELL_STATUSES.has(st.status)) {
              errors.push(`extra.foundry.stages[${st.id}] has invalid status "${st.status}"`);
            }
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Validates an eval-dag-v1 manifest (schema, stage IDs, and acyclicity).
 */
export function validateDagV1(doc) {
  const errors = [];
  if (!isPlainObject(doc)) return ["Root must be a JSON object"];
  if (doc.schema !== "eval-dag-v1") errors.push(`schema must be "eval-dag-v1", got ${JSON.stringify(doc.schema)}`);
  if (doc.v !== 1) errors.push(`v must be 1, got ${JSON.stringify(doc.v)}`);
  for (const req of ["eval_id", "issue", "data_boundary"]) {
    if (typeof doc[req] !== "string" || !doc[req]) errors.push(`${req} must be a non-empty string`);
  }
  if (!Array.isArray(doc.stages) || doc.stages.length === 0) {
    errors.push("stages must be a non-empty array");
    return errors;
  }

  const byId = new Map();
  const idPattern = /^[a-z0-9][a-z0-9._-]*$/;
  for (const st of doc.stages) {
    if (!isPlainObject(st) || typeof st.id !== "string" || !idPattern.test(st.id)) {
      errors.push(`Invalid stage id: ${JSON.stringify(st?.id)}`);
      continue;
    }
    if (byId.has(st.id)) errors.push(`Duplicate stage id "${st.id}"`);
    byId.set(st.id, st);
    if (!st.run && !st.artifact) errors.push(`Stage "${st.id}" must declare run and/or artifact`);
  }

  // Acyclicity & dependency existence check
  const visiting = new Set();
  const visited = new Set();
  function dfs(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      errors.push(`Cycle detected involving stage "${id}"`);
      return;
    }
    visiting.add(id);
    const deps = byId.get(id)?.depends_on ?? [];
    for (const dep of deps) {
      if (!byId.has(dep)) errors.push(`Stage "${id}" depends on unknown stage "${dep}"`);
      else dfs(dep);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of byId.keys()) dfs(id);

  return errors;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-atif.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const abs = path.resolve(file);
    const doc = JSON.parse(fs.readFileSync(abs, "utf-8"));
    const isDag = doc.schema === "eval-dag-v1" || file.endsWith("dag.json");
    const errs = isDag ? validateDagV1(doc) : validateAtifLeaf(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${file}:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      const kind = isDag ? `eval-dag-v1 (${doc.stages.length} stages)` : `ATIF-v1.8 (${doc.steps.length} steps)`;
      console.log(`OK   ${file} [${kind}]`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
