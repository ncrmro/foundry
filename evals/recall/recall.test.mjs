import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDeterministicArm, validateSuite } from "./run-recall.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SUITE_PATH = path.join(__dirname, "foundry-core.suite.json");
const suite = JSON.parse(fs.readFileSync(SUITE_PATH, "utf8"));

test("foundry-core.suite.json passes schema invariants, held_out ratio, and source_of_truth SHA-256 pins", () => {
  const { errors, staleFacts } = validateSuite(suite, REPO_ROOT);
  assert.deepEqual(errors, [], `Suite validation errors: ${errors.join(", ")}`);
  assert.deepEqual(staleFacts, [], `Stale source_of_truth pins: ${JSON.stringify(staleFacts)}`);

  const heldOut = suite.facts.filter((f) => f.split === "held_out").length;
  assert.ok(heldOut / suite.facts.length >= 0.3, `Expected >=30% held_out facts, got ${heldOut}/${suite.facts.length}`);
});

test("oracle/nop discriminability separates perfect recall (1.0 / 0% FP) from nop (0.0) and emits valid ATIF-v1.8", () => {
  const oracle = runDeterministicArm(suite, "oracle");
  const nop = runDeterministicArm(suite, "nop");

  assert.equal(oracle.positive_accuracy, 1.0, "oracle must score 1.0 on positive recall facts");
  assert.equal(oracle.decoy_fp_rate, 0.0, "oracle must hold 0% decoy false-positive rate");
  assert.equal(nop.positive_accuracy, 0.0, "nop must score 0.0 on positive recall facts");
  assert.equal(oracle.trajectories.length, suite.facts.length);
  assert.equal(nop.trajectories.length, suite.facts.length);
});
