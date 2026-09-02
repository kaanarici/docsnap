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

// Zod types every optional key as `T | undefined`, but a parsed value never
// holds undefined, so the result type drops it to satisfy
// exactOptionalPropertyTypes.
export type Parsed<T> = T extends object
	? { [K in keyof T]: Parsed<Exclude<T[K], undefined>> }
	: T;

export function parseWith<T>(
	schema: z.ZodType<T>,
	value: unknown,
): Parsed<T> | undefined {
	const result = schema.safeParse(value);
	return result.success ? (result.data as Parsed<T>) : undefined;
}

export function isJsonObject(
	value: JsonValue | undefined,
): value is JsonObject {
	return (
		value !== null &&
		value !== undefined &&
		typeof value === "object" &&
		!Array.isArray(value)
	);
}

export function isJsonString(value: JsonValue | undefined): value is string {
	return typeof value === "string";
}

export function isJsonNumber(value: JsonValue | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
