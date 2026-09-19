import { markdownReferenceDefinitions } from "../core/markdown.ts";
import type { PageSection } from "../core/types.ts";

// Heading ids make fragment links resolvable inside the corpus. An id comes
// from the source HTML when it has one; otherwise it is the heading's slug,
// written the way Markdown renderers derive it, and always appended as
// " {#id}" so a reader or a grep can find the target without computing it.

const headingLine = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const explicitId = /^(.*?)\s*\{#([^}\s]+)\}$/;
const fenceOpen = /^ {0,3}(`{3,}|~{3,})/;

export function slugify(text: string): string {
	return plainHeadingText(text)
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.trim()
		.replace(/\s+/g, "-");
}

export function headingKey(text: string): string {
	return plainHeadingText(text).toLowerCase().replace(/\s+/g, " ").trim();
}

function plainHeadingText(text: string): string {
	return text
		.replace(explicitId, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[`*_~]+/g, "")
		.replace(/\s*¶\s*$/u, "");
}

export function headingIdFor(element: Element): string | undefined {
	const own = safeId(
		element.getAttribute("id") ?? element.getAttribute("name"),
	);
	if (own) return own;
	const anchor = element.querySelector("a[href^='#'], a[id], span[id], [name]");
	if (anchor) {
		const href = anchor.getAttribute("href");
		const fromHref = href?.startsWith("#") ? decodeFragment(href.slice(1)) : "";
		const linked = safeId(
			fromHref || anchor.getAttribute("id") || anchor.getAttribute("name"),
		);
		if (linked) return linked;
	}
	const parent = element.parentElement;
	if (
		parent &&
		/^(?:section|div|article|header)$/i.test(parent.tagName) &&
		parent.querySelector("h1,h2,h3,h4,h5,h6") === element
	) {
		const inherited = safeId(parent.getAttribute("id"));
		if (inherited) return inherited;
	}
	const previous = element.previousElementSibling;
	if (
		previous &&
		/^(?:a|span)$/i.test(previous.tagName) &&
		!previous.textContent?.trim()
	) {
		return safeId(previous.getAttribute("id") ?? previous.getAttribute("name"));
	}
	return undefined;
}

// Maps normalized heading text to the id found in the DOM, for extractors
// that hand back Markdown without element access.
export function headingIdMap(document: Document): Map<string, string> {
	const ids = new Map<string, string>();
	for (const heading of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
		const id = headingIdFor(heading);
		const key = headingKey(heading.textContent ?? "");
		if (id && key && !ids.has(key)) ids.set(key, id);
	}
	return ids;
}

export function annotateHeadings(
	markdown: string,
	explicit?: ReadonlyMap<string, string>,
): string {
	const used = new Map<string, number>();
	let fence: { marker: string; length: number } | undefined;
	return markdown
		.split("\n")
		.map((line) => {
			const open = line.match(fenceOpen);
			if (fence) {
				if (open && closesFence(line, open[1]!, fence)) fence = undefined;
				return line;
			}
			if (open) {
				fence = { marker: open[1]![0]!, length: open[1]!.length };
				return line;
			}
			const heading = line.match(headingLine);
			if (!heading) return line;
			const hashes = heading[1]!;
			const existing = heading[2]!.match(explicitId);
			const text = existing ? existing[1]! : heading[2]!;
			const wanted =
				existing?.[2] ?? explicit?.get(headingKey(text)) ?? slugify(text);
			const id = uniqueId(wanted || "section", used);
			return `${hashes} ${text} {#${id}}`;
		})
		.join("\n");
}

export function sectionsOf(markdown: string): PageSection[] {
	return sectionBlocks(markdown).map((block) => block.section);
}

export function sectionMarkdown(
	markdown: string,
	id: string,
): string | undefined {
	const blocks = sectionBlocks(markdown);
	const start = blocks.findIndex((block) => block.section.id === id);
	if (start < 0) return undefined;
	const level = blocks[start]!.section.level;
	let end = start + 1;
	while (end < blocks.length && blocks[end]!.section.level > level) end++;
	const selected = blocks
		.slice(start, end)
		.map((block) => block.markdown)
		.join("\n")
		.trimEnd();
	const content: string[] = [];
	let cursor = 0;
	for (const definition of markdownReferenceDefinitions(selected)) {
		content.push(selected.slice(cursor, definition.start));
		cursor = definition.end;
	}
	content.push(selected.slice(cursor));
	const definitions = markdownReferenceDefinitions(markdown);
	return [
		content.join("").trimEnd(),
		...definitions.map((definition) => definition.text),
	].join("\n\n");
}

function sectionBlocks(markdown: string) {
	const sections: Array<{ section: PageSection; markdown: string }> = [];
	let current: PageSection | undefined;
	let buffer: string[] = [];
	let fence: { marker: string; length: number } | undefined;
	const flush = () => {
		const text = buffer.join("\n");
		if (current) {
			current.tokens = estimateTokens(text);
			sections.push({ section: current, markdown: text });
		} else if (text.trim()) {
			sections.push({
				section: {
					heading: "",
					id: "",
					level: 0,
					tokens: estimateTokens(text),
				},
				markdown: text,
			});
		}
		buffer = [];
	};
	for (const line of markdown.split("\n")) {
		const open = line.match(fenceOpen);
		if (fence) {
			if (open && closesFence(line, open[1]!, fence)) fence = undefined;
			buffer.push(line);
			continue;
		}
		if (open) fence = { marker: open[1]![0]!, length: open[1]!.length };
		const heading = fence ? undefined : line.match(headingLine);
		if (!heading) {
			buffer.push(line);
			continue;
		}
		flush();
		const existing = heading[2]!.match(explicitId);
		const text = existing ? existing[1]! : heading[2]!;
		current = {
			heading: text,
			id: existing?.[2] ?? slugify(text),
			level: heading[1]!.length,
			tokens: 0,
		};
		buffer = [line];
	}
	flush();
	return sections;
}

// A word-length heuristic: short words are one token, longer words split
// about every five characters, and every punctuation mark counts as one.
export function estimateTokens(text: string): number {
	let tokens = 0;
	for (const match of text.matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)) {
		const token = match[0];
		tokens += /^[\p{L}\p{N}_]/u.test(token)
			? Math.max(1, Math.ceil(token.length / 5))
			: 1;
	}
	return tokens;
}

function closesFence(
	line: string,
	run: string,
	fence: { marker: string; length: number },
) {
	return (
		run[0] === fence.marker &&
		run.length >= fence.length &&
		/^ {0,3}[`~]+\s*$/.test(line)
	);
}

function uniqueId(wanted: string, used: Map<string, number>) {
	let id = wanted;
	let suffix = used.get(wanted) ?? 1;
	while (used.has(id)) id = `${wanted}-${++suffix}`;
	used.set(wanted, suffix);
	used.set(id, 1);
	return id;
}

function safeId(value: string | null | undefined): string | undefined {
	const id = value?.trim();
	return id && !/[\s{}#]/.test(id) ? id : undefined;
}

function decodeFragment(value: string) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
