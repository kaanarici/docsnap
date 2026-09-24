import type { Image } from "./types.ts";

export type MarkdownLink = {
	text: string;
	href: string;
	suffix: string;
	start: number;
	end: number;
	full: string;
};

export function safeMarkdownDestination(value: string) {
	let depth = 0;
	for (const char of value) {
		if (char === "(") depth++;
		else if (char === ")" && depth-- === 0) return encodeParentheses(value);
	}
	return depth === 0 ? value : encodeParentheses(value);
}

export function markdownLinkHrefs(markdown: string, limit?: number): string[] {
	const hrefs: string[] = [];
	if (limit !== undefined && limit <= 0) return hrefs;
	for (const link of markdownLinkSpans(markdown)) {
		if (isImage(markdown, link.start)) continue;
		hrefs.push(link.href);
		if (limit !== undefined && hrefs.length >= limit) break;
	}
	return hrefs;
}

export function markdownImages(markdown: string, limit?: number): Image[] {
	const images: Image[] = [];
	// Every image, inline or by reference, opens with "![".
	if ((limit !== undefined && limit <= 0) || !markdown.includes("!["))
		return images;
	const references = new Map<string, string>();
	for (const { text: block } of markdownReferenceDefinitions(markdown)) {
		const match = /^ {0,3}\[([^\]\n]+)\]:\s*([\s\S]*)$/.exec(block);
		const name = match?.[1];
		const rest = match?.[2];
		// Footnotes ([^note]: text) are not link definitions.
		if (name === undefined || rest === undefined || name.startsWith("^"))
			continue;
		const value = `${rest.trim()})`;
		const destination = markdownDestination(value, 0);
		const label = referenceLabel(name);
		if (destination && !references.has(label))
			references.set(
				label,
				parsedDestination(value.slice(0, destination.hrefEnd)),
			);
	}
	for (const link of markdownLinkSpans(markdown, references)) {
		if (!isImage(markdown, link.start)) continue;
		images.push({ url: link.href, alt: link.text });
		if (limit !== undefined && images.length >= limit) break;
	}
	return images;
}

// Resolves every relative link, image, and reference definition against the
// page's URL, so the Markdown means the same wherever it is read. Links
// within the page (#id) and ones with a scheme stay as they are.
export function absoluteLinks(markdown: string, base: string): string {
	if (!markdown.includes("](") && !markdown.includes("]:")) return markdown;
	const resolve = (href: string) => {
		if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href))
			return undefined;
		try {
			return safeMarkdownDestination(new URL(href, base).href);
		} catch {
			return undefined;
		}
	};
	let out = replaceMarkdownLinks(markdown, (link) => {
		const href = resolve(link.href);
		return href && `[${link.text}](${href}${link.suffix})`;
	});
	if (!referenceDefinition.test(out)) return out;
	// From the last definition back, so earlier offsets stay valid.
	for (const { text, start, end } of markdownReferenceDefinitions(
		out,
	).reverse()) {
		const rewritten = text.replace(
			// Footnotes ([^note]: text) are not link definitions.
			/^( {0,3}\[(?!\^)[^\]\n]+\]:\s*)(<[^>\n]*>|\S+)/,
			(whole, label: string, destination: string) => {
				const href = resolve(
					destination.startsWith("<") ? destination.slice(1, -1) : destination,
				);
				return href ? `${label}${href}` : whole;
			},
		);
		if (rewritten !== text)
			out = out.slice(0, start) + rewritten + out.slice(end);
	}
	return out;
}

const referenceDefinition = /^ {0,3}\[(?!\^)[^\]\n]+\]:/m;

export function markdownReferenceDefinitions(markdown: string) {
	const definitions: Array<{ text: string; start: number; end: number }> = [];
	const codeAt = codeRegionLookup(markdown);
	let consumed = 0;
	for (const match of markdown.matchAll(/^ {0,3}\[[^\]\n]+\]:[^\n]*/gm)) {
		const start = match.index;
		if (start < consumed || codeAt(start)) continue;
		let end = start + match[0].length;
		let next = end + 1;
		const footnote = /^ {0,3}\[\^/.test(match[0]);
		let needsDestination = /^ {0,3}\[[^\]]+\]:\s*$/.test(match[0]);
		while (next < markdown.length) {
			const lineEnd = markdown.indexOf("\n", next);
			const boundary = lineEnd < 0 ? markdown.length : lineEnd;
			const line = markdown.slice(next, boundary);
			if (!line.trim()) {
				next = boundary + 1;
				continue;
			}
			if (
				footnote
					? !/^(?: {4}|\t)/.test(line)
					: !/^[\t ]+\S/.test(line) ||
						(!needsDestination && !/^[\t ]+["'(]/.test(line))
			)
				break;
			end = boundary;
			next = boundary + 1;
			needsDestination = false;
		}
		definitions.push({ text: markdown.slice(start, end), start, end });
		consumed = end;
	}
	return definitions;
}

function referenceLabel(value: string) {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function replaceMarkdownLinks(
	markdown: string,
	replace: (link: MarkdownLink) => string | undefined,
): string {
	let out = "";
	let cursor = 0;
	for (const link of markdownLinkSpans(markdown)) {
		out += markdown.slice(cursor, link.start);
		out += replace(link) ?? link.full;
		cursor = link.end;
	}
	return cursor === 0 ? markdown : out + markdown.slice(cursor);
}

function* markdownLinkSpans(
	markdown: string,
	references?: ReadonlyMap<string, string>,
): Generator<MarkdownLink> {
	const codeAt = codeRegionLookup(markdown);
	let index = 0;
	while (index < markdown.length) {
		const start = findUnescaped(markdown, "[", index);
		if (start === -1) break;
		const region = codeAt(start);
		if (region) {
			index = region.end;
			continue;
		}
		const textEnd = findUnescaped(markdown, "]", start + 1);
		if (textEnd === -1) break;
		if (markdown[textEnd + 1] !== "(") {
			let end = textEnd + 1;
			let label = markdown.slice(start + 1, textEnd);
			if (markdown[end] === "[") {
				const labelEnd = findUnescaped(markdown, "]", end + 1);
				if (labelEnd === -1) {
					index = end + 1;
					continue;
				}
				label = markdown.slice(end + 1, labelEnd) || label;
				end = labelEnd + 1;
			}
			const href = references?.get(referenceLabel(label));
			if (href && isImage(markdown, start))
				yield {
					text: markdown.slice(start + 1, textEnd),
					href,
					suffix: "",
					start,
					end,
					full: markdown.slice(start, end),
				};
			index = end;
			continue;
		}
		const hrefStart = textEnd + 2;
		const hrefFirst = markdown[hrefStart];
		if (hrefFirst === undefined || /[)\s]/.test(hrefFirst)) {
			index = hrefStart + 1;
			continue;
		}
		const destination = markdownDestination(markdown, hrefStart);
		if (!destination) {
			index = textEnd + 1;
			continue;
		}
		const { hrefEnd, end } = destination;
		yield {
			text: markdown.slice(start + 1, textEnd),
			href: parsedDestination(markdown.slice(hrefStart, hrefEnd)),
			suffix: markdown.slice(hrefEnd, end),
			start,
			end: end + 1,
			full: markdown.slice(start, end + 1),
		};
		index = end + 1;
	}
}

// The first target from start that an odd run of backslashes (counted from
// start) does not escape.
function findUnescaped(markdown: string, target: "[" | "]", start: number) {
	for (
		let index = markdown.indexOf(target, start);
		index !== -1;
		index = markdown.indexOf(target, index + 1)
	) {
		let backslashes = 0;
		while (
			index - backslashes - 1 >= start &&
			markdown.charCodeAt(index - backslashes - 1) === 92
		)
			backslashes++;
		if (backslashes % 2 === 0) return index;
	}
	return -1;
}

function markdownDestination(markdown: string, start: number) {
	let depth = 1;
	let hrefEnd: number | undefined;
	let quote = "";
	let backslashes = 0;
	for (let index = start; index < markdown.length; index++) {
		const char = markdown.charAt(index);
		if (index === start && char === "<") {
			const close = markdown.indexOf(">", index + 1);
			if (close < 0 || /[\r\n<]/.test(markdown.slice(index + 1, close)))
				return undefined;
			hrefEnd = close + 1;
			index = close;
			continue;
		}
		if (char === "\\") {
			backslashes++;
			continue;
		}
		const escaped = backslashes % 2 === 1;
		backslashes = 0;
		if (escaped) continue;
		if (hrefEnd !== undefined && (char === '"' || char === "'")) {
			quote = quote === char ? "" : quote || char;
			continue;
		}
		if (quote) continue;
		if (/\s/.test(char)) {
			if (hrefEnd === undefined) {
				if (depth !== 1) return undefined;
				hrefEnd = index;
			}
			continue;
		}
		if (char === "(") depth++;
		if (char !== ")" || --depth > 0) continue;
		return { hrefEnd: hrefEnd ?? index, end: index };
	}
	return undefined;
}

function parsedDestination(value: string) {
	if (value.startsWith("<") && value.endsWith(">"))
		value = value
			.slice(1, -1)
			.replace(/\s/g, (char) => encodeURIComponent(char));
	return safeMarkdownDestination(value.replace(/\\([()])/g, "$1"));
}

const encodeParentheses = (value: string) =>
	value.replaceAll("(", "%28").replaceAll(")", "%29");

function isImage(markdown: string, start: number) {
	if (markdown[start - 1] !== "!") return false;
	let backslashes = 0;
	for (let index = start - 2; markdown[index] === "\\"; index--) backslashes++;
	return backslashes % 2 === 0;
}

type CodeRegion = { start: number; end: number };

// The code region holding a position, for callers whose positions never
// move backward.
function codeRegionLookup(markdown: string) {
	const regions = codeRegions(markdown);
	let next = 0;
	return (position: number): CodeRegion | undefined => {
		let region = regions[next];
		while (region && region.end <= position) region = regions[++next];
		return region && region.start <= position ? region : undefined;
	};
}

function codeRegions(markdown: string): CodeRegion[] {
	const regions: CodeRegion[] = [];
	let inlineEnds: Map<number, number> | undefined;
	const length = markdown.length;
	let index = 0;
	let lineStart = 0;
	while (index < length) {
		const char = markdown[index];
		if (index === lineStart) {
			const fence = fenceAt(markdown, index);
			if (fence) {
				const end = fenceClose(
					markdown,
					fence.bodyStart,
					fence.marker,
					fence.length,
				);
				regions.push({ start: index, end });
				index = end;
				lineStart = end;
				continue;
			}
		}
		if (char === "`") {
			inlineEnds ??= inlineCodeEnds(markdown, index);
			const span = inlineEnds.get(index);
			if (span) {
				regions.push({ start: index, end: span });
				index = span;
				continue;
			}
			do index++;
			while (markdown[index] === "`");
			continue;
		}
		if (char === "\n") lineStart = index + 1;
		index++;
	}
	return regions;
}

type FenceOpening = {
	marker: "`" | "~";
	length: number;
	bodyStart: number;
};

function fenceAt(
	markdown: string,
	lineStart: number,
): FenceOpening | undefined {
	let start = lineStart;
	while (start - lineStart < 3 && markdown[start] === " ") start++;
	const marker = markdown[start];
	if (marker !== "`" && marker !== "~") return undefined;
	let length = 0;
	while (markdown[start + length] === marker) length++;
	if (length < 3) return undefined;
	let bodyStart = start + length;
	while (bodyStart < markdown.length && markdown[bodyStart] !== "\n")
		bodyStart++;
	return { marker, length, bodyStart: bodyStart + 1 };
}

function fenceClose(
	markdown: string,
	from: number,
	marker: "`" | "~",
	openLength: number,
) {
	let lineStart = from;
	while (lineStart < markdown.length) {
		let cursor = lineStart;
		while (cursor - lineStart < 3 && markdown[cursor] === " ") cursor++;
		let run = 0;
		while (markdown[cursor] === marker) {
			run++;
			cursor++;
		}
		if (run >= openLength) {
			const lineEnd = markdown.indexOf("\n", cursor);
			const end = lineEnd === -1 ? markdown.length : lineEnd;
			while (cursor < end && /[ \t\r]/.test(markdown.charAt(cursor))) cursor++;
			if (cursor === end) return lineEnd === -1 ? end : end + 1;
		}
		const next = markdown.indexOf("\n", lineStart);
		if (next === -1) return markdown.length;
		lineStart = next + 1;
	}
	return markdown.length;
}

function inlineCodeEnds(markdown: string, from: number) {
	const ends = new Map<number, number>();
	const previous = new Map<number, number>();
	const runs = /`+/g;
	runs.lastIndex = from;
	for (const run of markdown.matchAll(runs)) {
		const length = run[0].length;
		const start = previous.get(length);
		if (start !== undefined) ends.set(start, run.index + length);
		previous.set(length, run.index);
	}
	return ends;
}

// Markdown lines, each marked as code when it belongs to a fenced block
// (its fences included), with the number of closed blocks and whether the
// last fence was left open.
export function fencedLines(markdown: string) {
	const lines: Array<{ text: string; code: boolean }> = [];
	let fence: string | undefined;
	let blocks = 0;
	for (const text of markdown.split("\n")) {
		const run = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
		if (fence === undefined) {
			fence = run;
			lines.push({ text, code: fence !== undefined });
			continue;
		}
		lines.push({ text, code: true });
		if (
			run &&
			run[0] === fence[0] &&
			run.length >= fence.length &&
			text.trim() === run
		) {
			fence = undefined;
			blocks++;
		}
	}
	return { lines, blocks, unclosed: fence !== undefined };
}
