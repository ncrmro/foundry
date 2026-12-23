#!/usr/bin/env node
/**
 * Zero-dependency validator for Foundry map-reduce.yaml JSON input payloads
 * against config/map-reduce.schema.json.
 *
 * Usage:
 *   node scripts/validate-map-reduce.mjs examples/map-reduce/*.json
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "config", "map-reduce.schema.json"), "utf-8")
);

const ALLOWED_USE_CASES = new Set(SCHEMA.properties.use_case.enum);
const TARGET_RE = /^[a-zA-Z0-9._/-]+$/;
const ITEM_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const ISSUE_RE = /^[0-9]*$/;
const ALLOWED_KEYS = new Set(Object.keys(SCHEMA.properties));

export function validateMapReducePayload(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["Root must be a JSON object"];
  }
  for (const k of Object.keys(doc)) {
    if (!ALLOWED_KEYS.has(k)) errors.push(`Unknown property "${k}"`);
  }
  if (!ALLOWED_USE_CASES.has(doc.use_case)) {
    errors.push(`use_case must be one of ${[...ALLOWED_USE_CASES].join("|")} (got ${JSON.stringify(doc.use_case)})`);
  }
  if (typeof doc.target !== "string" || doc.target.length === 0 || doc.target.length > 200) {
    errors.push("target must be a non-empty string (<=200 chars)");
  } else if (!TARGET_RE.test(doc.target) || doc.target.includes("..") || doc.target.startsWith("/")) {
    errors.push(`target must be a safe repo-scoped relative path (got ${JSON.stringify(doc.target)})`);
  }
  if (!Array.isArray(doc.items) || doc.items.length < 1 || doc.items.length > 8) {
    errors.push("items must be an array of 1-8 unique slug IDs");
  } else {
    const seen = new Set();
    for (const item of doc.items) {
      if (typeof item !== "string" || !ITEM_RE.test(item)) {
        errors.push(`Invalid item ID: ${JSON.stringify(item)}`);
      } else if (seen.has(item)) {
        errors.push(`Duplicate item ID: ${JSON.stringify(item)}`);
      }
      seen.add(item);
    }
  }
  if (doc.issue !== undefined && (typeof doc.issue !== "string" || !ISSUE_RE.test(doc.issue))) {
    errors.push(`issue must be an empty string or digits only (got ${JSON.stringify(doc.issue)})`);
  }
  return errors;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-map-reduce.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(path.resolve(file), "utf-8"));
    const errs = validateMapReducePayload(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${file}:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      console.log(`OK   ${file} [use_case=${doc.use_case}, items=${doc.items.length}]`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
