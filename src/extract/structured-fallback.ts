import { wordCount } from "../core/text.ts";
import { elementId, headingIdFor } from "./headings.ts";
import {
	codeBlock,
	inlineMarkdown,
	isCodeContainer,
	renderTable,
} from "./structured-fallback-render.ts";
import {
	actsLikeBlock,
	collapseInlineWhitespace,
	collapseWhitespace,
	countTextChars,
	imageMarkdown,
	isElement,
	isHeading,
	isLinkDominatedContainer,
	isThemeImageTwin,
	markTruncated,
	maxDirectChildScan,
	maxListDepth,
	maxListItems,
	maxOutputChars,
	maxSerializeVisits,
	pushNodeChildren,
	sanitizeText,
	shouldSkipElement,
	tagName,
	takeVisit,
	textNode,
	tidyInline,
	type VisitBudget,
	voidTags,
} from "./structured-fallback-shared.ts";

type OutputState = { chars: number; truncated: boolean };

const anchorId = /^[\w.:@+-]+$/u;

export function structuredFallback(document: Document, baseUrl: string) {
	const root = document.body ?? document.documentElement;
	if (!root) return { markdown: "", truncated: false };

	const candidates = Array.from(
		document.querySelectorAll("main,[role=main],article"),
	).filter((candidate) => !shouldSkipElement(candidate));
	const semanticArticles = candidates.filter(isSemanticArticle);
	const selectedCandidates =
		semanticArticles.length > 0 ? semanticArticles : candidates;
	let best: { markdown: string; score: number; truncated: boolean } | undefined;
	for (const candidate of selectedCandidates.length > 0
		? selectedCandidates
		: [root]) {
		const serialized = serializeRoot(candidate, baseUrl);
		const markdown = serialized.markdown.trim();
		const stats = markdownStats(markdown);
		const contentIndex =
			candidate !== root &&
			Boolean(candidate.querySelector("h1")) &&
			candidate.querySelectorAll("a").length >= 5;
		const limit =
			candidate === root
				? 0.5
				: contentIndex
					? 1
					: markdown.length >= 2_000
						? 0.99
						: 0.8;
		const minText = /^```/m.test(markdown) ? 20 : 40;
		const score = stats.text - stats.linked;
		if (
			stats.text >= minText &&
			stats.linked / Math.max(1, stats.text) <= limit &&
			wordCount(markdown) >= 3 &&
			(!best || score > best.score)
		) {
			best = { markdown, score, truncated: serialized.truncated };
		}
	}
	return {
		markdown: best?.markdown ?? "",
		truncated: best?.truncated ?? false,
	};
}

function isSemanticArticle(candidate: Element) {
	if (tagName(candidate) !== "article") return false;
	if (!candidate.querySelector("h1")) return false;
	const prose = Array.from(candidate.querySelectorAll("p"))
		.map((paragraph) => paragraph.textContent ?? "")
		.join(" ");
	return wordCount(prose) >= 20;
}

function markdownStats(markdown: string) {
	let linked = 0;
	const text = markdown
		.replace(/!\[[^\]]*]\([^)]+\)/g, "")
		.replace(/\[([^\]]+)]\([^)]+\)/g, (_match, label) => {
			linked += countTextChars(label);
			return label;
		})
		.replace(/[#*_`>|~-]/g, "");
	return { linked, text: countTextChars(text) };
}

export function serializeRoot(root: Element, baseUrl: string, strict = false) {
	const blocks: string[] = [];
	const output: OutputState = { chars: 0, truncated: false };
	const budget: VisitBudget = {
		visits: 0,
		maxVisits: maxSerializeVisits,
		strict,
	};
	const stack: Node[] = [root];

	while (stack.length > 0 && takeVisit(budget)) {
		const node = stack.pop()!;
		if (node.nodeType === textNode) {
			appendBlock(
				blocks,
				sanitizeText(collapseWhitespace(node.textContent ?? "")),
				output,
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
		const block = renderElement(node, tag, baseUrl, budget);
		if (block !== undefined) {
			appendBlock(blocks, block, output);
			continue;
		}
		if (voidTags.has(tag)) continue;
		if (hasBlockChild(node)) {
			pushNodeChildren(stack, node, budget.maxVisits - budget.visits);
		} else {
			appendBlock(blocks, inlineMarkdown(node, baseUrl, budget), output);
		}
	}

	return {
		markdown: (strict ? blocks : dropStandaloneChromeBlocks(blocks)).join(
			"\n\n",
		),
		truncated:
			output.truncated ||
			budget.truncated === true ||
			budget.visits >= budget.maxVisits ||
			stack.length > 0,
	};
}

function renderElement(
	element: Element,
	tag: string,
	baseUrl: string,
	budget: VisitBudget,
) {
	if (isHeading(tag)) {
		const text = inlineMarkdown(element, baseUrl, budget).trim();
		const id = headingIdFor(element);
		return `${"#".repeat(Number(tag[1]))} ${text}${id ? ` {#${id}}` : ""}`;
	}
	// An empty span or anchor with an id is a link target (Sphinx labels,
	// module targets); keep it so fragment links to it resolve.
	if ((tag === "span" || tag === "a") && !element.textContent?.trim()) {
		const id = element.getAttribute("id") ?? element.getAttribute("name");
		return id && anchorId.test(id) ? `<a id="${id}"></a>` : undefined;
	}
	const common = commonBlock(element, tag, baseUrl, budget);
	if (common !== undefined) return common;
	if (tag === "ul" || tag === "ol")
		return renderList(element, tag === "ol", baseUrl, budget);
	if (tag === "li")
		return inlineMarkdown(element, baseUrl, budget, { skipNestedLists: true });
	if (tag === "hr") return "---";
	if (tag === "img") return imageMarkdown(element, baseUrl);
	if (element.getAttribute("data-as") === "p")
		return inlineMarkdown(element, baseUrl, budget);
	return undefined;
}

function commonBlock(
	element: Element,
	tag: string,
	baseUrl: string,
	budget: VisitBudget,
) {
	if (tag === "p") return inlineMarkdown(element, baseUrl, budget);
	if (tag === "pre" || isCodeContainer(element))
		return codeBlock(element, budget);
	if (tag === "table") return renderTable(element, baseUrl, budget);
	if (tag === "blockquote")
		return quoteBlock(inlineMarkdown(element, baseUrl, budget));
	if (tag === "dl") return renderDefinitionList(element, baseUrl, budget);
	return undefined;
}

function renderDefinitionList(
	list: Element,
	baseUrl: string,
	budget: VisitBudget,
) {
	const lines: string[] = [];
	const stack: Node[] = [];
	const ddHasTerm = new Map<Element, boolean>();
	if (list.childNodes.length > maxDirectChildScan) markTruncated(budget);
	pushNodeChildren(stack, list, maxDirectChildScan);
	while (stack.length > 0 && lines.length < maxListItems && takeVisit(budget)) {
		const child = stack.pop()!;
		if (!isElement(child)) continue;
		const tag = tagName(child);
		if (tag !== "dt" && tag !== "dd") {
			if (child.childNodes.length > maxDirectChildScan) markTruncated(budget);
			pushNodeChildren(stack, child, maxDirectChildScan);
			continue;
		}
		// A description with paragraphs, lists or code keeps them as blocks.
		const text = (
			tag === "dd" && hasBlockChild(child)
				? renderListItemContent(child, baseUrl, budget, true)
				: inlineMarkdown(child, baseUrl, budget, { skipDefinitionLists: true })
		).trim();
		if (tag === "dt") {
			const id = elementId(child);
			if (text) lines.push(`**${text}**${id ? ` {#${id}}` : ""}`);
			for (
				let sibling = child.nextElementSibling;
				sibling && tagName(sibling) === "dd";
				sibling = sibling.nextElementSibling
			)
				ddHasTerm.set(sibling, Boolean(text));
		} else if (text) {
			lines.push(ddHasTerm.get(child) ? `: ${text}` : text);
			// Separate a multi-paragraph description from the next term.
			if (text.includes("\n\n")) lines.push("");
		}
		pushNestedDefinitionLists(stack, child, budget);
	}
	if (stack.length) markTruncated(budget);
	return lines.join("\n");
}

function pushNestedDefinitionLists(
	stack: Node[],
	element: Element,
	budget: VisitBudget,
) {
	const found: Element[] = [];
	const scan = Array.from(element.children).reverse();
	while (scan.length > 0 && found.length < maxListItems && takeVisit(budget)) {
		const node = scan.pop()!;
		const tag = tagName(node);
		if (tag === "dl") found.push(node);
		// A list renders its own nested definitions.
		else if (tag !== "ul" && tag !== "ol")
			scan.push(...Array.from(node.children).reverse());
	}
	if (scan.length) markTruncated(budget);
	for (const node of found.reverse()) stack.push(node);
}

function renderList(
	list: Element,
	ordered: boolean,
	baseUrl: string,
	budget: VisitBudget,
) {
	const lines: string[] = [];
	const stack = [
		{
			items: directListItems(list, budget),
			ordered,
			depth: 0,
			next: 0,
			indent: "",
		},
	];

	while (stack.length > 0 && takeVisit(budget)) {
		const frame = stack[stack.length - 1]!;
		if (frame.next >= frame.items.length) {
			stack.pop();
			continue;
		}
		const item = frame.items[frame.next]!;
		frame.next++;
		const marker = frame.ordered ? `${frame.next}. ` : "- ";
		const childIndent =
			frame.indent +
			(frame.depth >= maxListDepth ? "" : " ".repeat(marker.length));
		const text =
			renderListItemContent(item, baseUrl, budget) ||
			inlineMarkdown(item, baseUrl, budget, { skipNestedLists: true }).trim();
		lines.push(...listItemLines(frame.indent, marker, text));
		for (const child of directNestedLists(item, budget).reverse()) {
			stack.push({
				items: directListItems(child, budget),
				ordered: tagName(child) === "ol",
				depth: frame.depth + 1,
				next: 0,
				indent: childIndent,
			});
		}
	}

	return lines.join("\n");
}

// A list item's or description's content as blocks. A list item's nested
// lists, and a description's nested definition lists, are rendered by the
// caller.
function renderListItemContent(
	root: Element,
	baseUrl: string,
	budget: VisitBudget,
	description = false,
) {
	const blocks: string[] = [];
	// Text keeps the source's own spacing, so "(" meets <code>if</code>
	// without a space, as it does in the inline renderer.
	const inline: string[] = [];
	const flushInline = () => {
		const text = tidyInline(inline.splice(0).join(""));
		if (text) blocks.push(text);
	};
	const pushBlock = (value: string) => {
		const clean = value.trim();
		if (clean) blocks.push(clean);
	};
	const children = root.childNodes;
	if (children.length > maxDirectChildScan) markTruncated(budget);
	const limit = Math.min(children.length, maxDirectChildScan);
	for (let index = 0; index < limit && takeVisit(budget); index++) {
		const child = children[index];
		if (!child) continue;
		if (child.nodeType === textNode) {
			inline.push(
				sanitizeText(collapseInlineWhitespace(child.textContent ?? "")),
			);
			continue;
		}
		if (
			!isElement(child) ||
			shouldSkipElement(child) ||
			isLinkDominatedContainer(child)
		) {
			continue;
		}
		const tag = tagName(child);
		if (description ? tag === "dl" : /^(?:ul|ol|li)$/.test(tag)) continue;
		const block =
			tag === "ul" || tag === "ol"
				? renderList(child, tag === "ol", baseUrl, budget)
				: commonBlock(child, tag, baseUrl, budget);
		if (block !== undefined) {
			flushInline();
			pushBlock(block);
			continue;
		}
		if (actsLikeBlock(child) || hasBlockChild(child)) {
			flushInline();
			pushBlock(renderListItemContent(child, baseUrl, budget, description));
			continue;
		}
		const text = inlineMarkdown(child, baseUrl, budget).trim();
		if (text) inline.push(text);
	}
	flushInline();
	return blocks.join("\n\n");
}

function listItemLines(indent: string, marker: string, text: string) {
	if (!text) return [];
	const continuation = `${indent}${" ".repeat(marker.length)}`;
	return text.split("\n").map((line, index) => {
		if (index === 0) return `${indent}${marker}${line}`;
		return line ? `${continuation}${line}` : continuation.trimEnd();
	});
}

function appendBlock(blocks: string[], block: string, output: OutputState) {
	const clean = block.trim();
	if (!clean) return;
	if (output.chars >= maxOutputChars) {
		output.truncated = true;
		return;
	}
	const available = maxOutputChars - output.chars;
	if (clean.length > available) output.truncated = true;
	if (clean.length > available && /^(?:```|\| )/.test(clean)) return;
	const value =
		clean.length > available ? clean.slice(0, available).trimEnd() : clean;
	if (!value || isThemeImageTwin(blocks.at(-1), value)) return;
	blocks.push(value);
	output.chars += value.length + 2;
}

function dropStandaloneChromeBlocks(blocks: string[]) {
	const out: string[] = [];
	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index]!;
		if (standaloneChromeBlockPattern.test(block)) continue;
		out.push(block);
	}
	return out;
}

const standaloneChromeBlockPattern =
	/^(?:#{1,6}\s*)?(?:copy as markdown|copy page as markdown(?: \[open in (?:chatgpt|claude|cursor)]\([^)]+\))*|copy to clipboard|copied!|on this page|tool navigation|in this article|table of contents|wrap text)$/i;

const quoteBlock = (value: string) =>
	value.replace(/^.*$/gm, (line) => (line.trim() ? `> ${line.trim()}` : ">"));

function directListItems(list: Element, budget: VisitBudget) {
	const items = Array.from(list.children).filter(
		(child) => tagName(child) === "li",
	);
	if (items.length > maxListItems) markTruncated(budget);
	return items.slice(0, maxListItems);
}

function directNestedLists(item: Element, budget: VisitBudget) {
	const lists: Element[] = [];
	const scan = Array.from(item.children);
	let scanned = 0;
	for (; scanned < scan.length; scanned++) {
		if (lists.length >= maxListItems || scanned >= maxDirectChildScan) break;
		const node = scan[scanned]!;
		const tag = tagName(node);
		if (tag === "ul" || tag === "ol") lists.push(node);
		else if (tag !== "li") scan.push(...Array.from(node.children));
	}
	if (scanned < scan.length) markTruncated(budget);
	return lists;
}

function hasBlockChild(element: Element) {
	const stack = Array.from(element.children).reverse();
	for (let scanned = 0; stack.length > 0 && scanned < 240; scanned++) {
		const child = stack.pop()!;
		if (actsLikeBlock(child)) return true;
		if (!shouldSkipElement(child))
			stack.push(...Array.from(child.children).reverse());
	}
	return false;
}
