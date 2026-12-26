import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateJsonSchema } from "../scripts/json-schema-2020-12.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("validateJsonSchema (Draft 2020-12 recursive)", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    required: ["schema_version", "items"],
    $defs: {
      entry: {
        type: "object",
        additionalProperties: false,
        required: ["id", "boundary"],
        properties: {
          id: { type: "string", pattern: "^[A-Z]+-[0-9]{4}$" },
          boundary: { type: "string", enum: ["local-only", "sanitized-external-ok", "upstream-ok"] },
        },
      },
    },
    properties: {
      schema_version: { type: "integer", const: 1 },
      items: {
        type: "array",
        minItems: 1,
        items: { $ref: "#/$defs/entry" },
      },
    },
  };

  it("accepts a valid nested instance with $ref", () => {
    const errs = validateJsonSchema(
      { schema_version: 1, items: [{ id: "PRD-0072", boundary: "local-only" }] },
      schema,
    );
    assert.deepEqual(errs, []);
  });

  it("rejects nested pattern, enum, and unknown property errors inside $ref items", () => {
    const errs = validateJsonSchema(
      {
        schema_version: 1,
        items: [{ id: "bad-id", boundary: "public-leaked", extra: true }],
      },
      schema,
    );
    assert.ok(errs.some((e) => e.includes("$.items[0].id") && e.includes("pattern")));
    assert.ok(errs.some((e) => e.includes("$.items[0].boundary") && e.includes("enum")));
    assert.ok(errs.some((e) => e.includes("$.items[0]") && e.includes('unknown property "extra"')));
  });

  it("validates canonical Foundry prd-requirements schema recursively", () => {
    const prdSchema = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "schemas/product/prd-requirements.schema.json"), "utf-8"),
    );
    const bad = { schema_version: 1, unexpected_top: true };
    const errs = validateJsonSchema(bad, prdSchema);
    assert.ok(errs.length > 0);
    assert.ok(errs.some((e) => e.includes("unexpected_top")));
  });
});
