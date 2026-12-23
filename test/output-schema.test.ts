import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadSchema, validate } from "../extensions/output-schema/schema.ts";

const throwingRead = (message: string) => () => {
  throw new Error(message);
};

describe("loadSchema", () => {
  it("accepts inline JSON object schemas", () => {
    const loaded = loadSchema('{"type":"object","properties":{"answer":{"type":"number"}},"required":["answer"]}');
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.schema.type).toBe("object");
  });

  it("accepts whitespace around inline JSON", () => {
    expect(loadSchema('  {"type":"object"}  ').ok).toBe(true);
  });

  it("reads the schema from a file path when the value is not JSON", () => {
    const file = '{"type":"object","required":["x"]}';
    const loaded = loadSchema("/tmp/some/schema.json", () => file);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.schema.required).toEqual(["x"]);
  });

  it("reports a missing schema file without throwing", () => {
    const loaded = loadSchema("/nope/schema.json", throwingRead("ENOENT: no such file or directory"));
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("cannot read schema file");
  });

  it.each([
    ["", "empty"],
    ["   ", "empty"],
    ["not json at all", "cannot read schema file"],
    ["{broken", "cannot read schema file"],
    ["[1,2]", "schema must be a JSON object"],
    ["null", "schema must be a JSON object"],
    ["42", "schema must be a JSON object"],
    ['"text"', "schema must be a JSON object"],
    ['{"type":"array","items":{"type":"number"}}', 'schema must be an object schema'],
    ['{"type":"string"}', 'schema must be an object schema'],
    ['{"type":"int32"}', 'schema must be an object schema'],
    ['{}', 'schema must be an object schema'],
  ])("rejects %j with %s", (value, fragment) => {
    const loaded = loadSchema(value, throwingRead("ENOENT"));
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain(fragment);
  });

  it("accepts a JTD object schema and converts it to JSON Schema (as omp does)", () => {
    // JTD has no `required` keyword: `properties` are required by default.
    const loaded = loadSchema('{"properties":{"answer":{"type":"int32"}}}', throwingRead("ENOENT"));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    // The conversion marks the JTD properties required and the object closed.
    expect(loaded.schema.type).toBe("object");
    expect(loaded.schema.required).toEqual(["answer"]);
    expect(loaded.schema.additionalProperties).toBe(false);
    expect(loaded.schema.properties).toEqual({ answer: { type: "integer" } });
  });

  it("separates JTD properties from optionalProperties in the conversion", () => {
    const loaded = loadSchema('{"properties":{"a":{"type":"string"}},"optionalProperties":{"b":{"type":"string"}}}', throwingRead("ENOENT"));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.schema.required).toEqual(["a"]);
    expect(loaded.schema.properties).toEqual({ a: { type: "string" }, b: { type: "string" } });
  });

  it("converts JTD nodes embedded in a JSON Schema", () => {
    const loaded = loadSchema(
      '{"type":"object","properties":{"list":{"type":"array","items":{"optionalProperties":{"x":{"type":"string"}}}}}}',
      throwingRead("ENOENT"),
    );
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.schema.properties).toEqual({
      list: { type: "array", items: { type: "object", properties: { x: { type: "string" } }, additionalProperties: false } },
    });
  });

  it("rejects a JTD ref that is not a string instead of crashing (regression: {ref: {toString: null}})", () => {
    for (const ref of [{ toString: null }, { valueOf: null, toString: null }, 3, null, ["a"]]) {
      const loaded = loadSchema(JSON.stringify({ ref }), throwingRead("ENOENT"));
      expect(loaded.ok).toBe(false);
    }
  });

  it("never throws on JTD-shaped garbage either", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom("elements", "values", "optionalProperties", "properties", "discriminator", "ref", "type", "enum"),
        fc.jsonValue(),
        fc.jsonValue(),
        (key, a, b) => {
          const loaded = loadSchema(JSON.stringify({ [key]: a, other: b }), throwingRead("ENOENT"));
          expect(loaded.ok === false || (loaded.ok && loaded.schema.type === "object")).toBe(true);
        },
      ),
    );
  });

  it("reports a schema file that is not valid JSON", () => {
    const loaded = loadSchema("/tmp/schema.json", () => "{not json");
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("is not valid JSON");
  });

  it("never throws on any garbage input", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.jsonValue().map(JSON.stringify)), (value) => {
        const loaded = loadSchema(value, throwingRead("ENOENT"));
        expect(loaded.ok === false || (loaded.ok && loaded.schema.type === "object")).toBe(true);
      }),
    );
  });
});

describe("validate", () => {
  const objectSchema = {
    type: "object",
    properties: { answer: { type: "number" }, note: { type: "string" } },
    required: ["answer"],
  } as const;

  it("accepts a value that matches", () => {
    expect(validate(objectSchema, { answer: 42 })).toEqual({ ok: true });
    expect(validate(objectSchema, { answer: 42, note: "hi" }).ok).toBe(true);
  });

  it("rejects a missing required key and names it", () => {
    const result = validate(objectSchema, {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain("answer");
  });

  it("is strict: no coercion, extra properties allowed unless forbidden", () => {
    expect(validate(objectSchema, { answer: "42" }).ok).toBe(false);
    expect(validate(objectSchema, { answer: 1, extra: true }).ok).toBe(true);
    const strict = { ...objectSchema, additionalProperties: false };
    expect(validate(strict, { answer: 1, extra: true }).ok).toBe(false);
  });

  it("enforces enum and items", () => {
    const schema = { type: "object", properties: { mode: { enum: ["a", "b"] }, list: { type: "array", items: { type: "number" } } }, required: ["mode", "list"] };
    expect(validate(schema, { mode: "a", list: [1, 2] }).ok).toBe(true);
    expect(validate(schema, { mode: "c", list: [1, 2] }).ok).toBe(false);
    expect(validate(schema, { mode: "a", list: ["x"] }).ok).toBe(false);
  });

  it("enforces the converted JTD types strictly", () => {
    const loaded = loadSchema('{"properties":{"answer":{"type":"int32"}}}', throwingRead("ENOENT"));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(validate(loaded.schema, { answer: 42 }).ok).toBe(true);
    // int32 converts to integer: no coercion, no fractions.
    expect(validate(loaded.schema, { answer: "42" }).ok).toBe(false);
    expect(validate(loaded.schema, { answer: 42.5 }).ok).toBe(false);
    expect(validate(loaded.schema, {}).ok).toBe(false);
  });

  it("never accepts a value missing a required key", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.string({ maxLength: 8 }), { minLength: 2, maxLength: 5 }), (keys) => {
        const schema = {
          type: "object",
          properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
          required: keys,
        };
        const value = Object.fromEntries(keys.slice(1).map((k) => [k, "v"]));
        expect(validate(schema, value).ok).toBe(false);
      }),
    );
  });
});