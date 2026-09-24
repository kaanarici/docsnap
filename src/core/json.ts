import type { z } from "zod";

export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export function parseJsonValue(text: string): JsonValue {
	return JSON.parse(text);
}

// The value text holds, or undefined when it is not JSON.
export function jsonValue(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

// The value, when the schema accepts it. Under exactOptionalPropertyTypes,
// a key that may be absent but never undefined takes exactOptional() in the
// schema, not optional().
export function parseWith<T>(
	schema: z.ZodType<T>,
	value: unknown,
): T | undefined {
	const result = schema.safeParse(value);
	return result.success ? result.data : undefined;
}

// Any object but null or an array.
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isJsonObject(
	value: JsonValue | undefined,
): value is JsonObject {
	return isRecord(value);
}

export function isJsonString(value: JsonValue | undefined): value is string {
	return typeof value === "string";
}
