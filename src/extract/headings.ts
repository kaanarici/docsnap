import { fencedLines, markdownReferenceDefinitions } from "../core/markdown.ts";
import { isInvisibleTextOnly, safeDecode } from "../core/text.ts";
import type { PageSection } from "../core/types.ts";

// Heading ids make fragment links resolvable inside the corpus. An id comes
// from the source HTML when it has one; otherwise it is the heading's slug,
// written the way Markdown renderers derive it, and always appended as
// " {#id}" so a reader or a grep can find the target without computing it.

const headingLine = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const explicitId = /^(.*?)\s*\{#([^}\s]+)\}$/;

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
		const target = linkedId(anchor);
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
	if (
		selfLink &&
		selfLink.textContent?.trim() === element.textContent?.trim()
	) {
		const linked = linkedId(selfLink);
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
	return fencedLines(markdown)
		.lines.map(({ text: line, code }) => {
			const heading = code ? undefined : headingOf(line);
			if (!heading) return line;
			const { hashes, text, id: own } = heading;
			const wanted = own ?? explicit?.get(headingKey(text)) ?? slugify(text);
			const id = uniqueId(wanted || "section", used);
			return `${hashes} ${text} {#${id}}`;
		})
		.join("\n");
}

// A Markdown heading line: its # run, which gives its level, its text, and
// the {#id} it already carries, if any.
type HeadingLine = { hashes: string; text: string; id: string | undefined };

function headingOf(line: string): HeadingLine | undefined {
	if (!line.startsWith("#")) return undefined;
	const match = headingLine.exec(line);
	const hashes = match?.[1];
	const content = match?.[2];
	if (hashes === undefined || content === undefined) return undefined;
	const withId = explicitId.exec(content);
	return {
		hashes,
		text: withId?.[1] ?? content,
		id: withId?.[2],
	};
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
	const section = blocks[start]?.section;
	if (!section) return undefined;
	// The section ends at the next heading of its level or above.
	const end = blocks.findIndex(
		(block, index) => index > start && block.section.level <= section.level,
	);
	const selected = blocks
		.slice(start, end < 0 ? undefined : end)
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
	for (const { text: line, code } of fencedLines(markdown).lines) {
		const heading = code ? undefined : headingOf(line);
		if (!heading) {
			buffer.push(line);
			continue;
		}
		flush();
		current = {
			heading: heading.text,
			id: heading.id ?? slugify(heading.text),
			level: heading.hashes.length,
			tokens: 0,
		};
		buffer = [line];
	}
	flush();
	return sections;
}

// A word-length heuristic: short words are one token, longer words split
// about every five characters, and every punctuation mark counts as one.
// A word is a token per five characters, and every other character that is
// not a space is one. One pass: ASCII by character code, anything else by
// the Unicode letter, number, and space classes, per code point.
export function estimateTokens(text: string): number {
	let tokens = 0;
	let word = 0;
	for (let index = 0; index < text.length; ) {
		const code = text.charCodeAt(index);
		let width = 1;
		let isWord: boolean;
		let isSpace: boolean;
		if (code < 128) {
			isWord =
				(code >= 48 && code <= 57) ||
				(code >= 65 && code <= 90) ||
				(code >= 97 && code <= 122) ||
				code === 95;
			isSpace = code === 32 || (code >= 9 && code <= 13);
		} else {
			width = (text.codePointAt(index) ?? code) > 0xffff ? 2 : 1;
			const char = text.slice(index, index + width);
			isWord = wordCharacter.test(char);
			isSpace = !isWord && spaceCharacter.test(char);
		}
		index += width;
		if (isWord) {
			word += width;
			continue;
		}
		if (word) tokens += Math.ceil(word / 5);
		word = 0;
		if (!isSpace) tokens++;
	}
	return word ? tokens + Math.ceil(word / 5) : tokens;
}

const wordCharacter = /[\p{L}\p{N}_]/u;
const spaceCharacter = /\s/u;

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

// The id a same-page link (#id) points to.
function linkedId(anchor: Element): string | undefined {
	const href = anchor.getAttribute("href");
	return href?.startsWith("#") ? safeId(safeDecode(href.slice(1))) : undefined;
}
