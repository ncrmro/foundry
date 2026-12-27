import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditPayloadAgainstPolicy,
  projectTripPayload,
  promotePayloadAtomic,
  sha256Text,
} from "./gate-and-promote.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(DIR, "gate-and-promote.mjs");
const RAW = JSON.parse(fs.readFileSync(path.join(DIR, "synthetic-trip-raw.json"), "utf8"));
const POLICY = JSON.parse(fs.readFileSync(path.join(DIR, "allowlist-policy.json"), "utf8"));

test("Job 1 slices strictly by window, emits NULL on unobserved spend days, anomalies, and layover while stripping PII & home GPS", () => {
  const payload = projectTripPayload(RAW, POLICY);
  const violations = auditPayloadAgainstPolicy(payload, POLICY, RAW.homeBase);
  assert.deepEqual(violations, []);

  // Out-of-window health day (2025-03-30) and transaction (2025-03-29) excluded
  assert.equal(payload.dailyHealth.length, 3);
  assert.equal(payload.stats.resting_hr_mean_bpm, 74.0);
  assert.equal(payload.stats.resting_hr_delta_bpm, 14.0);
  assert.equal(payload.stats.altitude_max_m, 5100);

  // Near-home GPS coordinate dropped; alpine points retained
  assert.equal(payload.climbTrack.length, 3);

  // 16-day spend curve keeps unobserved days as explicit NULL (never fabricated 0)
  assert.equal(payload.dailySpendSeries.length, 16);
  const unobserved = payload.dailySpendSeries.find((d) => d.day === "2025-04-05");
  assert.equal(unobserved.spend_usd, null);
  assert.equal(payload.stats.spend_days, 2);

  // Out-of-normal return-delay Wi-Fi spike ($42 vs $14 baseline, z=7.0)
  assert.equal(payload.spendAnomalies.length, 1);
  assert.equal(payload.spendAnomalies[0].day, "2025-04-16");
  assert.equal(payload.spendAnomalies[0].delta_vs_baseline_usd, 28.0);
  assert.equal(payload.spendAnomalies[0].dominant_category, "telecom");

  // Unphotographed HUB1 airport layover reconstructed from $6.50 transit charge
  const layover = payload.timelineMarkers.find((m) => m.kind === "layover_reconstructed");
  assert.ok(layover, "expected reconstructed airport layover marker");
  assert.equal(layover.airport_code, "HUB1");
  assert.equal(layover.day, "2025-04-01");

  // Raw PII and merchant strings never appear in serialized payload
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /4111-XXXX-XXXX-9999/);
  assert.doesNotMatch(serialized, /EXAMPLE HUB1 NEWSSTAND/);
  assert.doesNotMatch(serialized, /EXAMPLE AIRPORT WIFI/);
});

test("Fail-closed recursive gate rejects unapproved health, embedded Vega/gate/photo biometrics, GPS/precision/home leaks, raw merchant/PII, and local-only markers", () => {
  const strictPolicy = structuredClone(POLICY);
  strictPolicy.health.allow_daily_health = false;
  strictPolicy.health.allow_gate_biometrics = false;
  strictPolicy.gps.allow_climb_track = false;

  const leaky = projectTripPayload(RAW, POLICY);
  leaky.dailyHealth[0].highHrAlerts = 5;
  leaky.sections = [
    {
      health: { restingHr: 72 },
      routeTrack: [[30.001, -90.001]],
      finance: [{ merchant: "EXAMPLE HUB1 NEWSSTAND #01" }],
      photos: [{ hrBpm: 120, spo2Pct: 88, lat: -10.123456, lon: 25.123456 }],
    },
  ];
  leaky.vegaSpecs = { biometrics: { data: { values: [{ restingHr: 75 }] } } };
  leaky.climbTrack.push([30.001, -90.001]);
  leaky.dailySpendSeries[0].merchant = "EXAMPLE HUB1 NEWSSTAND #01";
  leaky.dailySpendSeries[0].accountNumber = "**** 9999";
  leaky.nestedMeta = { classification: "local-only" };

  const violations = auditPayloadAgainstPolicy(leaky, strictPolicy, RAW.homeBase);
  for (const expected of [
    "dailyHealth",
    "highHrAlerts",
    "section health",
    "hrBpm",
    "hrAtPoint",
    "vegaSpecs",
    "climbTrack",
    "routeTrack",
    "home-vicinity leak",
    "precision exceeds",
    "raw ledger",
    "raw merchant",
    "prohibited PII key",
    "digit pattern",
    "local-only",
  ]) {
    assert.ok(
      violations.some((v) => v.includes(expected)),
      `expected violation containing "${expected}", got: ${violations.join("; ")}`,
    );
  }
});

test("Path B privacy toggles omit hidden health, spend, and map coordinates — and gate rejects bypasses", () => {
  const hiddenPolicy = structuredClone(POLICY);
  hiddenPolicy.mdx_privacy.health = false;
  hiddenPolicy.mdx_privacy.spend = false;
  hiddenPolicy.mdx_privacy.map = false;

  const payload = projectTripPayload(RAW, hiddenPolicy);
  assert.equal(payload.dailyHealth, undefined);
  assert.equal(payload.dailySpendSeries, undefined);
  assert.equal(payload.gatesAndCamps, undefined);
  assert.equal(payload.climbTrack, undefined);
  assert.equal(payload.stats.resting_hr_mean_bpm, undefined);
  assert.equal(payload.stats.spend_usd, undefined);
  assert.deepEqual(auditPayloadAgainstPolicy(payload, hiddenPolicy, RAW.homeBase), []);

  // Even if payload.privacy.* is wrongly left true, policy.mdx_privacy=false MUST still fail closed
  const forged = projectTripPayload(RAW, POLICY);
  const bypassViolations = auditPayloadAgainstPolicy(forged, hiddenPolicy, RAW.homeBase);
  assert.ok(bypassViolations.some((v) => v.includes("dailyHealth")));
  assert.ok(bypassViolations.some((v) => v.includes("gatesAndCamps")));
  assert.ok(bypassViolations.some((v) => v.includes("dailySpendSeries")));

  // Sub-8 km home exclusion radius or omitted homeBase MUST fail closed
  const badRadiusPolicy = structuredClone(POLICY);
  badRadiusPolicy.home_exclude_radius_km = 0;
  assert.ok(
    auditPayloadAgainstPolicy(forged, badRadiusPolicy, null).some((v) =>
      v.includes("home_exclude_radius_km"),
    ),
  );
});

test("Job 2 enforces SHA-256/allowlist/slug/CAS, rejects symlinks, cleans temp files, and retains last-good pointer on failure", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "usc-0029-promote-"));
  try {
    const payloadV1 = projectTripPayload(RAW, POLICY);
    const textV1 = JSON.stringify(payloadV1, null, 2) + "\n";
    const shaV1 = sha256Text(textV1);
    const allowlistSha = sha256Text(JSON.stringify(POLICY));
    const manifestV1 = {
      slug: RAW.slug,
      data_boundary: "sanitized-external-ok",
      source_sha: "a".repeat(40),
      payload_sha256: shaV1,
      allowlist_sha256: allowlistSha,
    };

    const ptr1 = promotePayloadAtomic({
      payloadText: textV1,
      manifest: manifestV1,
      expectedSha256: shaV1,
      expectedAllowlistSha256: allowlistSha,
      expectedSlug: RAW.slug,
      expectedPreviousSha256: null,
      targetDir: tmpDir,
    });
    assert.equal(ptr1.active_sha256, shaV1);
    assert.equal(ptr1.previous_sha256, null);
    assert.ok(fs.existsSync(path.join(tmpDir, "receipts", RAW.slug, `${shaV1}.receipt.json`)));

    // Missing expectedSha256 MUST fail closed
    assert.throws(() =>
      promotePayloadAtomic({
        payloadText: textV1,
        manifest: manifestV1,
        expectedSha256: "",
        targetDir: tmpDir,
      }),
    );

    // Tampered payload or mismatched allowlist SHA MUST fail
    const textV2 = textV1.replace("Synthetic Alpine Peak Expedition", "Updated Alpine Peak Expedition");
    const shaV2 = sha256Text(textV2);
    assert.throws(() =>
      promotePayloadAtomic({
        payloadText: textV2,
        manifest: manifestV1,
        expectedSha256: shaV1,
        targetDir: tmpDir,
      }),
    );
    assert.throws(() =>
      promotePayloadAtomic({
        payloadText: textV2,
        manifest: { ...manifestV1, payload_sha256: shaV2 },
        expectedSha256: shaV2,
        expectedAllowlistSha256: "b".repeat(64),
        targetDir: tmpDir,
      }),
    );

    // Mid-write and post-blob/pre-pointer failures MUST clean temp files and retain v1 pointer
    for (const mode of ["mid_blob_write", "post_blob_pre_pointer"]) {
      assert.throws(() =>
        promotePayloadAtomic({
          payloadText: textV2,
          manifest: { ...manifestV1, payload_sha256: shaV2 },
          expectedSha256: shaV2,
          expectedAllowlistSha256: allowlistSha,
          expectedSlug: RAW.slug,
          targetDir: tmpDir,
          simulateFailure: mode,
        }),
      );
    }
    const leftovers = fs
      .readdirSync(path.join(tmpDir, "blobs", RAW.slug))
      .filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);

    // CAS conflict MUST reject stale expectedPreviousSha256
    assert.throws(() =>
      promotePayloadAtomic({
        payloadText: textV2,
        manifest: { ...manifestV1, payload_sha256: shaV2 },
        expectedSha256: shaV2,
        expectedAllowlistSha256: allowlistSha,
        expectedSlug: RAW.slug,
        expectedPreviousSha256: "0".repeat(64),
        targetDir: tmpDir,
      }),
    );

    const activeAfterFailures = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "pointers", `${RAW.slug}.json`), "utf8"),
    );
    assert.equal(activeAfterFailures.active_sha256, shaV1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI end-to-end extract-and-gate -> promote succeeds and rejects symlink handoff", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "usc-0029-cli-"));
  try {
    const handoff = path.join(tmpDir, "handoff");
    const store = path.join(tmpDir, "store");
    execFileSync(process.execPath, [
      CLI,
      "--stage",
      "extract-and-gate",
      "--raw",
      path.join(DIR, "synthetic-trip-raw.json"),
      "--policy",
      path.join(DIR, "allowlist-policy.json"),
      "--expected-slug",
      RAW.slug,
      "--source-sha",
      "c".repeat(40),
      "--out-dir",
      handoff,
    ]);
    const manifest = JSON.parse(fs.readFileSync(path.join(handoff, "manifest.json"), "utf8"));
    execFileSync(process.execPath, [
      CLI,
      "--stage",
      "promote",
      "--handoff-dir",
      handoff,
      "--expected-slug",
      manifest.slug,
      "--expected-sha256",
      manifest.payload_sha256,
      "--expected-allowlist-sha256",
      manifest.allowlist_sha256,
      "--target-dir",
      store,
    ]);
    const ptr = JSON.parse(fs.readFileSync(path.join(store, "pointers", `${RAW.slug}.json`), "utf8"));
    assert.equal(ptr.active_sha256, manifest.payload_sha256);

    // Symlinked payload.json in handoff MUST be rejected
    const badHandoff = path.join(tmpDir, "bad-handoff");
    fs.mkdirSync(badHandoff);
    fs.symlinkSync(path.join(handoff, "payload.json"), path.join(badHandoff, "payload.json"));
    fs.copyFileSync(path.join(handoff, "manifest.json"), path.join(badHandoff, "manifest.json"));
    assert.throws(() =>
      execFileSync(process.execPath, [
        CLI,
        "--stage",
        "promote",
        "--handoff-dir",
        badHandoff,
        "--expected-sha256",
        manifest.payload_sha256,
        "--target-dir",
        store,
      ]),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
