import { type MapOptions, map } from "../index.ts";
import { failureResult, successResult, writeResult } from "./result.ts";

export async function runMap(options: MapOptions, signal?: AbortSignal) {
	const { ok, message, next, warnings, error, ...data } = await map(
		signal ? { ...options, signal } : options,
	);
	if (ok) {
		writeResult(successResult(data, message, next, warnings));
		return;
	}
	writeResult(
		failureResult({
			code: error?.code ?? "MAP_FAILED",
			retryable: error?.retryable ?? false,
			message,
			next,
			details: data,
		}),
	);
	process.exitCode = 1;
}
