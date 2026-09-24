import type { HeaderMap, Validators } from "../core/types.ts";

// The validators to send with a request for a URL, which make it
// conditional.
export type Conditional = (url: string) => Validators | undefined;

// Validators go back to the server verbatim, so only short printable ones
// are kept.
export function isValidatorValue(value: string): boolean {
	return (
		value.length <= 256 &&
		/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)
	);
}

// A response's ETag and Last-Modified, when it sent usable ones.
export function responseValidators(headers: HeaderMap): Validators | undefined {
	const etag = headers.get("etag")?.trim();
	const lastModified = headers.get("last-modified")?.trim();
	const validators: Validators = {};
	if (etag && isValidatorValue(etag)) validators.etag = etag;
	if (lastModified && isValidatorValue(lastModified))
		validators.lastModified = lastModified;
	return validators.etag || validators.lastModified ? validators : undefined;
}

// The headers that ask whether a source changed since the validators.
export function conditionalHeaders(validators: Validators | undefined): {
	"if-none-match"?: string;
	"if-modified-since"?: string;
} {
	return {
		...(validators?.etag ? { "if-none-match": validators.etag } : {}),
		...(validators?.lastModified
			? { "if-modified-since": validators.lastModified }
			: {}),
	};
}
