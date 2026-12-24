import assert from "node:assert/strict";
import test from "node:test";
import { planMapReduce } from "./index.mjs";

test("planMapReduce rejects empty arrays, duplicates, missing s3 creds, and prefix escapes", () => {
  assert.throws(() => planMapReduce({ itemsRaw: "[]" }), /non-empty/);
  assert.throws(() => planMapReduce({ itemsRaw: '["a","a"]' }), /Duplicate/);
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

test("planMapReduce scopes prefix to caller repository and selects transport cleanly", () => {
  const res = planMapReduce({
    itemsRaw: '["skeptical-buyer","design-critic"]',
    repository: "example-org/marketing",
    runId: "42",
    transport: "auto",
    hasS3Creds: true,
  });
  assert.equal(res.transport, "s3-raw");
  assert.equal(res.s3Prefix, "runs/example-org/marketing/42");
  assert.deepEqual(res.items, ["skeptical-buyer", "design-critic"]);
});
