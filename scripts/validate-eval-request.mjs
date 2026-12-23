#!/usr/bin/env node
/**
 * Zero-dependency validator for `config/eval-request.schema.json` (`foundry-eval-request-v1`).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TARGET_TYPES = new Set(["skill", "feature", "research-question"]);
const TOOL_SURFACES = new Set(["mcp", "tea", "fj"]);
const ARMS = new Set(["baseline", "with-skill"]);
const PRIORITIES = new Set(["chatto-interactive", "assigned-pr-eval", "background-batch"]);
const ALLOWED_KEYS = new Set([
  "schema_version",
  "eval_id",
  "target_type",
  "target_ref",
  "assignee",
  "tool_surfaces",
  "arms",
  "models",
  "priority_class",
  "lights_out_automerge",
]);

export function validateEvalRequest(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["root must be a JSON object"];
  }
  for (const k of Object.keys(doc)) {
    if (!ALLOWED_KEYS.has(k)) errors.push(`unexpected property "${k}"`);
  }
  if (doc.schema_version !== "foundry-eval-request-v1") {
    errors.push('schema_version must be "foundry-eval-request-v1"');
  }
  if (typeof doc.eval_id !== "string" || !/^EV-[0-9]{4,}$/.test(doc.eval_id)) {
    errors.push("eval_id must match ^EV-[0-9]{4,}$");
  }
  if (!TARGET_TYPES.has(doc.target_type)) {
    errors.push(`target_type must be one of ${[...TARGET_TYPES].join(", ")}`);
  }
  if (typeof doc.target_ref !== "string" || doc.target_ref.trim().length < 3) {
    errors.push("target_ref must be a non-empty string (len >= 3)");
  }
  if (typeof doc.assignee !== "string" || doc.assignee.trim().length < 1) {
    errors.push("assignee must be a non-empty string");
  }
  if (
    !Array.isArray(doc.tool_surfaces) ||
    doc.tool_surfaces.length === 0 ||
    new Set(doc.tool_surfaces).size !== doc.tool_surfaces.length ||
    !doc.tool_surfaces.every((t) => TOOL_SURFACES.has(t))
  ) {
    errors.push("tool_surfaces must be a non-empty unique array of mcp|tea|fj");
  }
  if (
    !Array.isArray(doc.arms) ||
    doc.arms.length === 0 ||
    new Set(doc.arms).size !== doc.arms.length ||
    !doc.arms.every((a) => ARMS.has(a))
  ) {
    errors.push("arms must be a non-empty unique array of baseline|with-skill");
  }
  if (
    !Array.isArray(doc.models) ||
    doc.models.length === 0 ||
    new Set(doc.models).size !== doc.models.length ||
    !doc.models.every((m) => typeof m === "string" && m.trim().length > 0)
  ) {
    errors.push("models must be a non-empty unique array of non-empty strings");
  }
  if (doc.priority_class !== undefined && !PRIORITIES.has(doc.priority_class)) {
    errors.push(`priority_class must be one of ${[...PRIORITIES].join(", ")}`);
  }
  if (doc.lights_out_automerge !== undefined && typeof doc.lights_out_automerge !== "boolean") {
    errors.push("lights_out_automerge must be boolean");
  }
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-eval-request.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const f of files) {
    const doc = JSON.parse(fs.readFileSync(f, "utf-8"));
    const errs = validateEvalRequest(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${f}:\n  - ${errs.join("\n  - ")}`);
      failed++;
    } else {
      console.log(
        `OK   ${f} [${doc.eval_id} target=${doc.target_type}, surfaces=${doc.tool_surfaces.join("+")}, models=${doc.models.length}]`
      );
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}
