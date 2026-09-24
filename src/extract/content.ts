import { jsonValue } from "../core/json.ts";
import { mediaType } from "../core/media.ts";
import type { FetchResult } from "../core/types.ts";
import { isCodeTextAsset, isMarkdownLike } from "../fetch/body.ts";

// How DocSnap reads a decoded text response. Data formats, feeds,
// notebooks, and SVG images have their own readers; code is fenced as is.
export type SourceFormat =
	| "html"
	| "markdown"
	| "code"
	| "json"
	| "jsonl"
	| "yaml"
	| "toml"
	| "xml"
	| "feed"
	| "notebook"
	| "svg";

const feedTypes = new Set([
	"application/rss+xml",
	"application/atom+xml",
	"application/feed+json",
]);
const jsonLinesTypes = new Set([
	"application/jsonl",
	"application/jsonlines",
	"application/x-jsonlines",
	"application/x-ndjson",
]);
const yamlTypes = new Set([
	"application/yaml",
	"application/x-yaml",
	"text/yaml",
	"text/x-yaml",
]);
const jsonExtensions = new Set([
	"json",
	"jsonc",
	"json5",
	"geojson",
	"webmanifest",
]);
const xmlExtensions = new Set(
	"xml rss atom rdf xsd xsl xslt wsdl kml gpx opml plist xliff xlf".split(" "),
);
// The document roots that make XML a feed: RSS 2.0, Atom, and RSS 1.0.
const feedRoots = /^(?:[\w.-]+:)?(?:rss|feed)$|^rdf:RDF$/;

// A text response's format. Plain text is JSON only if it parses, and the
// parsed value comes along so that the JSON is not parsed twice.
export type DetectedFormat = { format: SourceFormat; json?: unknown };

export function sourceFormat(result: FetchResult): DetectedFormat {
	const type = mediaType(result.contentType);
	const extension =
		new URL(result.finalUrl).pathname
			.match(/\.([a-z0-9]+)$/i)?.[1]
			?.toLowerCase() ?? "";
	// Generic types say nothing; the extension and the bytes decide.
	const generic =
		!type || type === "text/plain" || type === "application/octet-stream";
	// Feeds served as HTML are still feeds; anything else HTML is a page.
	if (type === "text/html" || type === "application/xhtml+xml")
		return {
			format: feedRoots.test(xmlRoot(result.body) ?? "") ? "feed" : "html",
		};
	if (/markdown|mdx/.test(type)) return { format: "markdown" };
	if (type === "application/x-ipynb+json" || extension === "ipynb")
		return { format: "notebook" };
	if (feedTypes.has(type)) return { format: "feed" };
	if (type === "image/svg+xml" || extension === "svg") return { format: "svg" };
	if (
		jsonLinesTypes.has(type) ||
		extension === "jsonl" ||
		extension === "ndjson"
	)
		return { format: "jsonl" };
	const namedJson =
		/^(?:application|text)\/(?:[\w.+-]+\+)?json$/.test(type) ||
		jsonExtensions.has(extension);
	const plain = !namedJson && generic ? jsonText(result.body) : undefined;
	if (namedJson || plain) {
		const format = isJsonFeed(result.body) ? "feed" : "json";
		return plain ? { format, json: plain.value } : { format };
	}
	if (yamlTypes.has(type) || extension === "yaml" || extension === "yml")
		return { format: "yaml" };
	if (type === "application/toml" || extension === "toml")
		return { format: "toml" };
	const namedXml =
		/^(?:application|text)\/(?:[\w.+-]+\+)?xml$/.test(type) ||
		xmlExtensions.has(extension);
	if (namedXml || (generic && /^\uFEFF?\s*</.test(result.body.slice(0, 256)))) {
		const root = xmlRoot(result.body);
		if (root === "svg") return { format: "svg" };
		if (feedRoots.test(root ?? "")) return { format: "feed" };
		// XHTML is a page. Untyped markup is XML only when it declares so.
		if (root === "html") {
			if (!generic) return { format: "html" };
		} else if (namedXml || /^\uFEFF?\s*<\?xml\b/.test(result.body))
			return { format: "xml" };
	}
	if (isCodeTextAsset(result)) return { format: "code" };
	return { format: isMarkdownLike(result) ? "markdown" : "html" };
}

// The name of an XML document's root element, past the declaration,
// comments, processing instructions, and doctype.
function xmlRoot(text: string): string | undefined {
	const skip =
		/^(?:\uFEFF|\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE(?:[^[>]|\[[\s\S]*?\])*>)/i;
	let rest = text.slice(0, 16_384);
	for (let match = skip.exec(rest); match; match = skip.exec(rest))
		rest = rest.slice(match[0].length);
	return /^<([A-Za-z_][\w.:-]*)/.exec(rest)?.[1];
}

// JSON Feed names its version URL in a top-level string, conventionally
// first; a later mention only costs a parse that falls back to JSON.
function isJsonFeed(body: string) {
	return body.slice(0, 4096).includes("jsonfeed.org/version/");
}

// Plain text that is exactly one JSON object or array, parsed.
function jsonText(body: string): { value: unknown } | undefined {
	const start = body.trimStart()[0];
	if (start !== "{" && start !== "[") return undefined;
	const value = jsonValue(body);
	return value === undefined ? undefined : { value };
}

// Code fence languages by file extension.
const extensionLanguages = new Map<string, string>([
	...["bash", "fish", "sh", "zsh"].map((ext) => [ext, "bash"] as const),
	...["cjs", "js", "mjs"].map((ext) => [ext, "javascript"] as const),
	...["kt", "kts"].map((ext) => [ext, "kotlin"] as const),
	...["md", "mdx"].map((ext) => [ext, "markdown"] as const),
	["htm", "html"],
	["py", "python"],
	["rb", "ruby"],
	["rs", "rust"],
	["ts", "typescript"],
	["yml", "yaml"],
	..."c cpp css go h hpp html java json jsx php sql swift toml tsx xml yaml"
		.split(" ")
		.map((ext) => [ext, ext] as const),
]);

const languageNames = new Set(extensionLanguages.values());
export const isLanguageName = (value: string) => languageNames.has(value);

export function languageForPath(path: string): string {
	const extension = path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
	return (extension && extensionLanguages.get(extension)) || "";
}

export function languageFromContentType(contentType: string): string {
	const type = mediaType(contentType);
	if (/shellscript|x-sh/.test(type)) return "bash";
	if (/javascript|ecmascript/.test(type)) return "javascript";
	if (/typescript/.test(type)) return "typescript";
	if (/css/.test(type)) return "css";
	if (/python|x-python/.test(type)) return "python";
	if (/sql/.test(type)) return "sql";
	return "";
}
