import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeMaxParallel, parsePlannedItems, planMapReduce, resolveMapReducePlan } from "./index.mjs";

test("planMapReduce rejects empty arrays, duplicates, invalid max_parallel/data_boundary, missing s3 creds, and prefix escapes", () => {
  assert.throws(() => planMapReduce({ itemsRaw: "[]" }), /non-empty/);
  assert.throws(() => planMapReduce({ itemsRaw: '["a","a"]' }), /Duplicate/);
  assert.throws(() => normalizeMaxParallel(0), /between 1 and 16/);
  assert.throws(() => normalizeMaxParallel(99), /between 1 and 16/);
  assert.throws(() => planMapReduce({ itemsRaw: '["a"]', dataBoundary: "top-secret" }), /Invalid data_boundary/);
  assert.throws(
    () => planMapReduce({ itemsRaw: '["a"]', transport: "s3-raw", hasS3Creds: false }),
    /requires s3_endpoint/,
  );
  assert.throws(
    () => planMapReduce({ itemsRaw: '["a"]', repository: "org/app", s3PrefixOverride: "pages/hijack" }),
    /pages\//,
  );
  assert.throws(
    () => planMapReduce({ itemsRaw: '["a"]', repository: "org/app", s3PrefixOverride: "runs/other/repo/1" }),
    /escapes/,
  );
});

test("planMapReduce scopes prefix, defaults max_parallel=4, and selects transport cleanly", () => {
  const res = planMapReduce({
    itemsRaw: '["skeptical-buyer","design-critic"]',
    repository: "example-org/marketing",
    runId: "42",
    transport: "auto",
    hasS3Creds: true,
    dataBoundary: "internal",
  });
  assert.equal(res.transport, "s3-raw");
  assert.equal(res.s3Prefix, "runs/example-org/marketing/42");
  assert.equal(res.maxParallel, 4);
  assert.equal(res.dataBoundary, "internal");
  assert.deepEqual(res.items, ["skeptical-buyer", "design-critic"]);
});

test("parsePlannedItems extracts bounded unique areas from fenced JSON or objects", () => {
  assert.deepEqual(
    parsePlannedItems('```json\n["market-landscape","technical-risks","market-landscape","pricing"]\n```', 2),
    ["market-landscape", "technical-risks"],
  );
  assert.deepEqual(
    parsePlannedItems(JSON.stringify({ areas: [{ id: "security" }, { id: "latency" }] }), 4),
    ["security", "latency"],
  );
});

test("resolveMapReducePlan runs agentic planner when items is blank and planPrompt is set", async () => {
  const dry = await resolveMapReducePlan({
    itemsRaw: "",
    planPrompt: "Break down the architecture review into areas",
    useCase: "deep-research",
    maxItems: 3,
    maxParallel: 2,
    repository: "example-org/research",
    runId: "plan-1",
  });
  assert.equal(dry.plannedBy, "offline-dry-run");
  assert.equal(dry.maxParallel, 2);
  assert.deepEqual(dry.items, ["area-1", "area-2", "area-3"]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-plan-pi-"));
  const mockPi = path.join(tmpDir, "mock-pi.mjs");
  fs.writeFileSync(
    mockPi,
    `#!/usr/bin/env node
process.stdout.write('["durability","throughput","cost-model"]');
`,
    { mode: 0o755 },
  );
  try {
    const live = await resolveMapReducePlan({
      itemsRaw: "",
      planPrompt: "Identify key research areas for storage architecture",
      useCase: "deep-research",
      target: "storage-rfc",
      maxItems: 4,
      gatewayUrl: "https://ai-gateway.example.com/v1",
      gatewayToken: "tok",
      piBin: mockPi,
      repository: "example-org/research",
      runId: "plan-2",
    });
    assert.equal(live.plannedBy, "live-pi");
    assert.deepEqual(live.items, ["durability", "throughput", "cost-model"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveMapReducePlan forwards the default and custom Pi timeouts", async () => {
  const timeouts = [];
  const runCell = async ({ timeoutMs = undefined }) => {
    timeouts.push(timeoutMs);
    return { status: 200, content: '["durability","throughput"]', usage: {}, attempts: 1, retries: 0, preempted: false };
  };
  const opts = { planPrompt: "Plan a review", gatewayUrl: "https://example.com" };
  await resolveMapReducePlan(opts, runCell);
  await resolveMapReducePlan({ ...opts, timeoutMs: 45_000 }, runCell);
  assert.deepEqual(timeouts, [600_000, 45_000]);
});
