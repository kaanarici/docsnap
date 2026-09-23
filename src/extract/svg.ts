import { DOMParser } from "linkedom";
import { safeMarkdownDestination } from "../core/markdown.ts";
import type { FetchSuccess } from "../core/types.ts";
import { fileTitle } from "./data.ts";
import type { ExtractedBody } from "./page-record.ts";
import { maxOutputChars, sanitizeText } from "./structured-fallback-shared.ts";

type Node = {
	nodeType: number;
	tagName?: string;
	textContent: string | null;
	childNodes: ArrayLike<Node>;
	parentNode?: Node | null;
	getAttribute?(name: string): string | null;
	querySelector?(selector: string): Node | null;
};

// An SVG image reads as itself and the text drawn in it: its title and
// description, then each text element and HTML label in document order.
export function readSvg(result: FetchSuccess): ExtractedBody | undefined {
	const document = new DOMParser().parseFromString(
		result.body,
		"image/svg+xml",
	);
	const root = document.documentElement as unknown as Node | null;
	if (root?.tagName?.toLowerCase() !== "svg") return undefined;
	const lines: string[] = [];
	const heading = (name: string) => {
		const value = clean(root.querySelector?.(name)?.textContent ?? "");
		return value || undefined;
	};
	const title = heading("title") ?? fileTitle(result.finalUrl);
	const description = heading("desc");
	walk(root, lines);
	const alt = sanitizeText(title).replace(/[[\]\\]/g, "\\$&");
	const markdown = [
		`# ${sanitizeText(title)}`,
		`![${alt}](${safeMarkdownDestination(result.finalUrl)})`,
		description && sanitizeText(description),
		lines.map(sanitizeText).join("\n"),
	]
		.filter(Boolean)
		.join("\n\n");
	const extracted: ExtractedBody = {
		markdown: markdown.slice(0, maxOutputChars),
		extractor: "text",
		title,
		generated: true,
		data: Object.fromEntries(
			["width", "height", "viewBox"].flatMap((name) => {
				const value = root.getAttribute?.(name);
				return value ? [[name, value]] : [];
			}),
		),
	};
	if (markdown.length > maxOutputChars) extracted.truncated = true;
	return extracted;
}

function walk(node: Node, lines: string[]) {
	const label = (element: Node) =>
		lines.push(...htmlText(element).split("\n").map(clean).filter(Boolean));
	for (const child of Array.from(node.childNodes)) {
		const tag = child.tagName?.toLowerCase();
		if (!tag || tag === "title" || tag === "desc" || tag === "style") continue;
		if (tag === "text") lines.push(...textLines(child));
		else if (tag === "foreignobject") label(child);
		else if (tag === "switch") {
			// A switch draws the first child it can: an HTML label, whose text
			// element fallback would only repeat it.
			const html = Array.from(child.childNodes).find(
				(option) => option.tagName?.toLowerCase() === "foreignobject",
			);
			if (html) label(html);
			else walk(child, lines);
		} else walk(child, lines);
	}
}

// A tspan placed at its own x, y, or dy starts a line; others run inline.
function textLines(text: Node): string[] {
	const lines = [""];
	for (const part of Array.from(text.childNodes)) {
		const positioned =
			part.tagName?.toLowerCase() === "tspan" &&
			["x", "y", "dy"].some((name) => part.getAttribute?.(name));
		if (positioned && lines.at(-1)) lines.push("");
		lines[lines.length - 1] += part.textContent ?? "";
	}
	return lines.map(clean).filter(Boolean);
}

// HTML labels (draw.io, Mermaid) break lines at their block elements.
const blockTags = new Set(
	"address article blockquote br dd div dl dt figcaption footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table td th tr ul".split(
		" ",
	),
);

function htmlText(node: Node): string {
	let text = "";
	for (const child of Array.from(node.childNodes)) {
		const tag = child.tagName?.toLowerCase();
		if (!tag) text += child.textContent ?? "";
		else if (blockTags.has(tag)) text += `\n${htmlText(child)}\n`;
		else text += htmlText(child);
	}
	return text;
}

const clean = (value: string) => value.replace(/\s+/g, " ").trim();
