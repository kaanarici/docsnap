import { errorCode } from "../core/errors.ts";
import type { FailureKind } from "../core/types.ts";
import { UnsafeUrlError } from "../security/url.ts";
import {
	FetchTimeoutError,
	InvalidResponseError,
	RequestLimitError,
	ResponseTooLargeError,
} from "./errors.ts";

// The longest a request waits to be retried. A server that asks for longer
// is not retried: the failure carries the time it asked for instead.
const maxRetryWaitMs = 10_000;

export function retryDelayMs(
	attempt: number,
	retryAfter?: string | null,
	now = Date.now(),
): number {
	const retryAt = retryAtMs(retryAfter, now);
	if (retryAt !== undefined) {
		return Math.min(Math.max(0, retryAt - now), maxRetryWaitMs);
	}
	return Math.min(250 * 2 ** attempt + Math.floor(Math.random() * 80), 2500);
}

// The later of two retry times.
export function laterRetry(
	current: string | undefined,
	candidate: string | undefined,
): string | undefined {
	if (!candidate) return current;
	return !current || Date.parse(candidate) > Date.parse(current)
		? candidate
		: current;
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

// Server errors get two more tries. A rate limit gets one, and only when the
// server names a wait short enough to honor; asking again sooner, or while
// it wants a long pause, is the load it asked to stop.
export function shouldRetry(
	status: number,
	attempt: number,
	retryAfter?: string | null,
	now = Date.now(),
): boolean {
	const retryAt = retryAtMs(retryAfter, now);
	if (retryAt !== undefined && retryAt - now > maxRetryWaitMs) return false;
	if (status === 429) return attempt < 1 && retryAt !== undefined;
	return attempt < 2 && status >= 500;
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
