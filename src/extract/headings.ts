import { markdownReferenceDefinitions } from "../core/markdown.ts";
import { isInvisibleTextOnly } from "../core/text.ts";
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

// Same-page links whose text is only a glyph ("#", "¶", "§") or invisible
// are permalink chrome. A heading or term keeps the link's target as its id,
// so `{#id}` still names the fragment the page links to; an anchor's own id
// stays in the DOM for --fragment.
export function stripPermalinks(document: Document) {
	for (const anchor of document.querySelectorAll("a[href^='#']")) {
		const text = anchor.textContent?.trim() ?? "";
		if (!permalinkGlyph.test(text) && !isInvisibleTextOnly(text)) continue;
		const owner = anchor.closest("h1,h2,h3,h4,h5,h6,dt");
		const target = safeId(
			decodeFragment(anchor.getAttribute("href")!.slice(1)),
		);
		if (owner && target && !owner.hasAttribute("id")) {
			if (anchor.id === target) {
				anchor.removeAttribute("id");
				owner.setAttribute("id", target);
			} else owner.setAttribute(permalinkIdAttribute, target);
		}
		if (anchor.id) {
			anchor.removeAttribute("href");
			anchor.textContent = "";
		} else anchor.remove();
	}
}

const permalinkGlyph = /^[#¶§🔗⚓]$/u;
const permalinkIdAttribute = "data-docsnap-id";

// The id a heading or definition term is linked by, if the source says.
export function elementId(element: Element): string | undefined {
	return safeId(
		element.getAttribute("id") ??
			element.getAttribute("name") ??
			element.getAttribute(permalinkIdAttribute),
	);
}

export function headingIdFor(element: Element): string | undefined {
	const own = elementId(element);
	if (own) return own;
	// A link wrapping the whole heading names it; a link to another
	// fragment inside the heading text does not.
	const selfLink = element.querySelector("a[href^='#']");
	if (selfLink?.textContent?.trim() === element.textContent?.trim()) {
		const linked = safeId(
			decodeFragment(selfLink!.getAttribute("href")!.slice(1)),
		);
		if (linked) return linked;
	}
	const target = element.querySelector("a[id], span[id], [name]");
	const inner =
		target && safeId(target.getAttribute("id") || target.getAttribute("name"));
	if (inner) return inner;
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
