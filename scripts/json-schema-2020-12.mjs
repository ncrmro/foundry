/**
 * Zero-dependency recursive JSON Schema Draft 2020-12 validator for Foundry
 * schemas and use-case fixtures.
 *
 * Supports: $ref (internal #/$defs/... pointers), type (string | string[]),
 * const, enum, pattern, minLength, maxLength, minimum, maximum,
 * exclusiveMinimum, exclusiveMaximum, required, properties,
 * additionalProperties (boolean | schema), items, minItems, maxItems,
 * uniqueItems, allOf, anyOf, oneOf, if/then/else.
 */

function resolveRef(ref, rootSchema) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) {
    throw new Error(`Unsupported $ref "${ref}" (only internal #/... refs supported)`);
  }
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  let cur = rootSchema;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object" || !(part in cur)) {
      throw new Error(`Unresolvable $ref "${ref}" at segment "${part}"`);
    }
    cur = cur[part];
  }
  return cur;
}

function matchesType(value, expected) {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return false;
  }
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Recursively validates `instance` against Draft 2020-12 `schema`.
 * Returns an array of human-readable error strings (empty if valid).
 */
export function validateJsonSchema(instance, schema, rootSchema = schema, ptr = "$") {
  const errors = [];
  if (schema === true) return errors;
  if (schema === false) return [`${ptr}: value disallowed by false schema`];
  if (!schema || typeof schema !== "object") return errors;

  let activeSchema = schema;
  if (typeof schema.$ref === "string") {
    const target = resolveRef(schema.$ref, rootSchema);
    const { $ref: _ignored, ...siblings } = schema;
    errors.push(...validateJsonSchema(instance, target, rootSchema, ptr));
    if (Object.keys(siblings).length === 0) return errors;
    activeSchema = siblings;
  }

  if (activeSchema.type !== undefined) {
    const allowed = Array.isArray(activeSchema.type) ? activeSchema.type : [activeSchema.type];
    if (!allowed.some((t) => matchesType(instance, t))) {
      errors.push(`${ptr}: expected type ${allowed.join("|")}, got ${instance === null ? "null" : Array.isArray(instance) ? "array" : typeof instance}`);
      return errors;
    }
  }

  if ("const" in activeSchema && !deepEqual(instance, activeSchema.const)) {
    errors.push(`${ptr}: expected const ${JSON.stringify(activeSchema.const)}, got ${JSON.stringify(instance)}`);
  }

  if (Array.isArray(activeSchema.enum) && !activeSchema.enum.some((v) => deepEqual(instance, v))) {
    errors.push(`${ptr}: value ${JSON.stringify(instance)} not in enum ${JSON.stringify(activeSchema.enum)}`);
  }

  if (typeof instance === "string") {
    if (typeof activeSchema.minLength === "number" && instance.length < activeSchema.minLength) {
      errors.push(`${ptr}: length ${instance.length} < minLength ${activeSchema.minLength}`);
    }
    if (typeof activeSchema.maxLength === "number" && instance.length > activeSchema.maxLength) {
      errors.push(`${ptr}: length ${instance.length} > maxLength ${activeSchema.maxLength}`);
    }
    if (typeof activeSchema.pattern === "string") {
      const re = new RegExp(activeSchema.pattern);
      if (!re.test(instance)) {
        errors.push(`${ptr}: string ${JSON.stringify(instance)} does not match pattern /${activeSchema.pattern}/`);
      }
    }
  }

  if (typeof instance === "number") {
    if (typeof activeSchema.minimum === "number" && instance < activeSchema.minimum) {
      errors.push(`${ptr}: ${instance} < minimum ${activeSchema.minimum}`);
    }
    if (typeof activeSchema.maximum === "number" && instance > activeSchema.maximum) {
      errors.push(`${ptr}: ${instance} > maximum ${activeSchema.maximum}`);
    }
    if (typeof activeSchema.exclusiveMinimum === "number" && instance <= activeSchema.exclusiveMinimum) {
      errors.push(`${ptr}: ${instance} <= exclusiveMinimum ${activeSchema.exclusiveMinimum}`);
    }
    if (typeof activeSchema.exclusiveMaximum === "number" && instance >= activeSchema.exclusiveMaximum) {
      errors.push(`${ptr}: ${instance} >= exclusiveMaximum ${activeSchema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(instance)) {
    if (typeof activeSchema.minItems === "number" && instance.length < activeSchema.minItems) {
      errors.push(`${ptr}: array length ${instance.length} < minItems ${activeSchema.minItems}`);
    }
    if (typeof activeSchema.maxItems === "number" && instance.length > activeSchema.maxItems) {
      errors.push(`${ptr}: array length ${instance.length} > maxItems ${activeSchema.maxItems}`);
    }
    if (activeSchema.uniqueItems === true) {
      const seen = new Set();
      for (let i = 0; i < instance.length; i++) {
        const key = JSON.stringify(instance[i]);
        if (seen.has(key)) {
          errors.push(`${ptr}[${i}]: duplicate item violates uniqueItems`);
        }
        seen.add(key);
      }
    }
    if (activeSchema.items !== undefined) {
      for (let i = 0; i < instance.length; i++) {
        errors.push(...validateJsonSchema(instance[i], activeSchema.items, rootSchema, `${ptr}[${i}]`));
      }
    }
  }

  if (instance !== null && typeof instance === "object" && !Array.isArray(instance)) {
    if (Array.isArray(activeSchema.required)) {
      for (const reqKey of activeSchema.required) {
        if (!(reqKey in instance)) {
          errors.push(`${ptr}: missing required property "${reqKey}"`);
        }
      }
    }
    const props = activeSchema.properties ?? {};
    for (const [k, v] of Object.entries(instance)) {
      if (k in props) {
        errors.push(...validateJsonSchema(v, props[k], rootSchema, `${ptr}.${k}`));
      } else if (activeSchema.additionalProperties === false) {
        errors.push(`${ptr}: unknown property "${k}" (additionalProperties: false)`);
      } else if (activeSchema.additionalProperties && typeof activeSchema.additionalProperties === "object") {
        errors.push(...validateJsonSchema(v, activeSchema.additionalProperties, rootSchema, `${ptr}.${k}`));
      }
    }
  }

  if (activeSchema.if !== undefined) {
    const matches = validateJsonSchema(instance, activeSchema.if, rootSchema, ptr).length === 0;
    const branch = matches ? activeSchema.then : activeSchema.else;
    if (branch !== undefined) errors.push(...validateJsonSchema(instance, branch, rootSchema, ptr));
  }

  if (Array.isArray(activeSchema.allOf)) {
    for (const sub of activeSchema.allOf) {
      errors.push(...validateJsonSchema(instance, sub, rootSchema, ptr));
    }
  }

  if (Array.isArray(activeSchema.anyOf)) {
    const anyMatch = activeSchema.anyOf.some((sub) => validateJsonSchema(instance, sub, rootSchema, ptr).length === 0);
    if (!anyMatch) {
      errors.push(`${ptr}: value did not satisfy anyOf`);
    }
  }

  if (Array.isArray(activeSchema.oneOf)) {
    const matchCount = activeSchema.oneOf.filter((sub) => validateJsonSchema(instance, sub, rootSchema, ptr).length === 0).length;
    if (matchCount !== 1) {
      errors.push(`${ptr}: value matched ${matchCount} branches of oneOf (expected exactly 1)`);
    }
  }

  return errors;
}
