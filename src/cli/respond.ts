import { type FailureKind, failureCanRetry } from "../core/types.ts";

// What happened, and what the agent or person running DocSnap can do next.
export type Outcome = { message: string; next: string; warnings?: string[] };
export type Failure = { code: string; retryable: boolean; details?: unknown };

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

// The envelope error for a page that could not be read.
export function pageFailure(
	page: { failureKind: FailureKind; status: number },
	details: unknown,
): Failure {
	const limited = page.status === 429;
	return {
		code: limited ? "RATE_LIMITED" : page.failureKind.toUpperCase(),
		retryable: limited || failureCanRetry(page.failureKind),
		details,
	};
}
