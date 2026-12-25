import { maxCrawlPages } from "../core/limits.ts";
import type {
	CrawlSettings,
	DiscoveredUrl,
	DiscoveryResourceSeed,
	FetchResult,
} from "../core/types.ts";
import {
	llmsResourceUrl,
	normalizeResourceUrl,
	normalizeUrl,
} from "../core/url.ts";
import { isLanguageSelector } from "../extract/app-shell.ts";
import {
	discoverFetchedResources,
	discoverPageResources,
	isHtmlResponse,
} from "../extract/links.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import { fetchText, preferredMarkdownAccept } from "../fetch/fetcher.ts";
import { emptyResourceResult } from "../fetch/result.ts";
import { loadRobots, type Robots, resourceAllowed } from "../fetch/robots.ts";
import {
	createDiscoveryFrontier,
	type DiscoveryFrontier,
	staticDiscoveryFrontier,
} from "./frontier.ts";
import { discoverLlmsCorpus, type LlmsDiscoveryOptions } from "./llms.ts";
import {
	addDiscovered,
	chooseScope,
	inScope,
	pathAllowed,
	scopeFromSeed,
} from "./scope.ts";
import { discoverSitemaps } from "./sitemap.ts";
import { orderByTopic } from "./topic.ts";

export type DiscoverySession = {
	frontier: DiscoveryFrontier;
	// Sitemap URLs still arriving; the crawl starts without waiting for them.
	pending?: Promise<void>;
	// The seed after redirects, and the path prefix the crawl stays under.
	seed: string;
	scope: string;
	seedResource?: DiscoveryResourceSeed;
};

// A crawl takes everything under the seed's scope from every source: the
// seed page, an llms.txt index, sitemaps, and the links of every page it
// reads. An explicit llms.txt seed is the one closed list.
export async function startDiscovery(
	config: CrawlSettings,
): Promise<DiscoverySession> {
	const inputSeed = seedInputUrl(config.seedUrl);
	const llmsOptions: LlmsDiscoveryOptions = { cache: new Map() };
	if (llmsResourceUrl(inputSeed) !== undefined)
		return discoverListed(inputSeed, config);

	// The explicit seed does not depend on robots. Only speculative alternates
	// and discovered URLs must wait for that policy.
	const [seedResponse, robots] = await Promise.all([
		fetchCandidate({ url: inputSeed }, config, {
			alternateGate: (url) => resourceAllowed(url, config),
		}),
		loadRobots(new URL(inputSeed).origin, config),
	]);
	const inputScope = scopeFromSeed(inputSeed);
	// The seed failed; an index in its scope may still list the pages.
	if (!seedResponse.ok) {
		const indexed = await indexUrls(
			inputSeed,
			inputScope,
			robots,
			config,
			llmsOptions,
		);
		return {
			seed: inputSeed,
			scope: inputScope,
			frontier: staticDiscoveryFrontier(
				[seedEntry(inputSeed, "seed", seedResponse), ...indexed.urls],
				indexed.truncated,
			),
		};
	}

	const finalSeed = normalizeUrl(seedResponse.finalUrl);
	const seed = finalSeed ?? inputSeed;
	const seedResources = isHtmlResponse(seedResponse)
		? discoverPageResources(seedResponse.body, seedResponse.finalUrl, true)
		: discoverFetchedResources(seedResponse);
	const seedIsLanguageSelector = isLanguageSelector(
		seedResponse.finalUrl,
		seedResponse.body,
	);
	const scope = seedIsLanguageSelector
		? "/"
		: chooseScope(inputScope, seed, seedResources.links);
	const seedRobots =
		new URL(seed).origin === new URL(inputSeed).origin
			? robots
			: await loadRobots(new URL(seed).origin, config);
	// llms.txt is small and lists the cleanest sources, so the crawl waits
	// for it; sitemaps can be large and join the frontier when they arrive.
	const llms = await discoverLlmsCorpus(
		seed,
		scope,
		config,
		llmsOptions,
		config.max,
	);
	const frontier = createDiscoveryFrontier({
		config,
		// Failures and duplicates must not use up the page limit.
		attemptLimit: Math.min(maxCrawlPages, config.max * 2),
		seed,
		scope,
		robots: seedRobots,
		seedResponse,
		seedResources,
		seedIsLanguageSelector,
		finalSeed,
		inputSeed,
		indexUrls: llms,
	});
	const pending = discoverSitemapIndex(seed, scope, seedRobots, config).then(
		({ pages, truncated }) => frontier.addIndex(pages, truncated),
		() => frontier.addIndex([], true),
	);
	return { seed, scope, frontier, pending };
}

// An llms.txt seed is a closed list: its pages, and nothing they link to.
async function discoverListed(
	inputSeed: string,
	config: CrawlSettings,
): Promise<DiscoverySession> {
	await loadRobots(new URL(inputSeed).origin, config);
	const seedResponse = fetchText(inputSeed, config, {
		accept: preferredMarkdownAccept,
	});
	// The corpus reads the seed from here instead of fetching it again.
	const cache = new Map([[inputSeed, seedResponse]]);
	const listed = await discoverLlmsCorpus(
		inputSeed,
		"/",
		config,
		{ cache },
		// One more page than the limit shows the limit cut the list short.
		config.max + 1,
	);
	const response = await seedResponse;
	if (listed.length === 0)
		return {
			seed: inputSeed,
			scope: "/",
			frontier: staticDiscoveryFrontier([
				explicitLlmsSeedFailure(inputSeed, response),
			]),
		};
	return {
		seed: inputSeed,
		scope: "/",
		frontier: staticDiscoveryFrontier(
			listed.slice(0, config.max),
			listed.length > config.max,
		),
		seedResource: {
			url: inputSeed,
			finalUrl: normalizeResourceUrl(response.finalUrl) ?? inputSeed,
			source: "llms",
		},
	};
}

// The pages an llms.txt index and the sitemaps list in scope, llms first.
async function indexUrls(
	seed: string,
	scope: string,
	robots: Robots,
	config: CrawlSettings,
	llmsOptions: LlmsDiscoveryOptions,
) {
	const [llms, sitemap] = await Promise.all([
		discoverLlmsCorpus(seed, scope, config, llmsOptions, config.max),
		discoverSitemapIndex(seed, scope, robots, config),
	]);
	return { urls: [...llms, ...sitemap.pages], truncated: sitemap.truncated };
}

function explicitLlmsSeedFailure(
	inputSeed: string,
	response: FetchResult,
): DiscoveredUrl {
	return seedEntry(
		inputSeed,
		"llms",
		response.ok
			? emptyResourceResult(
					response,
					"llms resource did not list any in-scope pages",
				)
			: response,
	);
}

async function discoverSitemapIndex(
	seed: string,
	scope: string,
	robots: Robots,
	config: CrawlSettings,
): Promise<{ pages: DiscoveredUrl[]; truncated: boolean }> {
	const sitemap = await discoverSitemaps(seed, robots.sitemaps, config, {
		limit: config.max,
		scope,
		accept: (url) =>
			inScope(url, seed, scope) &&
			robots.allowed(url) &&
			pathAllowed(url, config),
		allowResource: (url) => resourceAllowed(url, config),
	});
	const pages: DiscoveredUrl[] = [];
	const seen = new Set<string>();
	for (const url of orderByTopic(sitemap.urls, seed, scope)) {
		addDiscovered(pages, seen, url, "sitemap", seed, scope);
		if (pages.length >= config.max) break;
	}
	return { pages, truncated: sitemap.truncated };
}

function seedEntry(
	url: string,
	source: DiscoveredUrl["source"],
	fetched: FetchResult,
): DiscoveredUrl {
	return { url, source, wasSeed: true, fetched };
}

export function seedInputUrl(raw: string) {
	const resource = llmsResourceUrl(raw);
	if (resource) return resource;
	const normalized = normalizeUrl(raw) ?? normalizeResourceUrl(raw);
	return normalized ? withRequestedSearch(raw, normalized) : raw;
}

export function withRequestedSearch(raw: string, normalized: string) {
	const search = URL.parse(raw)?.search;
	const seed = URL.parse(normalized);
	if (!search || !seed) return normalized;
	seed.search = search;
	return seed.href;
}
