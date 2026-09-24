import { parseHTML } from "linkedom";
import { maxLinksPerPage } from "../core/limits.ts";
import { markdownLinkHrefs } from "../core/markdown.ts";
import type { FetchResult, PageResources } from "../core/types.ts";
import { normalizeResourceUrl, normalizeUrl } from "../core/url.ts";
import { feedLinks, isFeedResponse } from "./feed.ts";

const selectors = [
	"nav a[href]",
	"aside a[href]",
	'[class*="sidebar" i] a[href]',
	'[class*="navigation" i] a[href]',
	'[class*="toc" i] a[href]',
	'[role="navigation"] a[href]',
];

export function discoverPageResources(
	html: string,
	base: string,
	seed = false,
	parsedDocument?: Document,
): PageResources {
	let truncated = false;
	const document = parsedDocument ?? parseHTML(html).document;
	const links = new Set<string>();
	for (const link of document.querySelectorAll("a[href]")) {
		if (isControlLink(link)) continue;
		const url = normalizeUrl(link.getAttribute("href") ?? "", base);
		if (!url) continue;
		if (links.size >= maxLinksPerPage && !links.has(url)) {
			truncated = true;
			break;
		}
		links.add(url);
	}
	let next: string | undefined;
	for (const link of document.querySelectorAll("link[rel][href]")) {
		const href = link.getAttribute("href");
		if (!href || !relTokens(link).includes("next")) continue;
		next = normalizeResourceUrl(href, base);
		if (next) break;
	}
	const resources: PageResources = { links: [...links] };
	if (next) resources.next = next;
	if (seed) resources.nav = discoverLinks(document, base);
	if (truncated) resources.truncated = true;
	return resources;
}

// Where a response leads, for discovery, which meets responses before
// anything has read them and so tells an HTML page by its type and markup.
// Extraction knows the format and calls the discovery that fits it.
export function discoverFetchedResources(result: FetchResult): PageResources {
	if (isFeedResponse(result)) return { links: feedLinks(result) };
	if (isHtmlResponse(result))
		return discoverPageResources(result.body, result.finalUrl);
	return textResources(result);
}

// The links in text served as text or Markdown: Markdown links, bare URLs,
// and root-relative paths. A response of any other type names none.
export function textResources(result: FetchResult): PageResources {
	if (
		result.ok &&
		(/(?:markdown|text\/plain)/i.test(result.contentType) ||
			/\.mdx?$/i.test(new URL(result.finalUrl).pathname))
	) {
		return {
			links: markdownTextLinks(result.body, result.finalUrl, maxLinksPerPage),
		};
	}
	return { links: [] };
}

// Feeds carry HTML in their summaries but are not pages.
export function isHtmlResponse(result: FetchResult) {
	return (
		result.ok &&
		(/html|xhtml/i.test(result.contentType) ||
			/<(?:html|body|main|article|a)\b/i.test(result.body.slice(0, 4096))) &&
		!isFeedResponse(result)
	);
}

function discoverLinks(document: Document, base: string) {
	const urls = new Set<string>();
	for (const selector of selectors) {
		for (const link of document.querySelectorAll(selector)) {
			if (isControlLink(link)) continue;
			const href = link.getAttribute("href");
			const url = href ? normalizeUrl(href, base) : undefined;
			if (url) urls.add(url);
			if (urls.size >= maxLinksPerPage) return [...urls];
		}
	}
	return [...urls];
}

function relTokens(element: Element) {
	return (element.getAttribute("rel") ?? "")
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
}

function isControlLink(link: Pick<Element, "getAttribute" | "hasAttribute">) {
	const toggle =
		link.getAttribute("data-bs-toggle") ?? link.getAttribute("data-toggle");
	if (toggle?.toLowerCase() === "dropdown") return true;
	return (
		(link.getAttribute("class") ?? "")
			.split(/\s+/)
			.includes("dropdown-toggle") &&
		link.getAttribute("role") === "button" &&
		link.hasAttribute("aria-expanded")
	);
}

// Links a Markdown or text page names: Markdown links, bare URLs, and
// root-relative paths.
export function markdownTextLinks(
	markdown: string,
	base: string,
	limit?: number,
): string[] {
	const links = new Set<string>();
	if (limit !== undefined && limit <= 0) return [];
	for (const href of markdownLinkHrefs(markdown, limit)) {
		const url = normalizeUrl(href, base);
		if (url) links.add(url);
		if (limit !== undefined && links.size >= limit) return [...links];
	}
	for (const match of markdown.matchAll(/https?:\/\/[^\s<>"'`)]+/g)) {
		const url = normalizeUrl(cleanTextLink(match[0]), base);
		if (url) links.add(url);
		if (limit !== undefined && links.size >= limit) return [...links];
	}
	for (const match of markdown.matchAll(/(?<=^|\s)\/[a-z0-9][^\s<>"'`)]+/gi)) {
		const url = normalizeUrl(cleanTextLink(match[0]), base);
		if (url) links.add(url);
		if (limit !== undefined && links.size >= limit) return [...links];
	}
	return [...links];
}

function cleanTextLink(value: string) {
	return value.replace(/[.,;:!?\]]+$/g, "");
}
