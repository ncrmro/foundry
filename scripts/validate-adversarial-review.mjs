#!/usr/bin/env node
/**
 * Zero-dependency validator for Foundry adversarial-review-v1 JSON payloads
 * against schemas/workflows/adversarial-review.schema.json.
 *
 * Usage:
 *   node scripts/validate-adversarial-review.mjs <file.json> [...]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateAdversarialReviewRequest } from "../actions/adversarial-review/index.mjs";

export { validateAdversarialReviewRequest };

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("Usage: node scripts/validate-adversarial-review.mjs <file.json> [...]");
    process.exit(1);
  }
  let failed = 0;
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(path.resolve(file), "utf-8"));
    const errs = validateAdversarialReviewRequest(doc);
    if (errs.length > 0) {
      console.error(`FAIL ${file}:`);
      for (const e of errs) console.error(`  - ${e}`);
      failed++;
    } else {
      console.log(`OK   ${file} [use_case=${doc.use_case}, mode=${doc.execution_mode}, boundary=${doc.data_boundary}]`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
