// The CLI envelope's error codes for input DocSnap cannot act on.
export type InputErrorCode = "INVALID_ARGUMENT" | "UNSUPPORTED_PLATFORM";

export class InputError extends Error {
	constructor(
		message: string,
		readonly next = "Correct the input and retry. Run docsnap --help if the expected argument is unclear.",
		readonly code: InputErrorCode = "INVALID_ARGUMENT",
	) {
		super(message);
	}
}

// The error code (ENOENT, EPIPE, ...) of a thrown value, if it has one.
export function errorCode(error: unknown): string | undefined {
	return error instanceof Error &&
		"code" in error &&
		typeof error.code === "string"
		? error.code
		: undefined;
}

export const isNotFound = (error: unknown) => errorCode(error) === "ENOENT";

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
