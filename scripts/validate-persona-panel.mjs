#!/usr/bin/env node
/**
 * Zero-dependency validator for Foundry Persona Panel Review cross-repo
 * workflow_dispatch payloads against config/persona-panel-review.schema.json.
 *
 * Usage:
 *   node scripts/validate-persona-panel.mjs examples/usecases/persona-panel-review/wave*.json
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateMapReducePayload } from "./validate-map-reduce.mjs";

const REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const SOURCE_ISSUE_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#[0-9]+$/;
const ARTIFACT_ID_RE = /^[A-Z]{2,4}-[0-9]{3,}$/;
const MKT_ID_RE = /^MKT-[0-9]{3,}$/;
const EV_ID_RE = /^EV-[0-9]{4,}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const PATH_RE = /^[a-zA-Z0-9._/-]+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const RUBRIC_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const ALLOWED_ROOT_KEYS = new Set([
  "schema_version",
  "source_artifact",
  "source_issue",
  "campaign_id",
  "eval_id",
  "wave",
  "brief",
  "personas",
  "rubric",
  "map_reduce_inputs",
]);

export function validatePersonaPanelPayload(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["Root must be a JSON object"];
  }
  for (const k of Object.keys(doc)) {
    if (!ALLOWED_ROOT_KEYS.has(k)) errors.push(`Unknown root property "${k}"`);
  }
  if (doc.schema_version !== "persona-panel-review-v1") {
    errors.push(`schema_version must be "persona-panel-review-v1" (got ${JSON.stringify(doc.schema_version)})`);
  }

  const src = doc.source_artifact;
  if (!src || typeof src !== "object" || Array.isArray(src)) {
    errors.push("source_artifact must be an object");
  } else {
    if (typeof src.repo !== "string" || !REPO_RE.test(src.repo)) {
      errors.push(`source_artifact.repo must match <owner>/<repo> (got ${JSON.stringify(src.repo)})`);
    }
    if (typeof src.artifact_id !== "string" || !ARTIFACT_ID_RE.test(src.artifact_id)) {
      errors.push(`source_artifact.artifact_id must match <PREFIX>-NNNN (got ${JSON.stringify(src.artifact_id)})`);
    }
    if (
      typeof src.asset_path !== "string" ||
      !PATH_RE.test(src.asset_path) ||
      src.asset_path.includes("..") ||
      src.asset_path.startsWith("/")
    ) {
      errors.push(`source_artifact.asset_path must be a safe relative path (got ${JSON.stringify(src.asset_path)})`);
    }
    if (typeof src.asset_sha256 !== "string" || !SHA256_RE.test(src.asset_sha256)) {
      errors.push("source_artifact.asset_sha256 must be a 64-char lowercase hex SHA-256 digest");
    }
  }

  if (doc.source_issue !== undefined && (typeof doc.source_issue !== "string" || !SOURCE_ISSUE_RE.test(doc.source_issue))) {
    errors.push(`source_issue must match <owner>/<repo>#<N> (got ${JSON.stringify(doc.source_issue)})`);
  }
  if (doc.campaign_id !== undefined && (typeof doc.campaign_id !== "string" || !MKT_ID_RE.test(doc.campaign_id))) {
    errors.push(`campaign_id must match MKT-NNN+ (got ${JSON.stringify(doc.campaign_id)})`);
  }
  if (typeof doc.eval_id !== "string" || !EV_ID_RE.test(doc.eval_id)) {
    errors.push(`eval_id must match EV-NNNN (got ${JSON.stringify(doc.eval_id)})`);
  }
  if (!Number.isInteger(doc.wave) || doc.wave < 1) {
    errors.push(`wave must be an integer >= 1 (got ${JSON.stringify(doc.wave)})`);
  }

  const brief = doc.brief;
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) {
    errors.push("brief must be an object with goal, audience, and decision");
  } else {
    for (const field of ["goal", "audience", "decision"]) {
      if (typeof brief[field] !== "string" || brief[field].trim().length < 3) {
        errors.push(`brief.${field} must be a non-empty string`);
      }
    }
  }

  if (!Array.isArray(doc.personas) || doc.personas.length < 1 || doc.personas.length > 8) {
    errors.push("personas must be an array of 1-8 unique persona slug IDs");
  } else {
    const seen = new Set();
    for (const p of doc.personas) {
      if (typeof p !== "string" || !SLUG_RE.test(p)) {
        errors.push(`Invalid persona slug: ${JSON.stringify(p)}`);
      } else if (seen.has(p)) {
        errors.push(`Duplicate persona slug: ${JSON.stringify(p)}`);
      }
      seen.add(p);
    }
  }

  if (!Array.isArray(doc.rubric) || doc.rubric.length < 1 || doc.rubric.length > 8) {
    errors.push("rubric must be an array of 1-8 weighted criteria");
  } else {
    let weightSum = 0;
    for (const c of doc.rubric) {
      if (!c || typeof c !== "object") {
        errors.push("Each rubric entry must be an object");
        continue;
      }
      if (typeof c.id !== "string" || !RUBRIC_ID_RE.test(c.id)) {
        errors.push(`Invalid rubric.id: ${JSON.stringify(c.id)}`);
      }
      if (typeof c.label !== "string" || c.label.trim().length < 3) {
        errors.push(`Invalid rubric.label for ${JSON.stringify(c.id)}`);
      }
      if (typeof c.weight !== "number" || c.weight <= 0 || c.weight > 1) {
        errors.push(`Invalid rubric.weight for ${JSON.stringify(c.id)}`);
      } else {
        weightSum += c.weight;
      }
    }
    if (Math.abs(weightSum - 1.0) > 0.01) {
      errors.push(`rubric weights must sum to 1.0 (got ${weightSum.toFixed(3)})`);
    }
  }

  const mrErrors = validateMapReducePayload(doc.map_reduce_inputs);
  for (const e of mrErrors) {
    errors.push(`map_reduce_inputs: ${e}`);
  }
  if (doc.map_reduce_inputs?.use_case !== "persona-review") {
    errors.push('map_reduce_inputs.use_case must be "persona-review"');
  }
  if (
    Array.isArray(doc.personas) &&
    Array.isArray(doc.map_reduce_inputs?.items) &&
    JSON.stringify(doc.personas) !== JSON.stringify(doc.map_reduce_inputs.items)
  ) {
    errors.push("map_reduce_inputs.items must exactly match personas");
  }

  return errors;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-persona-panel.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(path.resolve(file), "utf-8"));
    const errs = validatePersonaPanelPayload(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${file}:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      console.log(
        `OK   ${file} [${doc.source_artifact.artifact_id} -> ${doc.eval_id} wave=${doc.wave}, personas=${doc.personas.length}]`
      );
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
