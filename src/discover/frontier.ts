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

// What a frontier holds: the URLs it admitted, in the order they go out,
// and how many have; the streams of links it admits more from; and every
// URL it has seen, queued, or weighed.
type Frontier = {
	readonly input: DiscoveryFrontierInput;
	readonly out: DiscoveredUrl[];
	emitted: number;
	readonly seen: Set<string>;
	// The seed page's links, its navigation, then the links harvested from
	// fetched pages, which crawl collects.
	readonly streams: LinkStream[];
	readonly crawl: LinkStream;
	// Links harvested into crawl, at most the attempt limit of them.
	readonly crawlQueued: Set<string>;
	// Absolute links already weighed. Pages repeat their site's navigation,
	// and each page's links arrive both from its Markdown and from
	// discovery, so most links come back many times; what became of a link
	// never changes, and a lookup costs less than normalizing it again.
	readonly weighed: Set<string>;
	truncated: boolean;
};

// Seed first, then index URLs, then the seed page's links and navigation
// in topic order, then links harvested from fetched pages, each admitted
// once and only when in scope, allowed by filters, and allowed by robots.
export function createDiscoveryFrontier(
	input: DiscoveryFrontierInput,
): DiscoveryFrontier {
	const frontier = startFrontier(input);
	return {
		expand: true,
		get truncated() {
			return frontier.truncated;
		},
		take: (limit) => take(frontier, limit),
		observe: (result, resources) => observe(frontier, result, resources),
		observeLinks: (base, links) => observeLinks(frontier, base, links),
		addIndex: (urls, truncated) => addIndex(frontier, urls, truncated),
	};
}

// A frontier holding the seed and the index URLs, having observed the
// seed page.
function startFrontier(input: DiscoveryFrontierInput): Frontier {
	const { seed, scope, seedResources } = input;
	const crawl: LinkStream = { urls: [], source: "crawl", index: 0 };
	const frontier: Frontier = {
		input,
		out: [],
		emitted: 0,
		seen: new Set(input.finalSeed ? [] : [input.inputSeed]),
		streams: [
			{
				urls: orderByTopic(seedResources.links, seed, scope),
				source: "crawl",
				index: 0,
			},
			{
				urls: orderByTopic(seedResources.nav ?? [], seed, scope),
				source: "nav",
				index: 0,
			},
			crawl,
		],
		crawl,
		crawlQueued: new Set(),
		weighed: new Set(),
		truncated: Boolean(seedResources.truncated),
	};
	if (input.finalSeed) {
		addDiscovered(
			frontier.out,
			frontier.seen,
			seed,
			"seed",
			seed,
			scope,
			input.seedResponse,
		);
	} else {
		frontier.out.push({
			url: input.inputSeed,
			source: "seed",
			wasSeed: true,
			fetched: filteredNonPageResult(input.seedResponse),
		});
	}
	for (const item of input.indexUrls)
		add(frontier, item.url, item.source, input.attemptLimit, item.fetched);
	observe(frontier, input.seedResponse, seedResources);
	return frontier;
}

// Candidates already listed (seed, index URLs, harvested links) go out
// before the seed page's own links are pumped, so index pages are fetched
// and observed first.
function take(frontier: Frontier, limit: number): DiscoveredUrl[] {
	if (limit <= 0) return [];
	const { out, emitted } = frontier;
	let batch = out.slice(emitted, emitted + limit);
	if (batch.length === 0) {
		pump(frontier, Math.min(frontier.input.attemptLimit, emitted + limit));
		batch = out.slice(emitted, emitted + limit);
	}
	frontier.emitted += batch.length;
	return batch;
}

function observe(
	frontier: Frontier,
	result: FetchResult,
	page: PageResources = discoverFetchedResources(result),
) {
	frontier.truncated ||= Boolean(page.truncated);
	if (frontier.input.seedIsLanguageSelector) return;
	queue(frontier, page.links);
	if (isHtmlResponse(result) && page.next) queue(frontier, [page.next]);
}

function observeLinks(frontier: Frontier, base: string, links: string[]) {
	if (!frontier.input.seedIsLanguageSelector) queue(frontier, links, base);
}

function addIndex(
	frontier: Frontier,
	urls: DiscoveredUrl[],
	truncated: boolean,
) {
	frontier.truncated ||= truncated;
	for (const item of urls)
		add(
			frontier,
			item.url,
			item.source,
			frontier.input.attemptLimit,
			item.fetched,
		);
}

// Admits a URL to go out, up to limit, unless it was seen or is not
// accepted.
function add(
	frontier: Frontier,
	raw: string,
	source: DiscoverySource,
	limit: number,
	fetched?: DiscoveredUrl["fetched"],
) {
	const { input, out, seen } = frontier;
	const url = normalizeUrl(raw);
	if (!url || out.length >= limit || seen.has(url) || !accepted(input, url))
		return;
	addDiscovered(out, seen, url, source, input.seed, input.scope, fetched);
}

// Admits each stream's links in turn until limit URLs have been admitted.
function pump(frontier: Frontier, limit: number) {
	const { out } = frontier;
	for (const stream of frontier.streams) {
		for (
			let raw = stream.urls[stream.index];
			raw !== undefined && out.length < limit;
			raw = stream.urls[++stream.index]
		)
			add(frontier, raw, stream.source, limit);
	}
}

// Queues links harvested from a page for the crawl stream, each once,
// when accepted and within the attempt limit.
function queue(frontier: Frontier, links: readonly string[], base?: string) {
	const { input, seen, crawlQueued, weighed, crawl } = frontier;
	for (const raw of links) {
		if (/^https?:\/\//i.test(raw)) {
			if (weighed.has(raw)) continue;
			if (weighed.size < maxWeighedLinks) weighed.add(raw);
		}
		const url = normalizeUrl(raw, base);
		if (!url || seen.has(url) || crawlQueued.has(url) || !accepted(input, url))
			continue;
		if (crawlQueued.size >= input.attemptLimit) {
			frontier.truncated = true;
			continue;
		}
		crawlQueued.add(url);
		crawl.urls.push(url);
	}
}

function accepted(input: DiscoveryFrontierInput, url: string) {
	return (
		inScope(url, input.seed, input.scope) &&
		pathAllowed(url, input.config) &&
		input.robots.allowed(url)
	);
}
