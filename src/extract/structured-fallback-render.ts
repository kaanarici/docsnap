import { jsonValue } from "../core/json.ts";
import { decodeEntities } from "../core/text.ts";
import { isLanguageName } from "./content.ts";
import {
	actsLikeBlock,
	collapseInlineWhitespace,
	escapeTableCell,
	imageMarkdown,
	isElement,
	isLinkDominatedContainer,
	linkText,
	markTruncated,
	maxBacktickRun,
	maxCodeChars,
	maxDirectChildScan,
	maxInlineChars,
	maxTableCells,
	maxTableFrames,
	maxTableRows,
	pushChildFrames,
	pushInline,
	pushNodeChildren,
	removePipes,
	safeHref,
	sanitizeText,
	shouldSkipElement,
	tableBlockTags,
	tagName,
	takeVisit,
	textNode,
	tidyInline,
	type VisitBudget,
	voidTags,
} from "./structured-fallback-shared.ts";

type InlineCheckpoint = { chunks: number; chars: number };
// A node to render, or the closing marker of emphasis opened at checkpoint.
type InlineFrame =
	| { node: Node }
	| { close: string; checkpoint: InlineCheckpoint };
// A node to collect, or text that closes a block.
type TextFrame = { node: Node } | { close: string };

type TableRow = { cells: Element[]; header: boolean };

const frameOf = (node: Node) => ({ node });

export function inlineMarkdown(
	root: Element,
	baseUrl: string,
	budget: VisitBudget,
	options: { skipDefinitionLists?: boolean; skipNestedLists?: boolean } = {},
) {
	const chunks: string[] = [];
	let chars = 0;
	const stack: InlineFrame[] = [{ node: root }];
	const atomicCheckpoints: InlineCheckpoint[] = [];
	const appendInline = (
		parts: string[],
		value: string,
		count: number,
		atomic = false,
	) => {
		const next = pushInline(parts, value, count, atomic);
		if (value && (next - count < value.length || next >= maxInlineChars))
			markTruncated(budget);
		return next;
	};

	// A frame still in hand after the loop means a limit cut the walk short.
	let frame = stack.pop();
	for (
		;
		frame &&
		(chars < maxInlineChars || atomicCheckpoints.length > 0) &&
		takeVisit(budget);
		frame = stack.pop()
	) {
		if ("close" in frame) {
			const { close, checkpoint } = frame;
			atomicCheckpoints.pop();
			const overflow = chars + close.length > maxInlineChars;
			if (overflow) markTruncated(budget);
			// Emphasis around nothing, such as an <i> icon, is dropped.
			const inner = chunks.slice(checkpoint.chunks + 1).join("");
			if (overflow || !inner.trim()) {
				chunks.length = checkpoint.chunks;
				chars = checkpoint.chars;
				if (!overflow && inner) chars = appendInline(chunks, " ", chars);
				continue;
			}
			chars = appendInline(chunks, close, chars, true);
			continue;
		}
		const { node } = frame;
		if (node.nodeType === textNode) {
			chars = appendInline(
				chunks,
				sanitizeText(collapseInlineWhitespace(node.textContent ?? "")),
				chars,
			);
			continue;
		}
		if (!isElement(node)) continue;
		if (
			node !== root &&
			(shouldSkipElement(node) ||
				(!budget.strict && isLinkDominatedContainer(node)))
		) {
			continue;
		}
		const tag = tagName(node);
		if (options.skipDefinitionLists && tag === "dl") continue;
		if (options.skipNestedLists && (tag === "ul" || tag === "ol")) continue;
		if (tag === "br") {
			chars = appendInline(chunks, "\n", chars);
			continue;
		}
		const parent = node.parentNode;
		if (tag === "code" && (!isElement(parent) || tagName(parent) !== "pre")) {
			chars = appendInline(
				chunks,
				inlineCode(collectText(node, maxInlineChars, {}, budget), budget),
				chars,
				true,
			);
			continue;
		}
		if (tag === "a") {
			const text = linkText(
				collectText(node, maxInlineChars, { spaceBlocks: true }, budget),
			);
			const href = safeHref(node.getAttribute("href"), baseUrl);
			chars = appendInline(
				chunks,
				text && href ? `[${text}](${href})` : text,
				chars,
			);
			continue;
		}
		const emphasis =
			tag === "strong" || tag === "b"
				? "**"
				: tag === "em" || tag === "i"
					? "*"
					: "";
		if (emphasis) {
			if (chars + emphasis.length * 2 > maxInlineChars) {
				markTruncated(budget);
				continue;
			}
			const checkpoint = { chunks: chunks.length, chars };
			atomicCheckpoints.push(checkpoint);
			stack.push({ close: emphasis, checkpoint });
			pushChildFrames(stack, node, budget.maxVisits - budget.visits, frameOf);
			chars = appendInline(chunks, emphasis, chars, true);
			continue;
		}
		if (tag === "hr") {
			chars = appendInline(chunks, "\n---\n", chars);
			continue;
		}
		if (tag === "pre") {
			chars = appendInline(
				chunks,
				`\n${codeBlock(node, budget)}\n`,
				chars,
				true,
			);
			continue;
		}
		if (tag === "img") {
			chars = appendInline(chunks, imageMarkdown(node, baseUrl), chars, true);
			continue;
		}
		if (voidTags.has(tag)) continue;
		pushChildFrames(stack, node, budget.maxVisits - budget.visits, frameOf);
	}
	// Emphasis left open by a limit is dropped with everything inside it.
	const outermost = atomicCheckpoints[0];
	if (outermost) chunks.length = outermost.chunks;
	if (frame || atomicCheckpoints.length) markTruncated(budget);
	return tidyInline(chunks.join(""));
}
export function codeBlock(element: Element, budget?: VisitBudget) {
	const source =
		Array.from(element.children).find((child) => tagName(child) === "code") ??
		element;
	// A newline right after the opening tag is not part of the code.
	return codeBlockFromText(
		collectText(source, maxCodeChars, { codeLines: true }, budget).replace(
			/^\r?\n/,
			"",
		),
		codeLanguage(element, source),
		budget,
	);
}

// Sites without a <pre>, such as kotlinlang.org, mark a code block with a
// language attribute on a code-classed element.
export function isCodeContainer(element: Element) {
	return (
		(element.hasAttribute("data-lang") ||
			element.hasAttribute("data-language")) &&
		/code/i.test(element.getAttribute("class") ?? "") &&
		!element.querySelector("pre")
	);
}

function codeBlockFromText(value: string, language = "", budget?: VisitBudget) {
	if (value.length >= maxCodeChars) markTruncated(budget);
	let body = stripLineNumberGutter(value.slice(0, maxCodeChars));
	const stripPresentation =
		!/^(?:html?|xml|svg|jsx|tsx|vue|svelte|astro)$/i.test(language.trim()) &&
		/<font\b[^>]*\bcolor=|<span\b[^>]*\bstyle=|<u\b[^>]*\bstyle=/i.test(body);
	body = (
		stripPresentation
			? decodeEntities(body).replace(/<\/?(?:font|span|u|b)\b[^>]*>/gi, "")
			: body
	).trimEnd();
	if (!body) return "";
	const fence = "`".repeat(Math.max(3, maxBacktickRun(body) + 1));
	return `${fence}${language}\n${body}\n${fence}`;
}

function stripLineNumberGutter(value: string) {
	const lines = value.replace(/\r\n?/g, "\n").split("\n");
	let cursor = 0;
	while (lines[cursor]?.trim() === String(cursor + 1)) cursor++;
	const body = lines.slice(cursor);
	return cursor >= 3 && body.some((line) => /\S/.test(line))
		? body.join("\n").replace(/^\n+/, "")
		: value;
}

export function renderTable(
	table: Element,
	baseUrl: string,
	budget: VisitBudget,
) {
	const collected = collectTableRows(table, budget);
	const [header, ...body] = collected.rows;
	if (collected.invalid || !header || body.length === 0) {
		return tableRowsAsProse(collected.rows, baseUrl, budget);
	}
	const columns = header.cells.length;
	if (
		!header.header ||
		columns === 0 ||
		collected.rows.filter((row) => row.header).length !== 1
	) {
		return tableRowsAsProse(collected.rows, baseUrl, budget);
	}

	const renderedRows: string[][] = [];
	for (const row of body) {
		if (row.header || row.cells.length > columns)
			return tableRowsAsProse(collected.rows, baseUrl, budget);
		const cells = row.cells.map((cell) =>
			escapeTableCell(inlineCellText(cell, baseUrl, budget)),
		);
		while (cells.length < columns) cells.push("");
		renderedRows.push(cells);
	}

	const headerCells = header.cells.map((cell) =>
		escapeTableCell(inlineCellText(cell, baseUrl, budget)),
	);
	return [
		pipeRow(headerCells),
		pipeRow(headerCells.map(() => "---")),
		...renderedRows.map(pipeRow),
	].join("\n");
}

function inlineCode(value: string, budget: VisitBudget) {
	const source = value.replace(/\r\n?/g, "\n").trim();
	if (!source) return "";
	const block = inlineCodeBlock(source, budget);
	if (block) return `\n${block}\n`;
	const code = source.replaceAll("\n", " ");
	const fence = "`".repeat(Math.max(1, maxBacktickRun(code) + 1));
	const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
	return `${fence}${pad}${code}${pad}${fence}`;
}

function inlineCodeBlock(value: string, budget: VisitBudget) {
	if (/^(?:\{|\[)\s/.test(value)) {
		const json = jsonValue(value);
		return json === undefined
			? ""
			: codeBlockFromText(JSON.stringify(json, null, 2), "json", budget);
	}
	if (!/^(?:curl|gh|npm|yarn|pnpm|bun)\b/.test(value)) return "";
	const code = value.replace(/ \\ (?=\S)/g, " \\\n  ");
	return code.length >= 120 || code.includes("\n")
		? codeBlockFromText(code, "bash", budget)
		: "";
}

function collectText(
	root: Element,
	maxChars: number,
	options: { codeLines?: boolean; spaceBlocks?: boolean } = {},
	budget?: VisitBudget,
) {
	const chunks: string[] = [];
	let chars = 0;
	let visits = 0;
	const stack: TextFrame[] = [{ node: root }];
	// A frame still in hand after the loop means a limit cut the walk short.
	let frame = stack.pop();
	for (; frame && chars < maxChars && visits++ < 4_000; frame = stack.pop()) {
		if ("close" in frame) {
			chars = pushCollectedText(chunks, frame.close, chars, maxChars);
			continue;
		}
		const { node } = frame;
		if (node.nodeType === textNode) {
			const value = node.textContent ?? "";
			if (options.codeLines && isCodeMarkupWhitespace(node, value)) continue;
			chars = pushCollectedText(chunks, value, chars, maxChars);
			continue;
		}
		if (!isElement(node) || (node !== root && shouldSkipElement(node))) {
			continue;
		}
		const tag = tagName(node);
		if (options.codeLines && tag === "br") {
			if (!chunks.at(-1)?.endsWith("\n"))
				chars = pushCollectedText(chunks, "\n", chars, maxChars);
			continue;
		}
		if (node !== root) {
			if (options.codeLines && breaksCodeLine(node, tag)) {
				stack.push({ close: "\n" });
			} else if (options.spaceBlocks && actsLikeBlock(node)) {
				chars = pushCollectedText(chunks, " ", chars, maxChars);
				stack.push({ close: " " });
			}
		}
		pushChildFrames(stack, node, 4_000 - visits, frameOf);
	}
	if (frame || chars >= maxChars || visits >= 4_000) markTruncated(budget);
	return chunks.join("");
}

const breaksCodeLine = (element: Element, tag: string) =>
	/^(?:div|p)$/.test(tag) &&
	!/(?:^|;)\s*display\s*:\s*inline(?:\s|;|$)/i.test(
		element.getAttribute("style") ?? "",
	);

function pushCollectedText(
	chunks: string[],
	value: string,
	chars: number,
	maxChars: number,
) {
	const chunk = value.slice(0, maxChars - chars);
	chunks.push(chunk);
	return chars + chunk.length;
}

function isCodeMarkupWhitespace(node: Node, value: string) {
	const parent = node.parentNode;
	return (
		/^\s+$/.test(value) &&
		isElement(parent) &&
		Array.from(parent.children).some((child) =>
			/^(?:div|p)$/.test(tagName(child)),
		)
	);
}

// The language a code block declares: a language-, lang- or highlight-
// class, or MDN's "brush: js", on the block or a close wrapper; a
// data-lang wrapper holding only this block; a bare language class such as
// rustdoc's pre.rust; or a filename just before the block.
function codeLanguage(block: Element, source: Element) {
	let wrapper: Element | undefined;
	for (
		let node: Element | null = source, depth = 0;
		node && depth < 8;
		node = node.parentElement, depth++
	) {
		const declared =
			depth < 4 &&
			(node.getAttribute("class") ?? "").match(
				/(?:^|\s)(?:(?:language|lang|highlight(?:-source)?)-|brush:\s*)([A-Za-z0-9_#+.-]{1,32})(?=$|[\s;])/,
			)?.[1];
		if (declared && declared !== "default") return declared;
		if (
			!wrapper &&
			(node.hasAttribute("data-lang") || node.hasAttribute("data-language"))
		)
			wrapper = node;
	}
	const attribute =
		wrapper && wrapper.querySelectorAll("pre").length <= 1
			? (wrapper.getAttribute("data-lang") ??
				wrapper.getAttribute("data-language"))
			: undefined;
	if (attribute && /^[A-Za-z0-9_#+.-]{1,32}$/.test(attribute)) return attribute;
	return (
		`${source.getAttribute("class") ?? ""} ${block.getAttribute("class") ?? ""}`
			.split(/\s+/)
			.find(isLanguageName) ?? adjacentCodeLanguage(block)
	);
}

function adjacentCodeLanguage(element: Element) {
	const extension = /\.((?:[cm]?[jt]sx?)|css|html|json|md)(?=[A-Z\s]|$)/i.exec(
		(element.previousElementSibling?.textContent ?? "").slice(0, 240),
	)?.[1];
	return extension?.toLowerCase() ?? "";
}

function collectTableRows(table: Element, budget: VisitBudget) {
	const rows: TableRow[] = [];
	let invalid = false;
	const stack: Array<{ node: Node; inHead: boolean }> = [
		{ node: table, inHead: false },
	];
	let frames = 1;

	let frame = stack.pop();
	for (
		;
		frame && rows.length < maxTableRows && takeVisit(budget);
		frame = stack.pop()
	) {
		if (!isElement(frame.node)) continue;
		const element = frame.node;
		const tag = tagName(element);
		if (element !== table && tag === "table") {
			invalid = true;
			continue;
		}
		const inHead = frame.inHead || tag === "thead";
		if (tag === "tr") {
			const cells = directTableCells(element, budget);
			if (cells.invalid) invalid = true;
			if (cells.cells.length > 0) {
				rows.push({
					cells: cells.cells,
					header: inHead || cells.cells.every((cell) => tagName(cell) === "th"),
				});
			}
			continue;
		}
		const children = element.childNodes;
		for (let index = children.length - 1; index >= 0; index--) {
			if (frames >= maxTableFrames) {
				invalid = true;
				markTruncated(budget);
				break;
			}
			const child = children[index];
			if (child) {
				stack.push({ node: child, inHead });
				frames++;
			}
		}
	}

	if (frame) markTruncated(budget);
	return { invalid, rows };
}

function directTableCells(row: Element, budget: VisitBudget) {
	const cells: Element[] = [];
	let invalid = false;
	if (row.children.length > maxDirectChildScan) markTruncated(budget);
	for (const child of Array.from(row.children).slice(0, maxDirectChildScan)) {
		if (cells.length >= maxTableCells) {
			markTruncated(budget);
			return { cells, invalid: true };
		}
		const tag = tagName(child);
		if (tag !== "td" && tag !== "th") continue;
		if (
			child.hasAttribute("colspan") ||
			child.hasAttribute("rowspan") ||
			!isInlineOnlyCell(child)
		) {
			invalid = true;
		}
		cells.push(child);
	}
	return { cells, invalid };
}

function isInlineOnlyCell(cell: Element) {
	const stack: Node[] = [cell];
	let visits = 0;
	for (let node = stack.pop(); node && visits++ < 2_000; node = stack.pop()) {
		if (!isElement(node)) continue;
		if (node !== cell && tableBlockTags.has(tagName(node))) return false;
		pushNodeChildren(stack, node, 2_000 - visits);
	}
	return true;
}

const inlineCellText = (cell: Element, baseUrl: string, budget: VisitBudget) =>
	inlineMarkdown(cell, baseUrl, budget).trim().replaceAll("\n", " ");

function tableRowsAsProse(
	rows: TableRow[],
	baseUrl: string,
	budget: VisitBudget,
) {
	const lines: string[] = [];
	for (const row of rows.slice(0, maxTableRows)) {
		const line = row.cells
			.map((cell) => removePipes(inlineCellText(cell, baseUrl, budget)))
			.filter(Boolean)
			.join(" - ");
		if (line) lines.push(line);
	}
	return lines.join("\n");
}

const pipeRow = (cells: string[]) => `| ${cells.join(" | ")} |`;
