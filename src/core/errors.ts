export class InputError extends Error {
	constructor(
		message: string,
		readonly next = "Correct the input and retry. Run docsnap --help if the expected argument is unclear.",
		// The CLI envelope's error code.
		readonly code = "INVALID_ARGUMENT",
	) {
		super(message);
	}
}

// The system error code (ENOENT, EPIPE, ...) of a thrown value, if any.
export function errorCode(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

export const isNotFound = (error: unknown) => errorCode(error) === "ENOENT";

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
