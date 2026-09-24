import type {
	CrawlSettings,
	DiscoveredUrl,
	DiscoverySource,
	FetchResult,
	PageResources,
} from "../core/types.ts";
import { normalizeUrl } from "../core/url.ts";
import { discoverFetchedResources, isHtmlResponse } from "../extract/links.ts";
import { filteredNonPageResult } from "../fetch/result.ts";
import type { Robots } from "../fetch/robots.ts";
import { addDiscovered, inScope, pathAllowed } from "./scope.ts";
import { orderByTopic } from "./topic.ts";

export type DiscoveryFrontierInput = {
	config: CrawlSettings;
	attemptLimit: number;
	inputSeed: string;
	seed: string;
	scope: string;
	robots: Robots;
	seedResponse: FetchResult;
	seedResources: PageResources;
	seedIsLanguageSelector: boolean;
	finalSeed: string | undefined;
	indexUrls: DiscoveredUrl[];
};

export type DiscoveryFrontier = {
	// Whether the planner fetches candidates as it goes and feeds the links
	// they carry back in.
	readonly expand: boolean;
	readonly truncated: boolean;
	take(limit: number): DiscoveredUrl[];
	observe(result: FetchResult, resources?: PageResources): void;
	observeLinks(base: string, links: string[]): void;
	// Index URLs that arrive after the crawl started, such as sitemaps.
	addIndex(urls: DiscoveredUrl[], truncated: boolean): void;
};

type LinkStream = { urls: string[]; source: "crawl" | "nav"; index: number };

// Past this many, links are normalized again each time they come back, so
// a crawl's memory stays bounded however many links its pages carry.
const maxWeighedLinks = 200_000;

// A complete list, such as an llms.txt or sitemap corpus, taken as is.
export function staticDiscoveryFrontier(
	urls: DiscoveredUrl[],
	initiallyTruncated = false,
): DiscoveryFrontier {
	let offset = 0;
	let truncated = initiallyTruncated;
	return {
		expand: false,
		get truncated() {
			return truncated;
		},
		take(limit) {
			const batch = limit > 0 ? urls.slice(offset, offset + limit) : [];
			offset += batch.length;
			return batch;
		},
		observe() {},
		observeLinks() {},
		addIndex(more, moreTruncated) {
			urls.push(...more);
			truncated ||= moreTruncated;
		},
	};
}

// Seed first, then index URLs, then the seed page's links and navigation
// in topic order, then links harvested from fetched pages, each admitted
// once and only when in scope, allowed by filters, and allowed by robots.
export function createDiscoveryFrontier(
	input: DiscoveryFrontierInput,
): DiscoveryFrontier {
	const { config, attemptLimit } = input;
	const out: DiscoveredUrl[] = [];
	const seen = new Set(input.finalSeed ? [] : [input.inputSeed]);
	const accepted = (url: string) =>
		inScope(url, input.seed, input.scope) &&
		pathAllowed(url, config) &&
		input.robots.allowed(url);
	const prioritize = (urls: string[]) =>
		orderByTopic(urls, input.seed, input.scope);
	const crawl: LinkStream = { urls: [], source: "crawl", index: 0 };
	const streams: LinkStream[] = [
		{ urls: prioritize(input.seedResources.links), source: "crawl", index: 0 },
		{
			urls: prioritize(input.seedResources.nav ?? []),
			source: "nav",
			index: 0,
		},
		crawl,
	];
	const crawlQueued = new Set<string>();
	let emitted = 0;
	let truncated = Boolean(input.seedResources.truncated);

	const add = (
		raw: string,
		source: DiscoverySource,
		limit: number,
		fetched?: DiscoveredUrl["fetched"],
	) => {
		const url = normalizeUrl(raw);
		if (!url || out.length >= limit || seen.has(url) || !accepted(url)) return;
		addDiscovered(out, seen, url, source, input.seed, input.scope, fetched);
	};

	const pump = (limit: number) => {
		for (const stream of streams) {
			for (
				let raw = stream.urls[stream.index];
				raw !== undefined && out.length < limit;
				raw = stream.urls[++stream.index]
			)
				add(raw, stream.source, limit);
		}
	};

	// Absolute links already weighed. Pages repeat their site's navigation,
	// and each page's links arrive both from its Markdown and from
	// discovery, so most links come back many times; what became of a link
	// never changes, and a lookup costs less than normalizing it again.
	const weighed = new Set<string>();
	const queue = (raw: string, base?: string) => {
		if (/^https?:\/\//i.test(raw)) {
			if (weighed.has(raw)) return;
			if (weighed.size < maxWeighedLinks) weighed.add(raw);
		}
		const url = normalizeUrl(raw, base);
		if (!url || seen.has(url) || crawlQueued.has(url) || !accepted(url)) {
			return;
		}
		if (crawlQueued.size >= attemptLimit) {
			truncated = true;
			return;
		}
		crawlQueued.add(url);
		crawl.urls.push(url);
	};

	const observe = (
		result: FetchResult,
		page: PageResources = discoverFetchedResources(result),
	) => {
		truncated ||= Boolean(page.truncated);
		if (input.seedIsLanguageSelector) return;
		for (const url of page.links) queue(url);
		if (isHtmlResponse(result) && page.next) queue(page.next);
	};

	if (input.finalSeed) {
		addDiscovered(
			out,
			seen,
			input.seed,
			"seed",
			input.seed,
			input.scope,
			input.seedResponse,
		);
	} else {
		out.push({
			url: input.inputSeed,
			source: "seed",
			wasSeed: true,
			fetched: filteredNonPageResult(input.seedResponse),
		});
	}
	for (const item of input.indexUrls) {
		add(item.url, item.source, attemptLimit, item.fetched);
	}
	observe(input.seedResponse, input.seedResources);

	return {
		expand: true,
		get truncated() {
			return truncated;
		},
		// Candidates already listed (seed, index URLs, harvested links) go out
		// before the seed page's own links are pumped, so index pages are
		// fetched and observed first.
		take(limit) {
			if (limit <= 0) return [];
			let batch = out.slice(emitted, emitted + limit);
			if (batch.length === 0) {
				pump(Math.min(attemptLimit, emitted + limit));
				batch = out.slice(emitted, emitted + limit);
			}
			emitted += batch.length;
			return batch;
		},
		observe,
		observeLinks(base, links) {
			if (input.seedIsLanguageSelector) return;
			for (const link of links) queue(link, base);
		},
		addIndex(urls, moreTruncated) {
			truncated ||= moreTruncated;
			for (const item of urls)
				add(item.url, item.source, attemptLimit, item.fetched);
		},
	};
}
