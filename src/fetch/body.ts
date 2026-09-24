import { looksBinary, mediaType, sniffMediaType } from "../core/media.ts";
import type { FetchResult, HttpResponse } from "../core/types.ts";
import { isDocumentPath } from "../core/url.ts";

const documentType =
	/^(?:application\/(?:pdf|rtf|epub\+zip|msword|vnd\.(?:ms-.+|openxmlformats-officedocument\..+|oasis\.opendocument\..+))|text\/(?:csv|rtf|tab-separated-values))$/;
// Types that never carry text. SVG is XML text, and octet-stream is decided
// by the bytes: object stores serve JSON and CSV under it.
const binaryType =
	/^(?:image\/(?!svg\+xml$).+|audio\/.+|video\/.+|font\/.+|application\/(?:zip|gzip|x-gzip|x-tar|x-7z-compressed|vnd\.rar|x-rar-compressed|x-xz|zstd|x-bzip2|wasm|vnd\.sqlite3|x-sqlite3|java-archive|x-msdownload|x-apple-diskimage))$/;

// The response bytes when they must not be decoded as text: documents,
// images, and any other binary payload. Extraction reads them or refuses
// them by type.
export function documentPayload(
	response: HttpResponse,
	body: Uint8Array,
): Uint8Array | undefined {
	const type = mediaType(response.headers.get("content-type"));
	if (sniffMediaType(body)) return body;
	if (type === "text/html" || type === "application/xhtml+xml") return;
	if (
		isDocumentPath(new URL(response.url).pathname) ||
		documentType.test(type) ||
		binaryType.test(type) ||
		looksBinary(body)
	)
		return body;
	return;
}

export function decodeResponseBody(response: HttpResponse, body: Uint8Array) {
	const seen = new Set<string>();
	const candidates = [
		bomEncoding(body),
		charsetFromContentType(response.headers.get("content-type")),
		charsetFromMeta(body),
		"utf-8",
	].filter((candidate): candidate is string => {
		if (!candidate || seen.has(candidate)) return false;
		seen.add(candidate);
		return true;
	});
	for (const encoding of candidates) {
		try {
			return new TextDecoder(encoding, { fatal: true }).decode(body);
		} catch {
			// A label TextDecoder does not know, or bytes that are not in that
			// encoding: the next candidate, and at last UTF-8 with replacements.
		}
	}
	return new TextDecoder().decode(body);
}

export function declaredCharset(contentType: string | null, head: string) {
	return charsetFromContentType(contentType) ?? charsetFromMetaText(head);
}

function bomEncoding(body: Uint8Array): string | undefined {
	if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return "utf-8";
	if (body[0] === 0xff && body[1] === 0xfe) return "utf-16le";
	if (body[0] === 0xfe && body[1] === 0xff) return "utf-16be";
	return undefined;
}

function charsetFromContentType(
	contentType: string | null,
): string | undefined {
	return cleanCharset(
		contentType?.match(/\bcharset\s*=\s*("[^"]+"|'[^']+'|[^;\s]+)/i)?.[1],
	);
}

function charsetFromMeta(body: Uint8Array): string | undefined {
	const head = new TextDecoder("windows-1252").decode(
		body.subarray(0, Math.min(body.length, 4096)),
	);
	return charsetFromMetaText(head);
}

function charsetFromMetaText(head: string) {
	return cleanCharset(
		head.match(
			/<meta\b[^>]*\bcharset\s*=\s*("[^"]+"|'[^']+'|[^\s"'/>]+)/i,
		)?.[1] ??
			head.match(
				/<meta\b[^>]*\bcontent\s*=\s*["'][^"']*\bcharset\s*=\s*([^"'\s;/>]+)/i,
			)?.[1],
	);
}

function cleanCharset(value: string | undefined): string | undefined {
	if (!value) return;
	return value
		.trim()
		.replace(/^["']|["']$/g, "")
		.toLowerCase();
}

// Whether a text response reads as Markdown or as source code, from its
// type, its path, and whether it carries HTML markup.
const markdownContent = /markdown|mdx|text\/plain/i;
const codeTextContent =
	/(?:javascript|typescript|ecmascript|css|shellscript|x-sh|python|x-python|x-sql|sql)/i;
const codeTextPath =
	/\.(?:bash|c|cjs|cpp|css|fish|go|h|hpp|java|js|jsx|kt|kts|mjs|php|py|rb|rs|sh|sql|swift|ts|tsx|zsh)$/i;

export function isMarkdownLike(result: FetchResult): boolean {
	return (
		(!isCodeTextAsset(result) && !hasHtmlMarkup(result.body)) ||
		markdownContent.test(result.contentType)
	);
}

export function isCodeTextAsset(result: FetchResult): boolean {
	return (
		codeTextContent.test(result.contentType) ||
		(!/html/i.test(result.contentType) &&
			codeTextPath.test(new URL(result.finalUrl).pathname))
	);
}

function hasHtmlMarkup(body: string) {
	return /<\/?[a-z][\w:-]*(?:\s|>|\/>)/i.test(body);
}
