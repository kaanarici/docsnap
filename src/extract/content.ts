import type { FetchResult } from "../core/types.ts";

const markdownContent = /markdown|mdx|text\/plain/i;
const structuredTextContent = /json|ya?ml|xml|toml/i;
const structuredTextPath = /\.(?:json|ya?ml|xml|toml)$/i;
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

export function isStructuredTextAsset(result: FetchResult): boolean {
	if (/xhtml/i.test(result.contentType)) return false;
	if (structuredTextContent.test(result.contentType)) return true;
	return (
		structuredTextPath.test(new URL(result.finalUrl).pathname) &&
		!hasHtmlMarkup(result.body)
	);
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
	const type = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (/shellscript|x-sh/.test(type)) return "bash";
	if (/javascript|ecmascript/.test(type)) return "javascript";
	if (/typescript/.test(type)) return "typescript";
	if (/css/.test(type)) return "css";
	if (/python|x-python/.test(type)) return "python";
	if (/sql/.test(type)) return "sql";
	return "";
}

function hasHtmlMarkup(body: string) {
	return /<\/?[a-z][\w:-]*(?:\s|>|\/>)/i.test(body);
}
