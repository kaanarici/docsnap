import { maxGeneratedCapturePages } from "../core/config.ts";
import type {
	ConditionalRequest,
	DiscoveredUrl,
	DiscoveryResourceSeed,
	FetchResult,
	PipelineConfig,
} from "../core/types.ts";
import {
	classifyDiscoveryResource,
	looksLikeSpecificContentUrl,
} from "../core/url.ts";
import { isLanguageSelector } from "../extract/app-shell.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import { fetchText, preferredMarkdownAccept } from "../fetch/fetcher.ts";
import { emptyResourceResult } from "../fetch/result.ts";
import {
	createDiscoveryFrontier,
	type DiscoveryFrontier,
	staticDiscoveryFrontier,
} from "./frontier.ts";
import { discoverLlmsCorpus, type LlmsDiscoveryOptions } from "./llms.ts";
import {
	discoverFetchedResources,
	discoverPageResources,
	isHtmlResponse,
} from "./nav.ts";
import { loadRobots, type Robots, resourceAllowed } from "./robots.ts";
import { discoverSitemaps } from "./sitemap.ts";
import { candidateWindow, orderByTopic } from "./topic.ts";
import {
	addDiscovered,
	chooseScope,
	normalizeDiscoveryResourceUrl,
	normalizeUrl,
	pathAllowed,
	scopeFromSeed,
} from "./url.ts";

export type DiscoverySession = {
	frontier: DiscoveryFrontier;
	llmsCorpus?: true;
	seedResource?: DiscoveryResourceSeed;
};

// The first source that yields a corpus wins: an llms.txt index, then
// sitemaps, then the seed page's links expanded by crawling.
export async function startDiscovery(
	config: PipelineConfig,
	pageConditional?: ConditionalRequest,
	attemptLimit = config.max,
): Promise<DiscoverySession> {
	const inputSeed = seedInputUrl(config.seedUrl);
	if (config.pageOnly) {
		return {
			frontier: staticDiscoveryFrontier(
				await pageOnlyDiscovery(config, inputSeed, pageConditional),
			),
		};
	}

	const llmsOptions: LlmsDiscoveryOptions = { cache: new Map() };
	const llmsLimit = config.maxExplicit
		? attemptLimit
		: maxGeneratedCapturePages;

	if (classifyDiscoveryResource(inputSeed)?.source === "llms") {
		await loadRobots(new URL(inputSeed).origin, config);
		llmsOptions.cache?.set(
			inputSeed,
			fetchText(inputSeed, config, { accept: preferredMarkdownAccept }),
		);
		const listed = await discoverLlmsCorpus(
			inputSeed,
			inputSeed,
			"/",
			config,
			llmsOptions,
			llmsLimit,
		);
		const done = listed.map((item) =>
			item.url === inputSeed ? { ...item, wasSeed: true as const } : item,
		);
		const response = await llmsOptions.cache?.get(inputSeed);
		if (done.length === 0) {
			return {
				frontier: staticDiscoveryFrontier([
					await explicitLlmsSeedFailure(config, inputSeed, response),
				]),
			};
		}
		return {
			frontier: staticDiscoveryFrontier(done),
			llmsCorpus: true,
			seedResource: {
				url: inputSeed,
				finalUrl:
					(response && normalizeDiscoveryResourceUrl(response.finalUrl)) ??
					inputSeed,
				source: "llms",
			},
		};
	}

	// The explicit seed does not depend on robots. Only speculative alternates
	// and discovered URLs must wait for that policy.
	const [seedResponse] = await Promise.all([
		fetchCandidate({ url: inputSeed, source: "seed", wasSeed: true }, config, {
			alternateGate: (url) => resourceAllowed(url, config),
		}),
		loadRobots(new URL(inputSeed).origin, config),
	]);
	if (!seedResponse.ok) {
		const failedSeed = seedEntry(inputSeed, "seed", seedResponse);
		if (looksLikeSpecificContentUrl(inputSeed)) {
			return { frontier: staticDiscoveryFrontier([failedSeed]) };
		}
		const listed = await discoverLlmsCorpus(
			inputSeed,
			inputSeed,
			scopeFromSeed(inputSeed),
			config,
			llmsOptions,
			llmsLimit,
		);
		const corpus = isCorpus(listed, config);
		return {
			frontier: staticDiscoveryFrontier(
				corpus
					? seedFirstCorpus(failedSeed, listed, config, llmsLimit)
					: [failedSeed],
			),
			...(corpus ? { llmsCorpus: true as const } : {}),
		};
	}

	return resolveHtmlSeed(
		config,
		inputSeed,
		seedResponse,
		llmsOptions,
		attemptLimit,
	);
}

async function explicitLlmsSeedFailure(
	config: PipelineConfig,
	inputSeed: string,
	seedResponse?: FetchResult,
): Promise<DiscoveredUrl> {
	const response =
		seedResponse ??
		(await fetchText(inputSeed, config, { accept: preferredMarkdownAccept }));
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

async function resolveHtmlSeed(
	config: PipelineConfig,
	inputSeed: string,
	seedResponse: FetchResult,
	llmsOptions: LlmsDiscoveryOptions,
	attemptLimit: number,
): Promise<DiscoverySession> {
	const inputScope = scopeFromSeed(inputSeed);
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
	const robots = await loadRobots(new URL(seed).origin, config);
	const seedPage = seedEntry(seed, "seed", seedResponse);
	const llmsLimit = config.maxExplicit
		? attemptLimit
		: maxGeneratedCapturePages;

	let llmsOut: DiscoveredUrl[] = [];
	if (!looksLikeSpecificContentUrl(inputSeed)) {
		llmsOut = await discoverLlmsCorpus(
			seed,
			seed,
			scope,
			config,
			llmsOptions,
			llmsLimit,
		);
		if (isCorpus(llmsOut, config)) {
			return {
				frontier: staticDiscoveryFrontier(
					seedFirstCorpus(seedPage, llmsOut, config, llmsLimit),
				),
				llmsCorpus: true,
			};
		}
	}

	const sitemap = await discoverSitemapIndex(
		seed,
		scope,
		robots,
		config,
		attemptLimit,
	);
	if (isCorpus(sitemap.pages, config)) {
		return {
			frontier: staticDiscoveryFrontier(
				seedFirstCorpus(seedPage, sitemap.pages, config, attemptLimit),
				sitemap.truncated,
			),
		};
	}

	return {
		frontier: createDiscoveryFrontier({
			config,
			attemptLimit,
			seed,
			scope,
			robots,
			seedResponse,
			seedResources,
			seedIsLanguageSelector,
			finalSeed,
			inputSeed,
			indexUrls: [...llmsOut, ...sitemap.pages],
		}),
	};
}

async function discoverSitemapIndex(
	seed: string,
	scope: string,
	robots: Robots,
	config: PipelineConfig,
	attemptLimit: number,
): Promise<{ pages: DiscoveredUrl[]; truncated: boolean }> {
	const sitemap = await discoverSitemaps(seed, robots.sitemaps, config, {
		limit: candidateWindow(attemptLimit),
		scope,
		accept: (url) => robots.allowed(url) && pathAllowed(url, config),
		allowResource: (url) => resourceAllowed(url, config),
	});
	const pages: DiscoveredUrl[] = [];
	const seen = new Set<string>();
	for (const url of orderByTopic(sitemap.urls, seed, scope)) {
		addDiscovered(pages, seen, url, "sitemap", seed, scope);
		if (pages.length >= attemptLimit) break;
	}
	return { pages, truncated: sitemap.truncated };
}

function isCorpus(out: DiscoveredUrl[], config: PipelineConfig) {
	return out.length >= Math.min(config.max, 3);
}

function seedEntry(
	url: string,
	source: DiscoveredUrl["source"],
	fetched: FetchResult,
): DiscoveredUrl {
	return { url, source, wasSeed: true, fetched };
}

export function seedInputUrl(raw: string) {
	const resource = classifyDiscoveryResource(raw);
	if (resource) return resource.url;
	const normalized = normalizeUrl(raw) ?? normalizeDiscoveryResourceUrl(raw);
	return normalized ? withRequestedSearch(raw, normalized) : raw;
}

// The supplied page is always attempted; robots.txt only gates the Markdown
// alternate docsnap chooses on its own.
export async function pageOnlyDiscovery(
	config: PipelineConfig,
	inputSeed: string,
	pageConditional?: ConditionalRequest,
): Promise<DiscoveredUrl[]> {
	const pageSeed = withRequestedSearch(config.seedUrl, inputSeed);
	const item: DiscoveredUrl = { url: pageSeed, source: "seed", wasSeed: true };
	const fetched = await fetchCandidate(item, config, {
		conditional: pageConditional,
		alternateGate: (url) => resourceAllowed(url, config),
	});
	return [{ ...item, fetched }];
}

export function seedFirstCorpus(
	seed: DiscoveredUrl,
	corpus: DiscoveredUrl[],
	config: PipelineConfig,
	limit = config.max,
): DiscoveredUrl[] {
	const out: DiscoveredUrl[] = [{ ...seed }];
	const seen = new Set([seed.url]);
	for (const item of corpus) {
		if (seen.has(item.url)) continue;
		if (out.length >= limit) break;
		seen.add(item.url);
		out.push(item);
	}
	return out;
}

export function withRequestedSearch(raw: string, normalized: string) {
	try {
		const requested = new URL(raw);
		if (!requested.search) return normalized;
		const seed = new URL(normalized);
		seed.search = requested.search;
		return seed.href;
	} catch {
		return normalized;
	}
}
