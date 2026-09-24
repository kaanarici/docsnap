import { safeMarkdownDestination } from "../core/markdown.ts";
import { setOf } from "../core/text.ts";

const elementNode = 1;
export const textNode = 3;
export const maxSerializeVisits = 60_000;
export const maxOutputChars = 480_000;
export const maxInlineChars = 16_000;
export const maxCodeChars = 40_000;
export const maxTableRows = 240;
export const maxTableCells = 2_000;
export const maxTableFrames = 12_000;
export const maxListItems = 500;
export const maxDirectChildScan = 2_000;
export const maxListDepth = 6;

export type VisitBudget = {
	visits: number;
	maxVisits: number;
	truncated?: boolean;
	strict?: boolean;
};

export function markTruncated(budget?: VisitBudget) {
	if (budget?.strict) budget.truncated = true;
}

export function takeVisit(budget: VisitBudget) {
	if (budget.visits >= budget.maxVisits) {
		budget.truncated = true;
		return false;
	}
	budget.visits++;
	return true;
}

export function tagName(element: Element | undefined) {
	return element?.tagName.toLowerCase() ?? "";
}

export function isElement(node: Node | undefined | null): node is Element {
	return node?.nodeType === elementNode;
}

export function isHeading(tag: string) {
	if (tag.length !== 2 || tag[0] !== "h") return false;
	const level = tag.charAt(1);
	return level >= "1" && level <= "6";
}

export function actsLikeBlock(element: Element) {
	return (
		blockTags.has(tagName(element)) || element.getAttribute("data-as") === "p"
	);
}

export function shouldSkipElement(element: Element) {
	const tag = tagName(element);
	return (
		skipTags.has(tag) ||
		isChromeElement(element, tag) ||
		isShareChrome(element, tag) ||
		isSubscriptionChrome(element, tag) ||
		isHiddenElement(element)
	);
}

function isChromeElement(element: Element, tag: string) {
	const elementRole = element.getAttribute("role")?.toLowerCase();
	return (
		chromeTags.has(tag) ||
		Boolean(elementRole && chromeRoles.has(elementRole)) ||
		// DocBook labels its Prev/Up/Next tables "Navigation header/footer".
		(tag === "table" &&
			/\bnavigation\b/i.test(element.getAttribute("summary") ?? "")) ||
		isCopyControl(element, tag) ||
		((tag === "button" || tag === "a" || elementRole === "button") &&
			controlChromePattern.test(
				boundedElementText(element, 160, 80).toLowerCase(),
			))
	);
}

// Copy buttons ("Copy code", "Copy item path to clipboard") never carry
// source content.
function isCopyControl(element: Element, tag: string) {
	if (tag !== "button") return false;
	const label = collapseWhitespace(
		`${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("title") ?? ""}`,
	).toLowerCase();
	const className = element.getAttribute("class")?.toLowerCase() ?? "";
	return (
		/^copy\b/.test(label) ||
		/(?:code-copy|copy-code|muicode-copy)/.test(className)
	);
}

function isShareChrome(element: Element, tag: string) {
	if (!shareCandidateTags.has(tag)) return false;
	if (!widgetHint(element, "share") && !widgetHint(element, "social")) {
		return false;
	}
	const text = boundedElementText(element, 120, 120).toLowerCase();
	if (!/^(?:share|share this):?$/.test(text)) return false;
	return (
		hasElementMatching(element, 120, (candidate) =>
			interactiveTags.has(tagName(candidate)),
		) &&
		!hasElementMatching(element, 120, (candidate) =>
			contentBlockTags.has(tagName(candidate)),
		)
	);
}

function isSubscriptionChrome(element: Element, tag: string) {
	if (!subscriptionCandidateTags.has(tag)) return false;
	if (
		tag !== "form" &&
		!widgetHint(element, "newsletter") &&
		!widgetHint(element, "subscribe") &&
		!widgetHint(element, "signup")
	) {
		return false;
	}
	const text = boundedElementText(element, 1_200, 240).toLowerCase();
	if (!/\b(?:newsletter|subscribe|sign up|email updates)\b/.test(text)) {
		return false;
	}
	if (
		!/\b(?:email address|your email|privacy|personalized communications)\b/.test(
			text,
		)
	) {
		return false;
	}
	return hasElementMatching(element, 240, (candidate) => {
		if (tagName(candidate) !== "input") return false;
		return (
			attrEquals(candidate, "type", "email") ||
			attrIncludes(candidate, "name", "email") ||
			attrEquals(candidate, "autocomplete", "email") ||
			attrIncludes(candidate, "placeholder", "email")
		);
	});
}

function widgetHint(element: Element, needle: string) {
	return (
		attrIncludes(element, "class", needle) ||
		attrIncludes(element, "id", needle) ||
		attrIncludes(element, "aria-label", needle)
	);
}

function boundedElementText(
	element: Element,
	maxChars: number,
	maxVisits: number,
) {
	const chunks: string[] = [];
	let chars = 0;
	let visits = 0;
	const stack: Node[] = [element];
	for (
		let node = stack.pop();
		node && chars < maxChars && visits++ < maxVisits;
		node = stack.pop()
	) {
		if (node.nodeType === textNode) {
			const text = node.textContent ?? "";
			const chunk = text.slice(0, maxChars - chars);
			chunks.push(chunk);
			chars += chunk.length;
			continue;
		}
		if (!isElement(node) || skipTags.has(tagName(node))) continue;
		pushNodeChildren(stack, node, maxVisits - visits);
	}
	return collapseWhitespace(chunks.join(""));
}

function hasElementMatching(
	element: Element,
	maxVisits: number,
	match: (element: Element) => boolean,
) {
	let visits = 0;
	const stack: Node[] = [element];
	for (
		let node = stack.pop();
		node && visits++ < maxVisits;
		node = stack.pop()
	) {
		if (!isElement(node) || skipTags.has(tagName(node))) continue;
		if (node !== element && match(node)) return true;
		pushNodeChildren(stack, node, maxVisits - visits);
	}
	return false;
}

// Pushes up to limit children, last first, so popping the stack visits
// them in document order. It repeats pushChildFrames' loop without the call
// per child, since every page's walks run through it.
export function pushNodeChildren(
	stack: Node[],
	element: Element,
	limit: number,
) {
	let pushed = 0;
	for (
		let child = element.lastChild;
		child && pushed < limit;
		child = child.previousSibling
	) {
		stack.push(child);
		pushed++;
	}
}

// pushNodeChildren for stacks that carry state: frame wraps each child.
export function pushChildFrames<T>(
	stack: T[],
	element: Element,
	limit: number,
	frame: (node: Node) => T,
) {
	let pushed = 0;
	for (
		let child = element.lastChild;
		child && pushed < limit;
		child = child.previousSibling
	) {
		stack.push(frame(child));
		pushed++;
	}
}

function attrEquals(element: Element, name: string, value: string) {
	return element.getAttribute(name)?.toLowerCase() === value;
}

function attrIncludes(element: Element, name: string, value: string) {
	return element.getAttribute(name)?.toLowerCase().includes(value) ?? false;
}

export function isHiddenElement(element: Element) {
	return (
		element.hasAttribute("hidden") ||
		element.getAttribute("aria-hidden")?.toLowerCase() === "true" ||
		/(?:^|\s)(?:hidden|sr-only|visually-hidden)(?:\s|$)/.test(
			element.getAttribute("class") ?? "",
		) ||
		/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(
			(element.getAttribute("style") ?? "").slice(0, 2_048),
		)
	);
}

export function isLinkDominatedContainer(element: Element) {
	const tag = tagName(element);
	if (tag !== "article" && tag !== "section" && tag !== "div") return false;
	if (hasNearbyHeading(element)) return false;
	const previous = element.previousElementSibling;
	if (
		previous &&
		tagName(previous) === "p" &&
		countTextChars(boundedElementText(previous, 160, 80)) >= 40
	)
		return false;
	const { textChars, anchorChars } = walkText(element, { maxVisits: 2_000 });
	if (textChars < 20 || anchorChars / textChars <= 0.7) return false;
	return !(
		textChars >= 120 && /[.!?]/.test(boundedElementText(element, 512, 400))
	);
}

function hasNearbyHeading(element: Element) {
	return containsHeading(element, 0, { visits: 0, maxVisits: 240 });
}

function containsHeading(
	node: Node,
	depth: number,
	budget: VisitBudget,
): boolean {
	if (!takeVisit(budget) || !isElement(node)) return false;
	if (depth > 0 && isHeading(tagName(node))) return true;
	if (depth >= 3 || shouldSkipElement(node)) return false;
	for (const child of node.childNodes) {
		if (containsHeading(child, depth + 1, budget)) return true;
		if (budget.visits >= budget.maxVisits) break;
	}
	return false;
}

export function walkText(
	root: Node,
	options: { maxVisits: number; collectChars?: number },
): {
	parts: string[];
	textChars: number;
	anchorChars: number;
	truncated: boolean;
} {
	const collect = options.collectChars ?? 0;
	const parts: string[] = [];
	let textChars = 0;
	let anchorChars = 0;
	let outputChars = 0;
	let clipped = false;
	let visits = 0;
	const stack: Array<{ node: Node; inAnchor: boolean }> = [
		{ node: root, inAnchor: false },
	];
	// A frame still in hand after the loop means the walk stopped early.
	let frame = stack.pop();
	for (
		;
		frame &&
		visits++ < options.maxVisits &&
		(collect === 0 || outputChars < collect);
		frame = stack.pop()
	) {
		if (frame.node.nodeType === textNode) {
			const raw = frame.node.textContent ?? "";
			const value = collect ? raw.slice(0, collect - outputChars) : raw;
			if (collect) {
				clipped ||= value.length < raw.length;
				parts.push(value);
				outputChars += value.length;
			}
			const chars = countTextChars(value);
			textChars += chars;
			if (frame.inAnchor) anchorChars += chars;
			continue;
		}
		if (!isElement(frame.node) || shouldSkipElement(frame.node)) continue;
		const inAnchor = frame.inAnchor || tagName(frame.node) === "a";
		pushChildFrames(stack, frame.node, options.maxVisits - visits, (node) => ({
			node,
			inAnchor,
		}));
	}
	return {
		parts,
		textChars,
		anchorChars,
		truncated: clipped || visits >= options.maxVisits || frame !== undefined,
	};
}

const allowedSchemes = setOf("http: https: mailto:");
const chromeTags = setOf("nav header footer aside");
const chromeRoles = setOf(
	"banner complementary contentinfo navigation search tab tablist",
);
const contentBlockTags = setOf("code h1 h2 h3 h4 h5 h6 p pre table");
const interactiveTags = setOf("a button input select textarea");
const shareCandidateTags = setOf("div section ul ol");
const subscriptionCandidateTags = setOf("div section form");
const skipTags = setOf("script style noscript template svg canvas");
export const voidTags = setOf(
	"area base col embed iframe img input link meta param source track wbr",
);
const blockTags = setOf(
	"address article aside blockquote details dialog div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table ul",
);
// Cell content that cannot share one table row line. Paragraph and div
// wrappers flatten.
export const tableBlockTags = setOf(
	"blockquote h1 h2 h3 h4 h5 h6 li ol pre table ul",
);
const whitespacePattern = /[ \n\r\t\f]/;
const whitespaceRunPattern = /[ \n\r\t\f]+/g;
const inlineJoinEndPattern = /[\p{L}\p{N}`!?:;)]$/u;
const inlineJoinStartPattern = /^[\p{L}`]/u;
// Built from strings: these deliberately match control characters.
const rawPattern = (source: string, flags?: string) =>
	new RegExp(source, flags);
const sanitizeControlPattern = rawPattern(
	String.raw`[\x00-\x08\x0B-\x1F\x7F]`,
	"g",
);
const stripControlPattern = rawPattern(String.raw`[\x00-\x1F\x7F-\x9F]`, "g");
const unsafeHrefPattern = rawPattern(String.raw`[<>" \n\r\t\f\x00-\x1F\x7F]`);
const fencedBlockPattern = /(`{3,})[^\n]*\n[\s\S]*?\n\1/g;

export function countTextChars(value: string) {
	return value.replace(whitespaceRunPattern, "").length;
}

export function collapseWhitespace(value: string) {
	return value.replace(whitespaceRunPattern, " ").trim();
}

export function collapseInlineWhitespace(value: string) {
	const collapsed = collapseWhitespace(value);
	if (!collapsed) return value ? " " : "";
	const prefix = whitespacePattern.test(value[0] ?? "") ? " " : "";
	return `${prefix}${collapsed}${whitespacePattern.test(value[value.length - 1] ?? "") ? " " : ""}`;
}

export function tidyInline(value: string) {
	const blocks: string[] = [];
	return value
		.replace(fencedBlockPattern, (block) => `@@F${blocks.push(block) - 1}@@`)
		.replace(/[ \r\t\f]+/g, " ")
		.replace(/ *\n+ */g, "\n")
		.replace(/ +([,.;:!?)](?:\s|$))/g, "$1")
		.replace(
			/@@F(\d+)@@/g,
			(_match, index: string) => blocks[Number(index)] ?? "",
		)
		.trim();
}

// Control characters are never content, and a terminal runs them as
// commands. Tab and newline stay; a carriage return goes.
export function stripControls(value: string) {
	return value.replace(sanitizeControlPattern, "");
}

// Source text stays literal. Only a "<" that could open raw HTML is
// escaped, so `Vec<T>` and `->` read as written. The parser splits text at
// entities, so a "<" ending a chunk may start a tag in the next one.
export function sanitizeText(value: string) {
	return value
		.replace(sanitizeControlPattern, "")
		.replace(tagOpenPattern, "\\<");
}

export function linkText(value: string) {
	return collapseWhitespace(value)
		.replace(/[[\]`]/g, "\\$&")
		.replace(tagOpenPattern, "\\<");
}

const tagOpenPattern = /<(?=[A-Za-z/!?]|$)/g;

export function safeHref(value: string | null, baseUrl: string) {
	if (!value) return undefined;
	const stripped = value.trim().replace(stripControlPattern, "");
	if (!stripped || unsafeHrefPattern.test(stripped)) return undefined;
	try {
		const resolved = new URL(stripped, baseUrl);
		if (!allowedSchemes.has(resolved.protocol)) return undefined;
		return safeMarkdownDestination(
			stripped.startsWith("//") ? resolved.href : stripped,
		);
	} catch {
		return undefined;
	}
}

export function imageMarkdown(element: Element, baseUrl: string) {
	const src = imageSource(element, baseUrl);
	const alt = linkText(element.getAttribute("alt") ?? "");
	if (!alt || /^(?:https?:)?\/\//i.test(alt) || alt === src) return "";
	return src ? `![${alt}](${src})` : alt;
}

export function isThemeImageTwin(previous: string | undefined, next: string) {
	const previousImage =
		previous === undefined ? undefined : onlyImage(previous);
	const nextImage = onlyImage(next);
	if (!previousImage || !nextImage || previousImage.alt !== nextImage.alt)
		return false;
	const previousTheme = themeVariant(previousImage.src);
	const nextTheme = themeVariant(nextImage.src);
	return Boolean(previousTheme && nextTheme && nextTheme !== previousTheme);
}

// Markdown that is one image and nothing else.
function onlyImage(markdown: string) {
	const match = imageMarkdownPattern.exec(markdown);
	const alt = match?.[1];
	const src = match?.[2];
	return alt === undefined || src === undefined ? undefined : { alt, src };
}

const imageMarkdownPattern = /^!\[([^\]]+)]\(([^)]+)\)$/;
const themeVariant = (src: string) =>
	src.match(/(?:\/|%2f)(light|dark)(?:\/|%2f)/i)?.[1]?.toLowerCase();

function imageSource(element: Element, baseUrl: string) {
	const direct = safeHref(element.getAttribute("src"), baseUrl);
	if (direct) return direct;
	for (const candidate of srcsetCandidates(
		element.getAttribute("srcset") ?? "",
	)) {
		const safe = safeHref(candidate.url, baseUrl);
		if (safe) return safe;
	}
	return undefined;
}

export const escapeTableCell = (value: string) => value.replaceAll("|", "\\|");
export const removePipes = (value: string) =>
	value.replaceAll("\n", " ").replaceAll("|", "");

const controlChromePattern =
	/^(?:ask about this section|copy for llm|show child parameters|hide child parameters|show more parameters|show fewer parameters)$/;

export function pushInline(
	chunks: string[],
	value: string,
	chars: number,
	atomic = false,
) {
	if (!value || chars >= maxInlineChars) return chars;
	const prefix = needsImplicitInlineSpace(chunks.at(-1), value) ? " " : "";
	const available = maxInlineChars - chars - prefix.length;
	if (available <= 0) return chars;
	if (
		atomic &&
		(value.length > available || isThemeImageTwin(chunks.at(-1), value))
	)
		return chars;
	const chunk = value.length > available ? value.slice(0, available) : value;
	chunks.push(prefix ? `${prefix}${chunk}` : chunk);
	return chars + prefix.length + chunk.length;
}

function needsImplicitInlineSpace(previous: string | undefined, next: string) {
	if (!previous || previous.endsWith("_") || next.startsWith("_")) return false;
	return (
		inlineJoinEndPattern.test(previous) &&
		inlineJoinStartPattern.test(next) &&
		!whitespacePattern.test(previous.at(-1) ?? "") &&
		!whitespacePattern.test(next[0] ?? "")
	);
}

export function maxBacktickRun(value: string) {
	let longest = 0;
	for (const match of value.matchAll(/`+/g))
		longest = Math.max(longest, match[0].length);
	return longest;
}

// ASCII whitespace, which separates srcset candidates.
const isSrcsetSpace = (char: string | undefined) =>
	char === " " ||
	char === "\t" ||
	char === "\n" ||
	char === "\f" ||
	char === "\r";

export function srcsetCandidates(input: string, limit = 100) {
	const out: Array<{ url: string; descriptor: string }> = [];
	let index = 0;
	while (index < input.length && out.length < limit) {
		while (
			index < input.length &&
			(isSrcsetSpace(input[index]) || input[index] === ",")
		)
			index++;
		const start = index;
		while (index < input.length && !isSrcsetSpace(input[index])) index++;
		let url = input.slice(start, index);
		let ended = false;
		while (url.endsWith(",")) {
			url = url.slice(0, -1);
			ended = true;
		}
		if (!url) continue;
		if (ended) {
			out.push({ url, descriptor: "" });
			continue;
		}
		while (index < input.length && isSrcsetSpace(input[index])) index++;
		const descriptorStart = index;
		let parentheses = 0;
		while (index < input.length) {
			const char = input[index++];
			if (char === "(") parentheses++;
			else if (char === ")") parentheses = Math.max(0, parentheses - 1);
			else if (char === "," && parentheses === 0) break;
		}
		out.push({
			url,
			descriptor: input
				.slice(descriptorStart, input[index - 1] === "," ? index - 1 : index)
				.trim(),
		});
	}
	return out;
}
