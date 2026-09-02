// The transport raises these on purpose so callers classify by type instead
// of matching error messages.
export class FetchTimeoutError extends Error {}

export class ResponseTooLargeError extends Error {
	constructor(maxBytes: number) {
		super(`response exceeds ${maxBytes} bytes`);
	}
}
