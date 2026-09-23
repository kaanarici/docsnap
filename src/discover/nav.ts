import { parseHTML } from "linkedom";
import { maxLinksPerPage } from "../core/limits.ts";
import type { FetchResult } from "../core/types.ts";
import { feedLinks, isFeedResponse } from "../extract/feed.ts";
import {
	normalizeDiscoveryResourceUrl,
	normalizeUrl,
	sameScopeLinks,
} from "./url.ts";

const selectors = [
	"nav a[href]",
	"aside a[href]",
	'[class*="sidebar" i] a[href]',
	'[class*="navigation" i] a[href]',
	'[class*="toc" i] a[href]',
	'[role="navigation"] a[href]',
];
export type PageResources = {
	links: string[];
	next?: string;
	nav?: string[];
	truncated?: boolean;
};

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
		next = normalizeDiscoveryResourceUrl(href, base);
		if (next) break;
	}
	const resources: PageResources = { links: [...links] };
	if (next) resources.next = next;
	if (seed) resources.nav = discoverLinks(document, base);
	if (truncated) resources.truncated = true;
	return resources;
}

export function discoverFetchedResources(
	result: FetchResult,
	parsedDocument?: Document,
): PageResources {
	if (isFeedResponse(result)) return { links: feedLinks(result) };
	if (isHtmlResponse(result)) {
		return discoverPageResources(
			result.body,
			result.finalUrl,
			false,
			parsedDocument,
		);
	}
	if (
		result.ok &&
		(/(?:markdown|text\/plain)/i.test(result.contentType) ||
			/\.mdx?$/i.test(new URL(result.finalUrl).pathname))
	) {
		return {
			links: sameScopeLinks(result.body, result.finalUrl, maxLinksPerPage),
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
