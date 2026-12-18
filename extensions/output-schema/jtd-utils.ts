// Adapted from oh-my-pi (https://github.com/can1357/oh-my-pi), MIT License,
// Copyright (c) 2025 Mario Zechner, 2025-2026 Can Bölük, 2026 Stencil Labs, Inc.
/**
 * JSON Type Definition (JTD) primitive types and schema-form guards.
 * @see https://datatracker.ietf.org/doc/html/rfc8927
 */
// isRecord: omp imports it from @oh-my-pi/pi-utils; inlined here to keep the extension self-contained.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export type JTDPrimitive =
	| "boolean"
	| "string"
	| "timestamp"
	| "float32"
	| "float64"
	| "int8"
	| "uint8"
	| "int16"
	| "uint16"
	| "int32"
	| "uint32";

function hasKey<K extends string>(schema: unknown, key: K): schema is Record<K, unknown> {
	return typeof schema === "object" && schema !== null && key in schema;
}

export function isJTDType(schema: unknown): schema is { type: JTDPrimitive } {
	return hasKey(schema, "type");
}

export function isJTDEnum(schema: unknown): schema is { enum: string[] } {
	return hasKey(schema, "enum") && Array.isArray(schema.enum);
}

export function isJTDElements(schema: unknown): schema is { elements: unknown } {
	return hasKey(schema, "elements");
}

export function isJTDValues(schema: unknown): schema is { values: unknown } {
	return hasKey(schema, "values");
}

export function isJTDProperties(
	schema: unknown,
): schema is { properties?: Record<string, unknown>; optionalProperties?: Record<string, unknown> } {
	return hasKey(schema, "properties") || hasKey(schema, "optionalProperties");
}

export function isJTDDiscriminator(
	schema: unknown,
): schema is { discriminator: string; mapping: Record<string, unknown> } {
	return (
		hasKey(schema, "discriminator") &&
		hasKey(schema, "mapping") &&
		typeof schema.discriminator === "string" &&
		isRecord(schema.mapping)
	);
}

// Changed from omp: the ref must be a string, or building "#/$defs/<ref>" can throw
// (an object ref with a null toString cannot be turned into text).
export function isJTDRef(schema: unknown): schema is { ref: string } {
	return hasKey(schema, "ref") && typeof (schema as { ref: unknown }).ref === "string";
}
