import { replaceMarkdownLinks } from "../core/markdown.ts";
import {
	invisibleTextPattern,
	isInvisibleTextOnly,
	setOf,
	wordCount,
} from "../core/text.ts";
import { languageForPath } from "./content.ts";
import {
	chromeKey,
	isArticleFooterStart,
	isMarkdownChromeLine,
} from "./markdown-chrome.ts";
export function cleanMarkdown(markdown: string): string {
	let fence: Fence | undefined;
	let pendingFenceLanguage = "";
	let componentDepth = 0;
	let bodyWords = 0;
	const lines: string[] = [];
	const sourceLines = stripIndexBanner(stripSourceFrontmatter(markdown)).split(
		"\n",
	);

	// An index walk: iterating entries() slows this per-line loop.
	for (
		let index = 0, rawLine = sourceLines[0];
		rawLine !== undefined;
		rawLine = sourceLines[++index]
	) {
		const line = stripComponentIndent(rawLine, componentDepth);
		if (fence) {
			const finalLine = line.replace(invisibleTextRunPattern, "");
			lines.push(finalLine);
			bodyWords += wordCount(finalLine);
			if (closesFence(line, fence)) fence = undefined;
			continue;
		}
		const component = componentLine(line);
		if (component) {
			if (component.kind === "close")
				componentDepth = Math.max(0, componentDepth - 1);
			if (component.kind === "open") {
				if (component.line !== undefined) {
					lines.push(component.line);
					bodyWords += wordCount(component.line);
				}
				if (!component.selfClosing) componentDepth++;
			}
			continue;
		}

		const opened = openFence(line);
		if (opened) {
			fence = opened.fence;
			lines.push(
				pendingFenceLanguage && fenceHasNoLanguage(opened.line)
					? `${opened.line}${pendingFenceLanguage}`
					: opened.line,
			);
			pendingFenceLanguage = "";
			continue;
		}

		const cleanedLine = stripInvisibleAnchorLinks(
			cleanMarkdownLine(line),
		).replace(/^(#{1,6})[ \t]{2,}/, "$1 ");
		const trimmedLine = cleanedLine.trim();
		if (/^#{1,6}$/.test(trimmedLine)) continue;
		if (horizontalRuleLinePattern.test(trimmedLine)) continue;
		if (isArticleFooterStart(cleanedLine) && bodyWords >= 80) break;
		if (isMarkdownChromeLine(cleanedLine)) continue;
		const finalLine = cleanedLine.replace(invisibleTextRunPattern, "");
		// A language label or filename line just before a code fence names
		// the fence's language. A bare label is dropped even when the fence
		// already declares one.
		const fenceHint = codeFenceHint(finalLine);
		const nextFence =
			fenceHint && nextMeaningfulFence(sourceLines, index, componentDepth);
		const unlabeled = nextFence && fenceHasNoLanguage(nextFence.line);
		if (fenceHint && nextFence && (unlabeled || !fenceHint.keepLine)) {
			if (unlabeled) pendingFenceLanguage = fenceHint.language;
			if (fenceHint.keepLine) {
				lines.push(finalLine);
				bodyWords += wordCount(finalLine);
			}
			continue;
		}
		const linkBlocks = standaloneLinkBlocks(finalLine);
		if (linkBlocks) {
			lines.push(...linkBlocks);
			bodyWords += linkBlocks.reduce((sum, block) => sum + wordCount(block), 0);
		} else {
			lines.push(finalLine);
			bodyWords += wordCount(finalLine);
		}
	}

	const cleaned = dropTrailingSchemaJsonFence(
		lines
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
	);
	return normalizeImageAlt(
		repairBrokenLinkBlocks(repairSphinxSignatureEmphasis(cleaned)),
	);
}

function standaloneLinkBlocks(line: string) {
	if (
		!/^\s*\[[^\]]+]\([^)\n]+\)(?:\s+\[[^\]]+]\([^)\n]+\)){1,}\s*$/.test(line)
	) {
		return undefined;
	}
	return line
		.trim()
		.split(/\s+(?=\[[^\]]+]\()/)
		.map((link) => `- ${link}`);
}

const horizontalRuleLinePattern = /^(?:-{3,}|\*{3,}|_{3,})$/;

function repairSphinxSignatureEmphasis(markdown: string) {
	const lines = markdown.split("\n");
	for (let index = 0; index + 3 < lines.length; index++) {
		if (
			lines[index]?.startsWith("**") &&
			!lines[index]?.endsWith("**") &&
			lines[index + 1] === "" &&
			lines[index + 2] === "**" &&
			lines[index + 3]?.startsWith(":")
		) {
			lines[index] += "**";
			lines.splice(index + 1, 2);
		}
	}
	return lines.join("\n");
}

function repairBrokenLinkBlocks(markdown: string) {
	return markdown
		.replace(
			/^(#{1,6}\s+[^\n[]*[^\s[])(\[[^\]]+]\()/gm,
			// A bracket inside an open code span, as in `dir[Symbol.dispose]()`,
			// is not a link.
			(match, heading: string, link: string) =>
				heading.split("`").length % 2 ? `${heading}\n\n${link}` : match,
		)
		.replace(
			/\[\n+\s*([^\][][\s\S]{0,500}?[^\][])\s*\n+\]\(([^)\n]+)\)/g,
			(_, text: string, href: string) =>
				`[${text.replace(/\s+/g, " ").trim()}](${href})`,
		)
		.replace(/(\]\([^)]+\))(?=\[)/g, "$1\n\n");
}

const codeFenceLanguageNames = setOf(
	"bash|c|csharp|css|go|html|java|javascript|json|js|jsx|kotlin|markdown|php|python|ruby|rust|sql|swift|tsx|typescript|yaml",
	"|",
);

// A filename line stays; a bare language label is dropped.
type FenceHint = { language: string; keepLine: boolean };

function codeFenceHint(line: string): FenceHint | undefined {
	const trimmed = line.trim();
	if (trimmed.length > 24 || /[\s`()[\]{}:;]/.test(trimmed)) return undefined;
	const key = chromeKey(trimmed);
	if (key === "cli" || key === "curl" || key === "shell") {
		return { language: "bash", keepLine: false };
	}
	if (codeFenceLanguageNames.has(key)) {
		return { language: key, keepLine: false };
	}
	const fileLanguage = filenameCodeLanguage(key);
	return fileLanguage ? { language: fileLanguage, keepLine: true } : undefined;
}

function filenameCodeLanguage(key: string) {
	return /^[a-z0-9_.-]+\.[a-z0-9]+$/.test(key)
		? languageForPath(key) || undefined
		: undefined;
}

function nextMeaningfulFence(
	sourceLines: string[],
	index: number,
	componentDepth: number,
) {
	for (
		let cursor = index + 1, source = sourceLines[cursor];
		source !== undefined;
		source = sourceLines[++cursor]
	) {
		const line = cleanMarkdownLine(
			stripComponentIndent(source, componentDepth),
		).trim();
		if (line) return openFence(line);
	}
	return undefined;
}

function fenceHasNoLanguage(line: string) {
	return /^(?:\s*)(?:`{3,}|~{3,})$/.test(line);
}

const headingControlSuffix =
	/^(\s*#{1,6}\s+)(.+?)(?:\s*(?:Expand\s+Collapse|Expand\s+All|Collapse\s+All))\s*$/i;

function stripHeadingControlSuffix(line: string): string {
	const match = headingControlSuffix.exec(line);
	const marker = match?.[1];
	const text = match?.[2];
	if (marker === undefined || text === undefined) return line;
	return `${marker}${text.trimEnd()}`;
}

function cleanMarkdownLine(line: string) {
	const image = markdownImageLine(line);
	if (image !== undefined) return image;
	return stripSelfLinkedHeading(stripHeadingControlSuffix(line))
		.replace(/<\/?([A-Z][A-Za-z0-9]*)(?:\s[^>]*)?>/g, (match, name: string) =>
			name === "CodeStep" ? "" : match,
		)
		.replace(
			/^\s*<\/?(?:svg|path|g|defs|clipPath|rect|circle|line|polyline|polygon|use|source|picture)(?:\s[^>]*)?\/?>\s*$/i,
			"",
		)
		.replace(/(`+|\]\([^)]+\)) +([,.;:!?])/g, "$1$2")
		.replace(/\s*\{\/\*.*?\*\/}\s*/g, " ")
		.trimEnd();
}

const selfLinkedHeading = /^(#{1,6}\s+)\[([^\]]+)]\(([^)]+)\)(.*)$/;

function stripSelfLinkedHeading(line: string): string {
	const href = selfLinkedHeading.exec(line)?.[3];
	return href !== undefined && localHeadingHref(href)
		? line.replace(selfLinkedHeading, "$1$2$4")
		: line;
}

function stripInvisibleAnchorLinks(markdown: string) {
	if (!invisibleAnchorLinkPattern.test(markdown)) return markdown;
	return replaceMarkdownLinks(markdown, (link) =>
		isInvisibleTextOnly(link.text) && localAnchorHref(link.href)
			? ""
			: undefined,
	);
}

function localAnchorHref(href: string) {
	return href.includes("#") && !href.includes(":") && !href.startsWith("//");
}

function localHeadingHref(href: string) {
	return (
		!href.includes(":") &&
		!href.startsWith("//") &&
		(href.startsWith("#") || href.startsWith("./") || href.startsWith("../"))
	);
}

const invisibleTextRunPattern = new RegExp(`${invisibleTextPattern}+`, "gu");
const invisibleAnchorLinkPattern = new RegExp(
	`\\[(?:\\s|${invisibleTextPattern})*\\]\\(`,
	"u",
);

function normalizeImageAlt(markdown: string): string {
	if (!markdown.includes("![")) return markdown;
	let out = "";
	let cursor = 0;
	while (cursor < markdown.length) {
		const open = markdown.indexOf("![", cursor);
		if (open < 0) {
			out += markdown.slice(cursor);
			break;
		}
		const altStart = open + 2;
		const altEnd = markdown.indexOf("](", altStart);
		const srcEnd = altEnd < 0 ? -1 : markdown.indexOf(")", altEnd + 2);
		if (altEnd < 0 || srcEnd < 0) {
			out += markdown.slice(cursor, altStart);
			cursor = altStart;
			continue;
		}
		out += markdown.slice(cursor, altStart);
		const alt = markdown.slice(altStart, altEnd);
		out += isUrlImageAlt(alt, markdown.slice(altEnd + 2, srcEnd))
			? ""
			: cappedAlt(alt);
		out += markdown.slice(altEnd, srcEnd + 1);
		cursor = srcEnd + 1;
	}
	return out;
}

function isUrlImageAlt(alt: string, src: string) {
	const text = alt.replace(/\s+/g, " ").trim();
	return Boolean(
		text && (/^(?:https?:)?\/\//i.test(text) || text === src.trim()),
	);
}

function cappedAlt(alt: string): string {
	if (alt.length <= 250 && !/\n|\s\s/.test(alt)) return alt;
	const collapsed = alt.replace(/\s+/g, " ").trim();
	return collapsed.length > 250 ? `${collapsed.slice(0, 249)}…` : collapsed;
}

type Fence = { marker: "`" | "~"; length: number };
type ComponentLine =
	| { kind: "close" | "drop" }
	| { kind: "open"; line?: string; selfClosing: boolean };

const wrappers = setOf(
	"AccordionGroup|CardGroup|CodeDiagram|CodeGroup|ConsoleBlock|ConsoleBlockMulti|ConsoleLogLine|DeepDive|Diagram|DiagramGroup|Frame|FullWidth|Info|Intro|InlineToc|Note|Pitfall|Recipes|RSC|Sandpack|Solution|Steps|Tabs|Tip|Warning|YouWillLearn",
	"|",
);
const titledBlocks = setOf("Accordion|Card|Step|Tab", "|");

function componentLine(line: string): ComponentLine | undefined {
	const indent = line.match(/^\s*/)?.[0] ?? "";
	if (indent.length > 3) return undefined;

	const trimmed = line.trim();
	if (/^<iframe\b[^>]*\/?>$/i.test(trimmed)) return { kind: "drop" };

	const name = /^<\/?([A-Z][A-Za-z0-9]*)(?:\s[^>]*)?>$/.exec(trimmed)?.[1];
	if (name === undefined) return undefined;

	const wrapped = wrappers.has(name) || titledBlocks.has(name);
	if (!wrapped) return undefined;
	if (trimmed.startsWith("</")) return { kind: "close" };

	const selfClosing = trimmed.endsWith("/>");
	if (titledBlocks.has(name)) {
		const title = attr(trimmed, "title");
		const href = attr(trimmed, "href");
		if (title) {
			return {
				kind: "open",
				line: `${indent}### ${href ? `[${title}](${href})` : title}`,
				selfClosing,
			};
		}
	}

	return { kind: "open", selfClosing };
}

function stripIndexBanner(markdown: string) {
	const lines = markdown.split("\n");
	let offset = 0;
	while (lines[offset]?.trim() === "") offset++;
	const banner = lines
		.slice(offset, offset + 3)
		.map((line) => chromeKey(line.replace(/^>\s*/, "")));
	if (
		banner[0] === "documentation index" &&
		banner[1]?.startsWith("fetch the complete documentation index at: ") &&
		banner[2] ===
			"use this file to discover all available pages before exploring further."
	) {
		return lines.slice(nextBodyLine(lines, offset + 3)).join("\n");
	}
	if (
		/^>\s*For an index of all .+ documentation, see \[[^\]]+]\([^)]+\)\.?$/i.test(
			lines[offset]?.trim() ?? "",
		)
	) {
		return lines.slice(nextBodyLine(lines, offset + 1)).join("\n");
	}
	return markdown;
}

function nextBodyLine(lines: string[], start: number) {
	while (lines[start]?.trim() === "") start++;
	return start;
}
function stripSourceFrontmatter(markdown: string) {
	if (!markdown.startsWith("---\n")) return markdown;
	const close = markdown.indexOf("\n---", 4);
	if (close < 0) return markdown;
	const after = close + 4;
	if (markdown[after] && markdown[after] !== "\n" && markdown[after] !== "\r") {
		return markdown;
	}
	return markdown.slice(after).replace(/^\r?\n/, "");
}

function stripComponentIndent(line: string, depth: number) {
	let stripped = line;
	while (depth-- > 0 && stripped.startsWith("  ")) stripped = stripped.slice(2);
	return stripped;
}

type OpenFence = { line: string; fence: Fence };

function openFence(line: string): OpenFence | undefined {
	const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
	const indent = match?.[1];
	const run = match?.[2];
	const info = match?.[3];
	if (indent === undefined || run === undefined || info === undefined)
		return undefined;

	const marker = run[0];
	if (marker !== "`" && marker !== "~") return undefined;
	if (marker === "`" && info.includes("`")) return undefined;
	const language = /^[A-Za-z0-9_#+.-]+/.exec(info.trim())?.[0] ?? "";
	return {
		line: `${indent}${run}${language}`,
		fence: { marker, length: run.length },
	};
}

function closesFence(line: string, fence: Fence) {
	const trimmed = line.trim();
	return (
		trimmed.startsWith(fence.marker.repeat(fence.length)) &&
		[...trimmed].every((char) => char === fence.marker)
	);
}

function attr(tag: string, name: string) {
	const match = tag.match(new RegExp(`${name}\\s*=\\s*("[^"]*"|'[^']*')`));
	return match?.[1]?.slice(1, -1);
}

function markdownImageLine(line: string) {
	const match = /^(\s*)<img\b([^>]*)\/?>\s*$/i.exec(line);
	const indent = match?.[1];
	const attributes = match?.[2];
	if (indent === undefined || attributes === undefined) return undefined;
	const src = attr(attributes, "src");
	if (!src) return "";
	const alt = attr(attributes, "alt") ?? attr(attributes, "title") ?? "";
	return `${indent}![${alt.replace(/[[\]]/g, "")}](${src})`;
}

function dropTrailingSchemaJsonFence(markdown: string) {
	const lines = markdown.split("\n");
	let end = lines.length - 1;
	while (end >= 0 && lines[end]?.trim() === "") end--;
	if (end < 0 || lines[end]?.trim() !== "```") return markdown;
	let start = end - 1;
	while (start >= 0 && lines[start]?.trim() !== "```json") start--;
	if (start < 0) return markdown;
	const body = lines.slice(start + 1, end).filter((line) => line.trim());
	const schemaJson =
		body.length > 0 &&
		body.every((line) => {
			const trimmed = line.trim();
			return (
				trimmed.startsWith("{") &&
				trimmed.endsWith("}") &&
				/"@context"\s*:\s*"https:\/\/schema\.org"/.test(trimmed)
			);
		});
	return schemaJson ? lines.slice(0, start).join("\n").trimEnd() : markdown;
}
