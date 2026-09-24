import { maxLinksPerPage } from "../core/limits.ts";
import { markdownLinkHrefs } from "../core/markdown.ts";
import { mediaType } from "../core/media.ts";
import type {
	CrawlSettings,
	DiscoveredUrl,
	FetchResult,
} from "../core/types.ts";
import { isLlmsResourcePath, normalizeUrl } from "../core/url.ts";
import { markdownTextLinks } from "../extract/links.ts";
import { fetchText, preferredMarkdownAccept } from "../fetch/fetcher.ts";
import { resourceAllowed } from "../fetch/robots.ts";
import {
	addDiscovered,
	pathAllowed,
	pathInScope,
	scopeFromSeed,
} from "./scope.ts";
import { orderByTopic } from "./topic.ts";

const CORPUS_INDEX_LIMIT = 256;
export type LlmsDiscoveryOptions = {
	cache?: Map<string, Promise<FetchResult>>;
	allowResource?: (url: string) => Promise<boolean> | boolean;
	limit?: number;
};

export async function discoverLlms(
	seed: string,
	config: CrawlSettings,
	options: LlmsDiscoveryOptions = {},
): Promise<string[]> {
	const requestedScope = scopeFromSeed(seed);
	const urls = new Set<string>();
	const seen = new Set<string>();
	const limit = options.limit ?? config.max;
	// Index files to read, in order; head is the next one.
	const queue = llmsCandidateUrls(seed);
	let head = 0;
	const fetchAllowed = async (url: string) => {
		if (
			!options.cache?.has(url) &&
			options.allowResource &&
			!(await options.allowResource(url))
		)
			return;
		return fetchLlmsText(url, config, options);
	};
	// Breadth-first over index files, fetched in waves: the order matches a
	// one-at-a-time walk, without paying one round trip per nested index.
	const width = Math.max(1, Math.min(config.concurrency, config.perOrigin));
	while (
		head < queue.length &&
		seen.size < CORPUS_INDEX_LIMIT &&
		urls.size < limit
	) {
		const wave: string[] = [];
		for (
			let next = queue[head];
			next !== undefined &&
			wave.length < width &&
			seen.size < CORPUS_INDEX_LIMIT;
			next = queue[++head]
		) {
			if (seen.has(next)) continue;
			seen.add(next);
			wave.push(next);
		}
		const responses = await Promise.all(wave.map(fetchAllowed));
		for (const response of responses) {
			if (urls.size >= limit) break;
			if (!response) continue;
			if (!response.ok || !isLlmsCorpus(response.contentType, response.body))
				continue;
			const corpusBase = response.finalUrl;
			for (const link of corpusLinks(
				response.body,
				corpusBase,
				requestedScope,
			)) {
				const pathname = new URL(link).pathname;
				if (pathname === "/") continue;
				if (isLlmsResourcePath(pathname)) {
					if (!seen.has(link) && indexCoversScope(pathname, requestedScope))
						queue.push(link);
					continue;
				}
				if (
					shouldExpandIndex(link, corpusBase, seen, urls, limit) &&
					indexCoversScope(pathname, requestedScope)
				) {
					queue.push(link);
					if (pathAllowed(link, config)) urls.add(link);
					if (urls.size >= limit) break;
					continue;
				}
				if (!pathAllowed(link, config)) continue;
				urls.add(link);
				if (urls.size >= limit) break;
			}
		}
	}
	return [...urls];
}

function llmsCandidateUrls(seed: string): string[] {
	const base = new URL(seed);
	const dir = base.pathname.endsWith("/")
		? base.pathname
		: base.pathname.replace(/\/[^/]*$/, "/");
	const paths = new Set<string>();
	if (isLlmsResourcePath(base.pathname)) paths.add(base.pathname);
	if (base.pathname.endsWith("/")) paths.add(`${base.pathname}llms.txt`);
	else if (!/\.[a-z0-9]+$/i.test(base.pathname))
		paths.add(`${base.pathname}/llms.txt`);
	paths.add(`${dir}llms.txt`);
	paths.add("/llms.txt");
	return [...paths].map((path) => `${base.origin}${path}`);
}

function fetchLlmsText(
	url: string,
	config: CrawlSettings,
	options: LlmsDiscoveryOptions,
) {
	const cached = options.cache?.get(url);
	if (cached) return cached;
	const fetched = fetchText(url, config, {
		accept: preferredMarkdownAccept,
		gate: options.allowResource,
	}).then((response) => {
		if (response.finalUrl !== url) {
			options.cache?.set(response.finalUrl, Promise.resolve(response));
		}
		return response;
	});
	options.cache?.set(url, fetched);
	return fetched;
}

function isLlmsCorpus(contentType: string, body: string) {
	const text = body.trim();
	if (!text) return false;
	if (looksLikeHtml(text)) return false;
	const type = mediaType(contentType);
	if (
		type &&
		!/^text\/(?:markdown|plain|x-markdown)$|^application\/(?:markdown|octet-stream)$/.test(
			type,
		)
	)
		return false;
	return looksLikeCorpus(text);
}

function looksLikeHtml(body: string) {
	const head = body.slice(0, 512).toLowerCase();
	return (
		head.includes("<!doctype html") ||
		head.includes("<html") ||
		head.includes("<head") ||
		head.includes("<body")
	);
}

function looksLikeCorpus(body: string) {
	return (
		/\[[^\]]+]\([^)\s][^)]*\)/.test(body) ||
		/(^|\n)\s*#\s+\S/m.test(body) ||
		/(^|\n)\s*[-*]\s+\S/m.test(body) ||
		/(^|\n)\s*https?:\/\/\S+/m.test(body) ||
		/(^|\n)\s*\/[^\s]+/m.test(body) ||
		/\bllms-(full|ctx|ctx-full)\.txt\b/i.test(body)
	);
}

function corpusLinks(body: string, base: string, requestedScope: string) {
	const links = corpusEntryLinks(body, base, maxLinksPerPage + 1);
	const hasSmaller = links.some((link) => {
		const pathname = new URL(link).pathname;
		return pathname !== "/" && !isFullCorpusUrl(link);
	});
	const selected = hasSmaller
		? links.filter((link) => !isFullCorpusUrl(link))
		: links;
	return orderByTopic(selected, base, requestedScope);
}

function isFullCorpusUrl(raw: string) {
	return /(?:^|\/)llms-(?:full|ctx-full)\.txt$/i.test(new URL(raw).pathname);
}

function corpusEntryLinks(body: string, base: string, limit: number) {
	const links = new Set<string>();
	let start = 0;
	while (start <= body.length && links.size < limit) {
		const newline = body.indexOf("\n", start);
		const line = body.slice(start, newline < 0 ? body.length : newline);
		const first = markdownLinkHrefs(line, 1)[0];
		if (first !== undefined) {
			const url = normalizeUrl(first, base);
			if (url) links.add(url);
		} else {
			for (const url of markdownTextLinks(line, base, limit - links.size)) {
				links.add(url);
			}
		}
		if (newline < 0) break;
		start = newline + 1;
	}
	return [...links];
}

// A nested index (index.md or llms.txt) lists the pages under its own
// directory, so one for another section of the site is not worth fetching.
function indexCoversScope(indexPath: string, scope: string) {
	const dir = indexPath.replace(/[^/]*$/, "");
	return dir.startsWith(scope) || scope.startsWith(dir);
}

function shouldExpandIndex(
	raw: string,
	base: string,
	seen: Set<string>,
	urls: Set<string>,
	limit: number,
) {
	const url = new URL(raw);
	return (
		url.origin === new URL(base).origin &&
		url.pathname.endsWith("/index.md") &&
		!seen.has(url.href) &&
		urls.size < limit
	);
}

// The in-scope, filtered, robots-allowed pages an llms.txt index lists,
// in topic order.
export async function discoverLlmsCorpus(
	seed: string,
	scope: string,
	config: CrawlSettings,
	options: LlmsDiscoveryOptions,
	limit: number,
) {
	const llmsUrls = await discoverLlms(seed, config, {
		...options,
		allowResource: (url: string) => resourceAllowed(url, config),
		limit: Math.max(limit, maxLinksPerPage),
	});
	const out: DiscoveredUrl[] = [];
	const seen = new Set<string>();
	const origin = new URL(seed).origin;
	for (const raw of orderByTopic(llmsUrls, seed, scope)) {
		const url = normalizeUrl(raw);
		if (!url || isLlmsResourcePath(new URL(url).pathname)) continue;
		const parsed = new URL(url);
		if (parsed.origin !== origin) continue;
		if (!pathInScope(parsed.pathname, scope) || !pathAllowed(url, config))
			continue;
		if (!(await resourceAllowed(url, config))) continue;
		addDiscovered(out, seen, url, "llms", seed, scope);
		if (out.length >= limit) break;
	}
	return out;
}
