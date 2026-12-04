import type { JsonObject, JsonSchema, JsonValue } from "../contracts/index.js";

export interface SchemaValidationIssue {
  path: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  issues: SchemaValidationIssue[];
}

function isPlainObject(val: unknown): val is JsonObject {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function resolveRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return isPlainObject(current) ? (current as JsonSchema) : undefined;
}

function validateFormat(value: string, format: string): string | undefined {
  switch (format) {
    case "email":
      return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? undefined : "expected email";
    case "uri":
    case "url":
      try {
        new URL(value);
        return undefined;
      } catch {
        return "expected URI";
      }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
        ? undefined
        : "expected UUID";
    case "date-time":
      return Number.isNaN(Date.parse(value)) ? "expected date-time" : undefined;
    default:
      return undefined;
  }
}

function validateNode(
  value: unknown,
  schema: JsonSchema,
  path: string,
  issues: SchemaValidationIssue[],
  root: JsonSchema,
  depth = 0,
): void {
  if (depth > 32) {
    issues.push({ path, message: "schema nesting too deep" });
    return;
  }

  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref, root);
    if (!resolved) {
      issues.push({ path, message: `unresolved $ref ${schema.$ref}` });
      return;
    }
    validateNode(value, resolved, path, issues, root, depth + 1);
    return;
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      validateNode(value, sub, path, issues, root, depth + 1);
    }
  }

  if (schema.anyOf) {
    const matches = schema.anyOf.some((sub) => {
      const trial: SchemaValidationIssue[] = [];
      validateNode(value, sub, path, trial, root, depth + 1);
      return trial.length === 0;
    });
    if (!matches) {
      issues.push({ path, message: "value does not match any allowed schema" });
    }
  }

  if (schema.oneOf) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      const trial: SchemaValidationIssue[] = [];
      validateNode(value, sub, path, trial, root, depth + 1);
      if (trial.length === 0) matches += 1;
    }
    if (matches !== 1) {
      issues.push({ path, message: `value must match exactly one schema (matched ${matches})` });
    }
  }

  if (schema.enum && !schema.enum.includes(value as never)) {
    issues.push({ path, message: `expected one of [${schema.enum.map(String).join(", ")}]` });
    return;
  }

  if (schema.type === "null") {
    if (value !== null) issues.push({ path, message: "expected null" });
    return;
  }

  if (schema.type === "boolean") {
    if (typeof value !== "boolean") issues.push({ path, message: "expected boolean" });
    return;
  }

  if (schema.type === "string") {
    if (typeof value !== "string") {
      issues.push({ path, message: "expected string" });
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, message: `string length must be >= ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, message: `string length must be <= ${schema.maxLength}` });
    }
    if (schema.pattern !== undefined) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({ path, message: `string must match pattern ${schema.pattern}` });
        }
      } catch {
        // Invalid host-supplied patterns are ignored rather than crashing validation.
      }
    }
    if (schema.format !== undefined) {
      const formatIssue = validateFormat(value, schema.format);
      if (formatIssue) issues.push({ path, message: formatIssue });
    }
    return;
  }

  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({ path, message: `expected ${schema.type}` });
      return;
    }
    if (schema.type === "integer" && !Number.isInteger(value)) {
      issues.push({ path, message: "expected integer" });
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `value must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `value must be <= ${schema.maximum}` });
    }
    return;
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      issues.push({ path, message: "expected array" });
      return;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateNode(value[i], schema.items, `${path}[${i}]`, issues, root, depth + 1);
      }
    }
    return;
  }

  if (schema.type === "object" || schema.properties || schema.required) {
    if (!isPlainObject(value)) {
      issues.push({ path, message: "expected object" });
      return;
    }
    const props = schema.properties ?? {};
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value) || value[reqKey] === undefined) {
          issues.push({ path: `${path}.${reqKey}`, message: "missing required property" });
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          issues.push({ path: `${path}.${key}`, message: "unexpected additional property" });
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value && value[key] !== undefined) {
        validateNode(value[key], propSchema, `${path}.${key}`, issues, root, depth + 1);
      }
    }
  }
}

export function validateJsonSchema(
  value: JsonValue | unknown,
  schema: JsonSchema,
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  validateNode(value, schema, "$", issues, schema);
  return { valid: issues.length === 0, issues };
}
