import { shortHash } from "../core/hash.ts";
import { safeDecode } from "../core/text.ts";
import { canonicalUrlSearch } from "../core/url.ts";

const maxSegmentChars = 120;
// A path longer than this keeps its leading segments and a hash of the
// whole path: file systems refuse long paths, and URLs can be 16k long.
const maxPathChars = 160;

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
	if (base.length > maxPathChars) {
		let kept = "";
		for (const segment of slugged) {
			const next = kept ? `${kept}/${segment}` : segment;
			if (next.length > maxPathChars) break;
			kept = next;
		}
		base = `${kept || "page"}-${shortHash(url.pathname)}`;
	} else if (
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
