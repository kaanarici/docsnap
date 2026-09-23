// The transport raises these on purpose so callers classify by type instead
// of matching error messages.
export class FetchTimeoutError extends Error {}

export class ResponseTooLargeError extends Error {
	constructor(
		maxBytes: number,
		message = `response exceeds ${maxBytes} bytes`,
	) {
		super(message);
	}
}

export class InvalidResponseError extends Error {}

export class RequestLimitError extends Error {}
