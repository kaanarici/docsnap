import { shortHash } from "../core/hash.ts";
import { safeDecode } from "../core/text.ts";
import { canonicalUrlSearch } from "../core/url.ts";
import { hasSensitiveQuery, isSensitiveQueryName } from "../security/url.ts";

const maxSegmentChars = 120;

// Where a page lives in a folder: its URL path under the crawl scope, one
// file per page. The same URL always maps to the same path, so repeated
// crawls rewrite the same files. Segments that cannot be written verbatim
// (uppercase, punctuation, very long) get a short hash of the original path,
// and a query string gets a hash of its own.
export function pageBasePath(raw: string, scope: string): string {
	const url = new URL(raw);
	const path = url.pathname
		.replace(/\/index(?:\.(?:html?|mdx?|txt))?$/i, "/")
		.replace(/\.(?:html?|mdx?|txt)$/i, "");
	const root = scope.endsWith("/") ? scope : `${scope}/`;
	// Scope matching ignores case, as discovery's does; a prefix that differs
	// from the scope only in case still gets a hash, so both spellings keep
	// their own path.
	const prefix = `${path}/`.slice(0, root.length);
	const inside =
		prefix.toLowerCase() === root.toLowerCase()
			? path.slice(root.length)
			: undefined;
	const segments = (inside ?? `_outside/${url.host}${path}`)
		.split("/")
		.filter(Boolean)
		.map(safeDecode);
	const slugged = segments.map(slugSegment);
	let base = slugged.length ? slugged.join("/") : "index";
	if (
		(inside !== undefined && prefix !== root) ||
		slugged.some((segment, index) => segment !== segments[index])
	)
		base += `-${shortHash(url.pathname)}`;
	const query = canonicalUrlSearch(url);
	if (query) base += `-q${shortHash(query)}`;
	return base;
}

function slugSegment(value: string) {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|-+$/g, "")
		.slice(0, maxSegmentChars);
	return slug || "page";
}

// A URL fit to store: credential-like query values are replaced so a folder
// or archive never keeps a signed link's secret.
export function storedUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return raw;
	}
	if (!hasSensitiveQuery(url)) return url.href;
	for (const name of new Set(url.searchParams.keys())) {
		if (isSensitiveQueryName(name)) url.searchParams.set(name, "REDACTED");
	}
	return url.href;
}
