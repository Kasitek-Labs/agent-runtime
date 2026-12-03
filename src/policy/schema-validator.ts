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

function validateNode(
  value: unknown,
  schema: JsonSchema,
  path: string,
  issues: SchemaValidationIssue[],
): void {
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
        validateNode(value[i], schema.items, `${path}[${i}]`, issues);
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
        validateNode(value[key], propSchema, `${path}.${key}`, issues);
      }
    }
  }
}

export function validateJsonSchema(
  value: JsonValue | unknown,
  schema: JsonSchema,
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  validateNode(value, schema, "$", issues);
  return { valid: issues.length === 0, issues };
}
