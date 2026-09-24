import type { InputErrorCode } from "../core/errors.ts";
import { type FailureKind, failureCanRetry } from "../core/types.ts";

// What happened, and what the agent or person running DocSnap can do next.
export type Outcome = { message: string; next: string; warnings?: string[] };

// The codes a failed command reports, which agents branch on: bad input,
// a cancelled or failed run, and each reason a page could not be read
// (EMPTY also names a crawl that read no pages).
export type ErrorCode =
	| InputErrorCode
	| "CANCELLED"
	| "DOCSNAP_ERROR"
	| "RATE_LIMITED"
	| Uppercase<FailureKind>;

export type Failure = {
	code: ErrorCode;
	retryable: boolean;
	details?: unknown;
};

// Commands that do not stream content print one JSON envelope: results on
// stdout, failures on stderr with a nonzero exit.
export function succeed(outcome: Outcome, data: unknown): void {
	const { message, next, warnings = [] } = outcome;
	process.stdout.write(
		`${JSON.stringify({ ok: true, message, next, data, error: null, warnings })}\n`,
	);
}

export function fail(outcome: Outcome, error: Failure, exitCode = 1): void {
	const { message, next, warnings = [] } = outcome;
	process.stderr.write(
		`${JSON.stringify({ ok: false, message, next, data: null, error, warnings })}\n`,
	);
	process.exitCode ||= exitCode;
}

// Each failure kind's code: the kind in capitals.
const failureCodes = {
	app_shell: "APP_SHELL",
	blocked: "BLOCKED",
	empty: "EMPTY",
	extract: "EXTRACT",
	fetch: "FETCH",
	http: "HTTP",
	not_found: "NOT_FOUND",
	timeout: "TIMEOUT",
	too_large: "TOO_LARGE",
	unsafe_url: "UNSAFE_URL",
	unsupported: "UNSUPPORTED",
} satisfies { [Kind in FailureKind]: Uppercase<Kind> };

// The envelope error for a page that could not be read.
export function pageFailure(
	page: { failureKind: FailureKind; status: number },
	details: unknown,
): Failure {
	const limited = page.status === 429;
	return {
		code: limited ? "RATE_LIMITED" : failureCodes[page.failureKind],
		retryable: limited || failureCanRetry(page.failureKind),
		details,
	};
}
