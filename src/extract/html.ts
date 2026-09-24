import { parseHTML } from "linkedom";
import { type JsonValue, jsonValue } from "../core/json.ts";
import { markdownLinkHrefs } from "../core/markdown.ts";
import { wordCount } from "../core/text.ts";
import type {
	FetchedUrl,
	FetchResult,
	PageKind,
	PageRecord,
} from "../core/types.ts";
import { urlWithoutFragment } from "../core/url.ts";
import {
	blockedAccessError,
	isLanguageSelector,
	isRecoverableAppShell,
} from "./app-shell.ts";
import { extractFragment } from "./fragment.ts";
import { headingIdMap, stripPermalinks } from "./headings.ts";
import {
	type ExtractedBody,
	failedRecord,
	recordFromExtracted,
} from "./page-record.ts";
import { structuredFallback } from "./structured-fallback.ts";
import {
	isHiddenElement,
	maxOutputChars,
	maxSerializeVisits,
	walkText,
} from "./structured-fallback-shared.ts";

type HtmlExtractKind = Extract<
	PageKind,
	"docs-html" | "article-html" | "app-shell"
>;

type HtmlClass =
	| { kind: HtmlExtractKind }
	| { kind: "empty"; error: string }
	| { kind: "blocked"; error: string };

// Reads an HTML page by what it holds: a blocked or empty page fails, a
// requested fragment is read alone, and any other page by its kind. The
// document is the page's own, parsed once; reading changes it.
export async function readHtml(
	input: FetchedUrl,
	document: Document,
	jsonLd: JsonValue[],
	fragment?: string,
): Promise<PageRecord> {
	const { result, source, wasSeed } = input;
	const classified = classifyHtml(result, document);
	if (classified.kind === "blocked" || classified.kind === "empty")
		return failedRecord(
			result,
			source,
			classified.error,
			classified.kind,
			wasSeed,
		);
	// An app shell fails as one even for a fragment: its source is in the
	// page Chrome renders.
	if (fragment !== undefined && classified.kind !== "app-shell")
		return readFragment(input, document, fragment, classified.kind);
	const body = await extractBody(result, document, classified.kind);
	return recordFromExtracted(input, { ...body, jsonLd }, classified.kind);
}

// Exactly one source element, with the page's title and canonical URL.
function readFragment(
	input: FetchedUrl,
	document: Document,
	id: string,
	kind: HtmlExtractKind,
): PageRecord {
	const { finalUrl } = input.result;
	const extracted: ExtractedBody = {
		...extractFragment(document, id, finalUrl),
		origin: "selection",
	};
	const title = documentTitle(document);
	if (title) extracted.title = title;
	const canonical = canonicalUrl(document, finalUrl);
	if (canonical) extracted.canonicalUrl = canonical;
	return recordFromExtracted(input, extracted, kind);
}

function classifyHtml(result: FetchResult, document: Document): HtmlClass {
	if (!result.body.trim()) {
		return { kind: "empty", error: "empty content" };
	}
	if (isLanguageSelector(result.finalUrl, result.body)) {
		return {
			kind: "empty",
			error: "language selector without article content",
		};
	}
	const title = documentTitle(document);
	const blocked = blockedAccessError(
		document.body?.textContent?.slice(0, 4_000) ?? "",
		title,
		result.body,
	);
	if (blocked) return { kind: "blocked", error: blocked };
	if (isRecoverableAppShell(result.body, document)) {
		return { kind: "app-shell" };
	}
	if (isDocsHtml(document, result)) return { kind: "docs-html" };
	return { kind: "article-html" };
}

function isDocsHtml(document: Document, result: FetchResult) {
	if (document.querySelector("[data-docsnap-root]")) return true;
	if (docsHtmlMarker.test(result.body.slice(0, 131_072))) return true;
	const generator = meta(document, "generator") ?? "";
	if (docsGenerator.test(generator)) return true;
	const main =
		document.querySelector("main,[role=main],article") ?? document.body;
	const headings = main?.querySelectorAll("h1,h2,h3").length ?? 0;
	const tables = main?.querySelectorAll("table").length ?? 0;
	const code = main?.querySelectorAll("pre,table,dl").length ?? 0;
	const navLinks = document.querySelectorAll(
		"nav a, aside a, [class*='sidebar' i] a, [role='navigation'] a",
	).length;
	if (headings >= 1 && tables >= 1) return true;
	if (headings >= 3 && (code >= 2 || navLinks >= 20)) return true;
	try {
		const path = new URL(result.finalUrl).pathname;
		return (
			/\/(?:docs|documentation|reference)(?:\/|$)/i.test(path) &&
			headings >= 2 &&
			navLinks >= 8
		);
	} catch {
		return false;
	}
}

const docsHtmlMarker =
	/data-docsnap-root|data-docsnap-writerside|\b__docusaurus\b|\bdocusaurus\b|\brst-content\b|\bwy-nav|\bsphinxsidebar\b|\bmkdocs\b|\bmd-content\b|\bvitepress\b|\bVPContent\b|\bVPDoc\b|\bnextra-|\bstarlight\b|\bfumadocs\b|\bmintlify\b|\bgitbook\b|\bwriterside\b|\bmdn-main-content\b|\bmain-page-content\b|\breadthedocs\b|\bantora\b|\bswagger-ui\b/i;
const docsGenerator =
	/docusaurus|sphinx|mkdocs|vitepress|starlight|gitbook|antora|jsdoc|typedoc|docfx|writerside/i;

async function extractBody(
	result: FetchResult,
	document: Document,
	kind: HtmlExtractKind,
): Promise<HtmlBody> {
	removeScriptsAndStyles(document);
	removeHiddenElements(document);
	const canonical = canonicalUrl(document, result.finalUrl);
	const title = documentTitle(document);
	switch (kind) {
		case "app-shell":
			return htmlBody("", "fallback", title, canonical);
		case "docs-html": {
			const extracted = htmlFallback(document, result, title, canonical);
			if (extracted.markdown.trim()) return extracted;
			const hasProse = Array.from(document.querySelectorAll("p")).some(
				(paragraph) => wordCount(readableText(paragraph).markdown) >= 20,
			);
			if (!hasProse) return extracted;
			// Documentation detection is a hint. Link-heavy landing pages can
			// still contain prose that the structured extractor rejects.
			return extractArticleHtml(document, result, title, canonical);
		}
		case "article-html":
			return extractArticleHtml(document, result, title, canonical);
		default: {
			const unexpected: never = kind;
			throw new Error(`unhandled extract kind: ${unexpected}`);
		}
	}
}

async function extractArticleHtml(
	document: Document,
	result: FetchResult,
	title: string | undefined,
	canonical: string | undefined,
) {
	if (document.querySelectorAll("*").length > maxDefuddleElements) {
		return htmlFallback(document, result, title, canonical);
	}
	const headingIds = headingIdMap(document);
	const parsed = await parseWithDefuddle(document, result.finalUrl);
	if (parsed?.content.trim()) {
		const parsedTitle = title || parsed.title;
		const markdown = parsed.content.trim();
		if (isTitleOnly(markdown, parsedTitle)) {
			return htmlBody("", "fallback", parsedTitle, canonical);
		}
		if (linkOnlyMarkdown(markdown)) {
			const fallback = structuredOrFlat(
				freshDocument(result.body),
				result.finalUrl,
			);
			if (wordCount(fallback.markdown) > 20) {
				return htmlBody(
					fallback.markdown,
					fallback.extractor,
					parsedTitle,
					canonical,
					fallback.truncated,
				);
			}
		}
		const article: HtmlBody = { origin: "article", markdown, headingIds };
		if (parsedTitle) article.title = parsedTitle;
		if (canonical) article.canonicalUrl = canonical;
		return article;
	}
	return htmlFallback(freshDocument(result.body), result, title, canonical);
}

function htmlFallback(
	document: Document,
	result: FetchResult,
	title: string | undefined,
	canonical: string | undefined,
) {
	const fallback = structuredOrFlat(document, result.finalUrl);
	const shell = isTitleOnly(fallback.markdown, title);
	return htmlBody(
		shell ? "" : fallback.markdown,
		fallback.extractor,
		title,
		canonical,
		fallback.truncated,
	);
}

// What the HTML extractors make of a whole page.
type HtmlBody = Extract<ExtractedBody, { origin: "article" | "html" }>;

function htmlBody(
	markdown: string,
	extractor: "structured" | "fallback",
	title?: string,
	canonicalUrl?: string,
	truncated = false,
): HtmlBody {
	const extracted: HtmlBody = { origin: "html", extractor, markdown };
	if (title) extracted.title = title;
	if (canonicalUrl) extracted.canonicalUrl = canonicalUrl;
	if (truncated) extracted.truncated = true;
	return extracted;
}

export function parseDocument(html: string) {
	const { document } = parseHTML(html);
	stripPermalinks(document);
	return document;
}

function freshDocument(html: string) {
	const document = parseDocument(html);
	removeScriptsAndStyles(document);
	return document;
}

function removeScriptsAndStyles(document: Document) {
	document.querySelectorAll("script,style").forEach((node) => {
		node.remove();
	});
}

function removeHiddenElements(document: Document) {
	document.querySelectorAll("*").forEach((element) => {
		if (isHiddenElement(element)) element.remove();
	});
}

const maxDefuddleElements = 10_000;

// Scripts, including JSON-LD, are already removed from the document.
async function parseWithDefuddle(document: Document, url: string) {
	try {
		const { Defuddle } = await import("defuddle/node");
		return await Defuddle(document, url, {
			markdown: true,
			useAsync: false,
			debug: false,
		});
	} catch {
		return undefined;
	}
}

function structuredOrFlat(document: Document, baseUrl: string) {
	const result = structuredFallback(document, baseUrl);
	if (wordCount(result.markdown) >= 20) {
		return { ...result, extractor: "structured" as const };
	}
	const fallback = pageText(document);
	return {
		...fallback,
		extractor: "fallback" as const,
		truncated: result.truncated || fallback.truncated,
	};
}

function pageText(document: Document) {
	const candidates = [
		document.querySelector("main"),
		document.querySelector("article"),
		document.body,
		document.documentElement,
	];
	for (const element of candidates) {
		if (!element) continue;
		const result = readableText(element);
		if (wordCount(result.markdown) >= 8) return result;
	}
	return { markdown: "", truncated: false };
}

function linkOnlyMarkdown(markdown: string) {
	const words = wordCount(markdown);
	const linkCount = markdownLinkHrefs(markdown).length;
	const imageCount = (markdown.match(/!\[[^\]]*]\([^)]+\)/g) ?? []).length;
	const withoutLinks = markdown
		.replace(/\[[^\]]+]\([^)]+\)/g, "")
		.replace(/\s+/g, "");
	if (linkCount >= 2 && words <= 8 && !withoutLinks) return true;
	const withoutMedia = markdown
		.replace(/!\[[^\]]*]\([^)]+\)/g, "")
		.replace(/\[[^\]]+]\([^)]+\)/g, "")
		.replace(/\s+/g, "");
	if (imageCount > 0 && words <= 6 && !withoutMedia) return true;
	const withoutChrome = markdown
		.replace(/!\[[^\]]*]\([^)]+\)/g, "")
		.replace(/\[[^\]]+]\([^)]+\)/g, "")
		.replace(/[>#|/\\\-–—:]+/g, " ");
	return (
		imageCount + linkCount >= 2 && words <= 16 && wordCount(withoutChrome) <= 2
	);
}

function readableText(node: Node) {
	const { parts, textChars, anchorChars, truncated } = walkText(node, {
		maxVisits: maxSerializeVisits,
		collectChars: maxOutputChars,
	});
	if (textChars > 0 && anchorChars / textChars >= 0.5)
		return { markdown: "", truncated };
	return {
		markdown: parts
			.join(" ")
			.replace(/\s+/g, " ")
			.replace(/\s+([,.;:!?])/g, "$1")
			.trim(),
		truncated,
	};
}

function canonicalUrl(document: Document, base: string) {
	const href = document
		.querySelector('link[rel="canonical"]')
		?.getAttribute("href");
	if (!href) return undefined;
	try {
		return urlWithoutFragment(href, base);
	} catch {
		return undefined;
	}
}

// A body that only repeats the page title carries no content.
function isTitleOnly(markdown: string, title: string | undefined) {
	return (
		title !== undefined &&
		markdown.replace(/^#+\s*/, "").trim() === title.trim()
	);
}

export function documentTitle(document: Document) {
	return (
		document.querySelector("h1")?.textContent?.trim() ||
		document.querySelector("title")?.textContent?.trim() ||
		meta(document, "og:title") ||
		meta(document, "twitter:title")
	);
}

function meta(document: Document, name: string) {
	for (const element of document.querySelectorAll("meta")) {
		const key =
			element.getAttribute("name") ?? element.getAttribute("property");
		if (key?.toLowerCase() !== name.toLowerCase()) continue;
		const content = element.getAttribute("content")?.trim();
		if (content) return content;
	}
	return undefined;
}

const maxJsonLdBlocks = 32;
const maxJsonLdChars = 256 * 1024;

// JSON-LD blocks the page publishes, read before scripts are removed.
export function readJsonLd(document: Document): JsonValue[] {
	const blocks: JsonValue[] = [];
	for (const script of document.querySelectorAll(
		'script[type="application/ld+json" i]',
	)) {
		if (blocks.length >= maxJsonLdBlocks) break;
		const text = script.textContent?.trim();
		if (!text || text.length > maxJsonLdChars) continue;
		// A block that is not JSON is the page's mistake, and left out.
		const value = jsonValue(text);
		if (value !== undefined) blocks.push(value);
	}
	return blocks;
}
