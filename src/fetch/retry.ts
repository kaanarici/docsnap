import { errorCode } from "../core/errors.ts";
import type { FailureKind } from "../core/types.ts";
import { UnsafeUrlError } from "../security/url.ts";
import {
	FetchTimeoutError,
	InvalidResponseError,
	RequestLimitError,
	ResponseTooLargeError,
} from "./errors.ts";

export function retryDelayMs(
	attempt: number,
	retryAfter?: string | null,
	now = Date.now(),
): number {
	const retryAt = retryAtMs(retryAfter, now);
	if (retryAt !== undefined) {
		return Math.min(Math.max(0, retryAt - now), 10_000);
	}
	return Math.min(250 * 2 ** attempt + Math.floor(Math.random() * 80), 2500);
}

export function retryAtFromHeader(
	retryAfter?: string | null,
	now = Date.now(),
): string | undefined {
	const retryAt = retryAtMs(retryAfter, now);
	return retryAt === undefined ? undefined : new Date(retryAt).toISOString();
}

function retryAtMs(retryAfter: string | null | undefined, now: number) {
	const value = retryAfter?.trim();
	if (!value) return;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) {
		if (!Number.isSafeInteger(seconds) || seconds < 0) return;
		const retryAt = now + seconds * 1000;
		return Number.isFinite(retryAt) && retryAt <= 8.64e15 ? retryAt : undefined;
	}
	const retryAt = Date.parse(value);
	return Number.isFinite(retryAt) ? retryAt : undefined;
}

export function shouldRetry(status: number, attempt: number): boolean {
	return attempt < 2 && (status === 429 || status >= 500);
}

// Network errors get two more tries; a timeout gets exactly one, so a hung
// host costs at most two idle windows. Refused connections, oversized
// responses, and unsafe URLs never retry.
export function shouldRetryThrown(cause: unknown, attempt: number): boolean {
	if (cause instanceof FetchTimeoutError) return attempt < 1;
	return (
		attempt < 2 &&
		cause instanceof Error &&
		!(cause instanceof ResponseTooLargeError) &&
		!(cause instanceof InvalidResponseError) &&
		!(cause instanceof RequestLimitError) &&
		!(cause instanceof UnsafeUrlError) &&
		errorCode(cause) !== "ECONNREFUSED"
	);
}

export function thrownFetchKind(cause: unknown): FailureKind {
	if (cause instanceof FetchTimeoutError) return "timeout";
	if (cause instanceof UnsafeUrlError) return "unsafe_url";
	if (cause instanceof ResponseTooLargeError) return "too_large";
	return "fetch";
}
