import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveBoundaryLattice, runN2kPreflight } from "./index.mjs";

test("resolveBoundaryLattice applies most-restrictive-wins fail-closed semantics", () => {
  assert.equal(resolveBoundaryLattice(["sanitized-external-ok", "sanitized-external-ok"]), "sanitized-external-ok");
  assert.equal(resolveBoundaryLattice(["sanitized-external-ok", "local-only"]), "local-only");
  assert.equal(resolveBoundaryLattice(["unknown-tier"]), "local-only");
  assert.equal(resolveBoundaryLattice([]), "local-only");
});

test("runN2kPreflight passes clean n2k-delegated payload across prompt, files, and allowlisted env", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2k-clean-"));
  try {
    fs.writeFileSync(
      path.join(dir, "mechanical-interface.json"),
      JSON.stringify({ keepouts: ["KEEP_001", "KEEP_002"], wall_mm: 2.4 }, null, 2)
    );
    const res = runN2kPreflight({
      payloadDir: dir,
      promptText: "Design a 3D-printed enclosure matching mechanical-interface.json keepouts KEEP_001 and KEEP_002.",
      dataBoundary: "sanitized-external-ok",
      executionMode: "n2k-delegated",
      purpose: "usage",
      allowlistedFiles: ["mechanical-interface.json"],
      allowlistedEnv: ["PRINT_NOZZLE_MM", "TARGET_MATERIAL"],
      stagedEnv: { PRINT_NOZZLE_MM: "0.4", TARGET_MATERIAL: "PETG" },
      forbiddenTerms: ["ESP32", "SCD41", "air-quality-monitor", "Seeed"],
      requestedModel: "model-b",
      allowedModels: ["model-b", "model-c"],
    });
    assert.equal(res.passed, true);
    assert.equal(res.egress_allowed, true);
    assert.equal(res.leaked_count, 0);
    assert.equal(res.staged_file_count, 1);
    assert.deepEqual(res.staged_env_keys, ["PRINT_NOZZLE_MM", "TARGET_MATERIAL"]);
    assert.match(res.manifest_sha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runN2kPreflight blocks empty-allowlist bypass, binary/NUL files, JSON local-only classification, and leaks without echoing raw terms", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2k-dirty-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "n2k-outside-"));
  try {
    fs.writeFileSync(
      path.join(dir, "spec.json"),
      JSON.stringify({ classification: "local-only", sensor: "Sensirion SCD41", dns: "gw.svc.cluster.local" })
    );
    fs.writeFileSync(path.join(dir, "extra.txt"), "unallowlisted file");
    fs.writeFileSync(path.join(dir, "smuggled.bin"), Buffer.from([0xff, 0xfe, 0x45, 0x00, 0x53, 0x00]));
    fs.writeFileSync(path.join(outside, "secret.txt"), "private");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "escape.txt"));

    const res = runN2kPreflight({
      payloadDir: dir,
      promptText: "Build enclosure for ESP32 air-quality-monitor with Bearer abcdefghijklmnopqrstuvwx",
      dataBoundary: "sanitized-external-ok",
      executionMode: "n2k-delegated",
      purpose: "usage",
      allowlistedFiles: [], // empty allowlist MUST reject every file present in payloadDir!
      allowlistedEnv: ["TARGET_MATERIAL"],
      stagedEnv: {
        TARGET_MATERIAL: "PETG for ESP32",
        FORGEJO_TOKEN: "ghp_1234567890abcdef1234567890",
      },
      forbiddenTerms: ["ESP32", "SCD41", "air-quality-monitor"],
      requestedModel: "unlisted-model",
      allowedModels: ["model-b"],
    });

    assert.equal(res.passed, false);
    assert.equal(res.egress_allowed, false);
    assert.equal(res.effective_boundary, "local-only", "JSON classification='local-only' must tighten lattice");
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.ok(rules.has("local_only_blocks_delegation"));
    assert.ok(rules.has("model_not_allowlisted_for_purpose"));
    assert.ok(rules.has("bearer_token"));
    assert.ok(rules.has("internal_svc_dns"));
    assert.ok(rules.has("unallowlisted_staged_file"));
    assert.ok(rules.has("binary_or_nul_payload_blocked"));
    assert.ok(rules.has("symlink_blocked"));
    assert.ok(rules.has("sensitive_env_key_blocked"));
    assert.ok(rules.has("unallowlisted_env_key"));
    assert.ok(res.violations.some((v) => v.rule.startsWith("forbidden_term#0:")));

    // Verify raw forbidden terms are redacted in violation detail strings (not echoed to CI logs)
    const serialized = JSON.stringify(res.violations);
    assert.equal(serialized.includes("ESP32"), false);
    assert.equal(serialized.includes("SCD41"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
