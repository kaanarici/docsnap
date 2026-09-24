import { fencedLines } from "../core/markdown.ts";
import { safeDecode } from "../core/text.ts";

const genericTitles = new Set([
	"docs",
	"documentation",
	"developer docs",
	"developer documentation",
	"api reference",
	"home",
]);

export function titleFromMarkdown(markdown: string, fallback: string): string {
	return (
		cleanTitle(firstMarkdownHeading(markdown, 1) ?? slugTitle(fallback)) ??
		fallback
	);
}

export function titleFromContent(
	markdown: string,
	fallback?: string,
): string | undefined {
	const title = cleanTitle(fallback);
	return (
		firstMarkdownHeading(markdown, 1) ?? title ?? firstMarkdownHeading(markdown)
	);
}

function cleanTitle(value: string | undefined): string | undefined {
	return (
		value
			?.replace(/\s*\{#[^}\s]+\}\s*$/, "")
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/[`*_]+/g, "")
			?.replace(/\s*¶\s*$/u, "")
			.replace(/([a-z])((?:Deprecated|Beta|Preview))$/u, "$1 $2")
			.trim() || undefined
	);
}

// A "# comment" in a code block is code, not a heading.
function firstMarkdownHeading(markdown: string, exactLevel?: number) {
	for (const { text: line, code } of fencedLines(markdown).lines) {
		if (code) continue;
		const match = /^(#{1,3})\s+(.+)$/.exec(line);
		if (!match) continue;
		const [, hashes, text] = match;
		if (exactLevel && hashes?.length !== exactLevel) continue;
		const title = cleanTitle(text);
		if (title && !genericTitle(title)) return title;
	}
	return undefined;
}

function genericTitle(value: string) {
	const title = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	return genericTitles.has(title) || /^[a-z0-9_.-]+ docs?$/.test(title);
}

function slugTitle(value: string) {
	const path =
		URL.parse(value, "https://docsnap.invalid")?.pathname ??
		value.split(/[?#]/)[0] ??
		value;
	const parts = path.split("/").filter(Boolean);
	const last = parts.at(-1);
	const name = (
		last?.replace(/\.(?:mdx?|html?|txt)$/i, "") === "index"
			? parts.at(-2)
			: last
	)?.replace(/\.(?:mdx?|html?|txt)$/i, "");
	return name
		? safeDecode(name)
				.replace(/[-_]+/g, " ")
				.replace(/\b\w/g, (char) => char.toUpperCase())
		: undefined;
}
