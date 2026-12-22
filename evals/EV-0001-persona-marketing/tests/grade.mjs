#!/usr/bin/env node
/**
 * Phase-1 deterministic grader for EV-0001-persona-marketing (ncrmro/foundry#3).
 *
 * Verifies:
 *   1. Strict ATIF-v1.8 leaf trajectory and eval-dag-v1 manifest for both oracle & nop arms
 *   2. Phase-1 smallest image model constraint (personal/workstation/flux1-dev @ 512x512, valid PNG)
 *   3. Oracle/nop discriminability (oracle reward === 1.0, nop reward === 0.0)
 *
 * Usage:
 *   node evals/EV-0001-persona-marketing/tests/grade.mjs .act-out/persona-marketing
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { validateAtifLeaf, validateDagV1 } from "../../../scripts/validate-atif.mjs";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const REQUIRED_IMAGE_MODEL = "personal/workstation/flux1-dev";
const REQUIRED_IMAGE_SIZE = "512x512";

function gradeArm(baseDir, arm) {
  const dir = path.join(baseDir, arm);
  const errors = [];

  const atifPath = path.join(dir, "atif.json");
  const dagPath = path.join(dir, "dag.json");
  const receiptPath = path.join(dir, "assets", "image-receipt.json");
  const pngPath = path.join(dir, "assets", "hero-512.png");
  const manifestPath = path.join(dir, "campaign-manifest.json");

  for (const p of [atifPath, dagPath, receiptPath, pngPath, manifestPath]) {
    if (!fs.existsSync(p)) errors.push(`Missing required artifact: ${p}`);
  }
  if (errors.length > 0) return { arm, reward: 0, errors };

  const atif = JSON.parse(fs.readFileSync(atifPath, "utf-8"));
  const dag = JSON.parse(fs.readFileSync(dagPath, "utf-8"));
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf-8"));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  const pngBytes = fs.readFileSync(pngPath);

  errors.push(...validateAtifLeaf(atif).map((e) => `ATIF: ${e}`));
  errors.push(...validateDagV1(dag).map((e) => `DAG: ${e}`));

  if (receipt.model !== REQUIRED_IMAGE_MODEL) {
    errors.push(`Image model must be ${REQUIRED_IMAGE_MODEL}, got ${receipt.model}`);
  }
  if (receipt.size !== REQUIRED_IMAGE_SIZE) {
    errors.push(`Image size must be ${REQUIRED_IMAGE_SIZE}, got ${receipt.size}`);
  }
  if (receipt.cost_usd !== 0 || receipt.billing !== "local") {
    errors.push(`Phase-1 image must be local/$0, got billing=${receipt.billing} cost_usd=${receipt.cost_usd}`);
  }
  if (pngBytes.length < 24 || !pngBytes.subarray(0, 8).equals(PNG_SIG)) {
    errors.push("hero-512.png is not a valid PNG");
  }
  const actualSha = crypto.createHash("sha256").update(pngBytes).digest("hex");
  if (actualSha !== receipt.sha256) {
    errors.push(`PNG sha256 mismatch: receipt=${receipt.sha256}, actual=${actualSha}`);
  }

  const scores = atif?.extra?.foundry?.eval?.item_scores ?? [];
  if (scores.length !== 4) {
    errors.push(`Expected 4 persona item_scores, got ${scores.length}`);
  }

  const reward = typeof manifest.aggregate_reward === "number" ? manifest.aggregate_reward : 0;
  return {
    arm,
    reward,
    image_model: receipt.model,
    image_size: receipt.size,
    image_sha256: receipt.sha256,
    item_scores: scores,
    errors,
  };
}

const baseDir = path.resolve(process.argv[2] || ".act-out/persona-marketing");
const oracle = gradeArm(baseDir, "oracle");
const nop = gradeArm(baseDir, "nop");

const discriminable = oracle.reward === 1.0 && nop.reward === 0.0;
const schemaClean = oracle.errors.length === 0 && nop.errors.length === 0;
const verdict = discriminable && schemaClean ? "supported" : "refuted";

const conclusion = {
  schema: "foundry-eval-conclusion-v1",
  eval_id: "EV-0001-persona-marketing",
  issue: "ncrmro/foundry#3",
  phase: "phase1",
  verdict,
  image_policy: {
    model: REQUIRED_IMAGE_MODEL,
    size: REQUIRED_IMAGE_SIZE,
    billing: "local",
  },
  discriminability: {
    oracle_reward: oracle.reward,
    nop_reward: nop.reward,
    passed: discriminable,
  },
  arms: { oracle, nop },
  graded_at: new Date().toISOString(),
};

fs.writeFileSync(path.join(baseDir, "conclusion.json"), JSON.stringify(conclusion, null, 2) + "\n");
console.log(JSON.stringify(conclusion, null, 2));

if (verdict !== "supported") {
  process.exit(1);
}
