#!/usr/bin/env node
/**
 * Zero-dependency validator for Foundry latest.json canonical asset pointers
 * against config/asset-pointer.schema.json.
 *
 * Usage:
 *   node scripts/validate-asset-pointer.mjs examples/usecases/product-asset-pin-sync/latest.json
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ARTIFACT_ID_RE = /^[A-Z]{2,4}-[0-9]{3,}$/;
const REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const VERSION_TAG_RE = /^[A-Z]{2,4}-[0-9]{3,}-v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9._-]+)?$/;
const COMMIT_RE = /^[a-f0-9]{7,40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const URL_RE = /^https?:\/\/.+/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_KEYS = new Set([
  "schema_version",
  "artifact_id",
  "repo",
  "version_tag",
  "commit_sha",
  "asset_url",
  "asset_sha256",
  "eval_report_url",
  "updated_at",
]);

export function validateAssetPointer(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return ["Root must be a JSON object"];
  }
  for (const k of Object.keys(doc)) {
    if (!ALLOWED_KEYS.has(k)) errors.push(`Unknown property "${k}"`);
  }
  if (doc.schema_version !== "foundry-asset-pointer-v1") {
    errors.push(`schema_version must be "foundry-asset-pointer-v1"`);
  }
  if (typeof doc.artifact_id !== "string" || !ARTIFACT_ID_RE.test(doc.artifact_id)) {
    errors.push(`artifact_id must match <PREFIX>-NNN+ (got ${JSON.stringify(doc.artifact_id)})`);
  }
  if (typeof doc.repo !== "string" || !REPO_RE.test(doc.repo)) {
    errors.push(`repo must match <owner>/<repo> (got ${JSON.stringify(doc.repo)})`);
  }
  if (typeof doc.version_tag !== "string" || !VERSION_TAG_RE.test(doc.version_tag)) {
    errors.push(`version_tag must match <ID>-vX.Y.Z (got ${JSON.stringify(doc.version_tag)})`);
  }
  if (typeof doc.commit_sha !== "string" || !COMMIT_RE.test(doc.commit_sha)) {
    errors.push(`commit_sha must be 7-40 lowercase hex chars`);
  }
  if (typeof doc.asset_url !== "string" || !URL_RE.test(doc.asset_url)) {
    errors.push(`asset_url must be an http(s) URL`);
  }
  if (typeof doc.asset_sha256 !== "string" || !SHA256_RE.test(doc.asset_sha256)) {
    errors.push(`asset_sha256 must be a 64-char lowercase hex SHA-256 digest`);
  }
  if (doc.eval_report_url !== undefined && (typeof doc.eval_report_url !== "string" || !URL_RE.test(doc.eval_report_url))) {
    errors.push(`eval_report_url must be an http(s) URL`);
  }
  if (typeof doc.updated_at !== "string" || !ISO_RE.test(doc.updated_at)) {
    errors.push(`updated_at must be an ISO-8601 UTC timestamp`);
  }
  return errors;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-asset-pointer.mjs <latest.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(path.resolve(file), "utf-8"));
    const errs = validateAssetPointer(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${file}:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      console.log(`OK   ${file} [${doc.artifact_id} @ ${doc.version_tag}]`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
