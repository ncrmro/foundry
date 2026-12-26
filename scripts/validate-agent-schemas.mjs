#!/usr/bin/env node
/**
 * Zero-dependency validator for Foundry agent-cell output, map-reduce conclusion,
 * and pull-request JSON payloads against canonical Draft 2020-12 schemas.
 *
 * Usage:
 *   node scripts/validate-agent-schemas.mjs <file.json> [...]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALID_VERDICTS = new Set(["approve", "reject", "needs_review", "error"]);
const VALID_BOUNDARIES = new Set(["public", "internal", "restricted"]);
const VALID_SEVERITIES = new Set(["info", "warning", "error"]);

/** @param {unknown} v */
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validate a finding entry.
 * @param {any} f
 * @param {string} prefix
 * @param {boolean} allowCell
 */
function validateFinding(f, prefix, allowCell) {
  /** @type {string[]} */
  const errs = [];
  if (!isPlainObject(f)) return [`${prefix} must be an object`];
  const allowed = new Set(["severity", "message", "file", "line", "source_url", ...(allowCell ? ["cell"] : [])]);
  for (const k of Object.keys(f)) {
    if (!allowed.has(k)) errs.push(`${prefix} has unknown key "${k}"`);
  }
  if (!VALID_SEVERITIES.has(f.severity)) errs.push(`${prefix}.severity must be info|warning|error`);
  if (typeof f.message !== "string" || !f.message.trim()) errs.push(`${prefix}.message must be non-empty string`);
  if (f.file !== undefined && typeof f.file !== "string") errs.push(`${prefix}.file must be string`);
  if (f.line !== undefined && (!Number.isInteger(f.line) || f.line < 1)) errs.push(`${prefix}.line must be integer >= 1`);
  if (f.source_url !== undefined && (typeof f.source_url !== "string" || !/^https?:\/\//.test(f.source_url))) {
    errs.push(`${prefix}.source_url must be an HTTP(S) URL`);
  }
  return errs;
}

/** @param {any} doc */
export function validateAgentCellOutput(doc) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(doc)) return ["Root must be a JSON object"];
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/agent-cell-output.schema.json"), "utf-8"));
  for (const k of schema.required) {
    if (!(k in doc)) errors.push(`Missing required property "${k}"`);
  }
  for (const k of Object.keys(doc)) {
    if (!(k in schema.properties)) errors.push(`Unknown property "${k}"`);
  }
  if (doc.schema_version !== "foundry-agent-cell-output-v1") {
    errors.push(`schema_version must be "foundry-agent-cell-output-v1"`);
  }
  if (!VALID_VERDICTS.has(doc.verdict)) errors.push(`Invalid verdict "${doc.verdict}"`);
  if (typeof doc.summary !== "string" || !doc.summary.trim()) errors.push("summary must be a non-empty string");
  if (!Array.isArray(doc.findings)) errors.push("findings must be an array");
  else {
    doc.findings.forEach((/** @type {any} */ f, /** @type {number} */ i) => {
      errors.push(...validateFinding(f, `findings[${i}]`, false));
    });
  }
  if (typeof doc.complete !== "boolean") errors.push("complete must be boolean");
  if (typeof doc.live !== "boolean") errors.push("live must be boolean");
  if (!VALID_BOUNDARIES.has(doc.data_boundary)) errors.push(`Invalid data_boundary "${doc.data_boundary}"`);
  return errors;
}

/** @param {any} doc */
export function validateMapReduceConclusion(doc) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(doc)) return ["Root must be a JSON object"];
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/map-reduce-conclusion.schema.json"), "utf-8"));
  for (const k of schema.required) {
    if (!(k in doc)) errors.push(`Missing required property "${k}"`);
  }
  for (const k of Object.keys(doc)) {
    if (!(k in schema.properties)) errors.push(`Unknown property "${k}"`);
  }
  if (doc.schema_version !== "foundry-map-reduce-conclusion-v1") {
    errors.push(`schema_version must be "foundry-map-reduce-conclusion-v1"`);
  }
  if (!VALID_VERDICTS.has(doc.verdict)) errors.push(`Invalid verdict "${doc.verdict}"`);
  if (typeof doc.summary !== "string" || !doc.summary.trim()) errors.push("summary must be a non-empty string");
  if (!Array.isArray(doc.findings)) errors.push("findings must be an array");
  else {
    doc.findings.forEach((/** @type {any} */ f, /** @type {number} */ i) => {
      errors.push(...validateFinding(f, `findings[${i}]`, true));
    });
  }
  if (typeof doc.complete !== "boolean") errors.push("complete must be boolean");
  if (typeof doc.live !== "boolean") errors.push("live must be boolean");
  if (!VALID_BOUNDARIES.has(doc.data_boundary)) errors.push(`Invalid data_boundary "${doc.data_boundary}"`);
  if (!Number.isInteger(doc.cell_count) || doc.cell_count < 1) errors.push("cell_count must be integer >= 1");
  if (!Array.isArray(doc.cells) || doc.cells.length < 1) errors.push("cells must be a non-empty array");
  if (!isPlainObject(doc.stats)) errors.push("stats must be an object");
  else if (!VALID_VERDICTS.has(doc.stats.verdict)) errors.push(`Invalid stats.verdict "${doc.stats.verdict}"`);
  return errors;
}

/** @param {any} doc */
export function validatePullRequestPayload(doc) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(doc)) return ["Root must be a JSON object"];
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/forgejo/pull-request.schema.json"), "utf-8"));
  for (const k of schema.required) {
    if (!(k in doc)) errors.push(`Missing required property "${k}"`);
  }
  for (const k of Object.keys(doc)) {
    if (!(k in schema.properties)) errors.push(`Unknown property "${k}"`);
  }
  if (doc.schema_version !== 1) errors.push("schema_version must be 1");
  if (typeof doc.goal !== "string" || !doc.goal.trim()) errors.push("goal must be a non-empty string");
  if (!Array.isArray(doc.changes) || doc.changes.length === 0) errors.push("changes must be a non-empty array");
  if (!Array.isArray(doc.verification) || doc.verification.length === 0) {
    errors.push("verification must be a non-empty array");
  }
  return errors;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-agent-schemas.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const abs = path.resolve(file);
    const doc = JSON.parse(fs.readFileSync(abs, "utf-8"));
    let errs;
    let kind;
    if (doc.schema_version === "foundry-agent-cell-output-v1") {
      kind = "foundry-agent-cell-output-v1";
      errs = validateAgentCellOutput(doc);
    } else if (doc.schema_version === "foundry-map-reduce-conclusion-v1") {
      kind = "foundry-map-reduce-conclusion-v1";
      errs = validateMapReduceConclusion(doc);
    } else if (doc.schema_version === 1 && "goal" in doc && "verification" in doc) {
      kind = "forgejo-pull-request-v1";
      errs = validatePullRequestPayload(doc);
    } else {
      kind = "unknown";
      errs = [`Unrecognized schema_version=${JSON.stringify(doc.schema_version)}`];
    }
    if (errs.length > 0) {
      console.error(`FAIL ${file} [${kind}]:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      console.log(`OK   ${file} [${kind}]`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
