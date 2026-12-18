import { readFileSync } from "node:fs";
import { Value } from "typebox/value";
import { jtdToJsonSchema } from "./jtd-to-json-schema.ts";

/** A JSON Schema as parsed from JSON: a plain object. */
export type JsonSchema = Record<string, unknown>;

export type SchemaLoad = { ok: true; schema: JsonSchema } | { ok: false; error: string };

export type Validation = { ok: true } | { ok: false; errors: string[] };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads the `--output-schema` flag value: inline JSON, or a file path when the value is not
 * valid JSON. JTD schemas (RFC 8927) are accepted and converted to JSON Schema, as in omp;
 * the result must be an object schema (`"type": "object"`). Never throws: every
 * problem comes back as `{ ok: false, error }`. `readFile` is injectable for tests.
 */
export function loadSchema(value: string, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): SchemaLoad {
  const text = value.trim();
  if (!text) return { ok: false, error: "empty schema" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not inline JSON: treat the value as a file path.
    let fileText: string;
    try {
      fileText = readFile(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `cannot read schema file "${text}": ${reason}` };
    }
    try {
      parsed = JSON.parse(fileText);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `schema file "${text}" is not valid JSON: ${reason}` };
    }
  }

  if (!isPlainObject(parsed)) return { ok: false, error: "schema must be a JSON object" };
  // JTD (or JSON Schema with embedded JTD nodes) converts to JSON Schema; plain JSON Schema passes
  // through unchanged. Same conversion omp's --output-schema applies.
  const converted = jtdToJsonSchema(parsed);
  if (!isPlainObject(converted)) return { ok: false, error: "schema must be a JSON object" };
  if (converted.type !== "object") {
    return { ok: false, error: `schema must be an object schema ("type": "object"), got ${JSON.stringify(converted.type) ?? "no type"}` };
  }
  return { ok: true, schema: converted };
}

/**
 * Validates a value against the schema. Uses TypeBox's `Value` (already in node_modules via
 * pi), which implements standard JSON Schema semantics: `additionalProperties` defaults to
 * allowed unless the schema says `false`, `required` keys must be present, and types, `enum`,
 * `items`, `properties`, `anyOf`/`oneOf`/`allOf`/`not`, formats and the usual keywords are
 * enforced. Strict: no value coercion, so `"42"` does not pass a `number` property.
 */
export function validate(schema: JsonSchema, value: unknown): Validation {
  if (Value.Check(schema, value)) return { ok: true };
  const errors: string[] = [];
  for (const error of Value.Errors(schema, value)) {
    const { path, message } = error as { path?: string; message: string };
    errors.push(`${path && path !== "" ? path : "(root)"}: ${message}`);
  }
  return { ok: false, errors: errors.length > 0 ? errors : ["value does not match the schema"] };
}