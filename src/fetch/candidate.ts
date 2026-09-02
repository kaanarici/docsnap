import { runBounded } from "../core/parallel.ts";
import { hasMarkdownBody } from "../core/text.ts";
import type {
	ConditionalRequest,
	DiscoveredUrl,
	FetchedUrl,
	FetchResult,
	PipelineConfig,
} from "../core/types.ts";
import { isDocumentPath } from "../core/url.ts";
import { normalizeUrl } from "../discover/url.ts";
import { isMarkdownLike } from "../extract/content.ts";
import {
	type FetchUrlGate,
	fetchText,
	preferredMarkdownAccept,
} from "./fetcher.ts";

type AlternateSupport = "supported" | "unsupported";

const supportByConfig = new WeakMap<
	PipelineConfig,
	Map<string, AlternateSupport>
>();
const markdownContentType = /markdown|mdx|text\/plain/i;

export function markdownAlternateUrl(raw: string): string | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (
		url.search ||
		/\.(?:md|mdx|txt)$/i.test(url.pathname) ||
		isDocumentPath(url.pathname)
	) {
		return undefined;
	}
	if (url.pathname.endsWith("/")) url.pathname = `${url.pathname}index.md`;
	else if (/\.x?html?$/i.test(url.pathname)) {
		url.pathname = url.pathname.replace(/\.x?html?$/i, ".md");
	} else url.pathname = `${url.pathname}.md`;
	url.hash = "";
	return normalizeUrl(url.href);
}

// Fetches one candidate page. A Markdown alternate (<path>.md) is tried
// first on every origin until that origin misses once; the page itself is
// then requested with a Markdown-first Accept header.
export async function fetchCandidate(
	item: DiscoveredUrl,
	config: PipelineConfig,
	conditional?: ConditionalRequest,
	allowUrl?: FetchUrlGate,
	alternateAllowed: FetchUrlGate | undefined = allowUrl,
): Promise<FetchResult> {
	const alternate = markdownAlternateUrl(item.url);
	if (alternate) {
		const origin = new URL(item.url).origin;
		const support = supportFor(config);
		if (
			support.get(origin) !== "unsupported" &&
			(await allowed(alternate, alternateAllowed))
		) {
			const probe = await fetchText(
				alternate,
				config,
				preferredMarkdownAccept,
				conditional,
				allowUrl,
				{ followRouteFallbacks: false },
			);
			if (usableAlternate(probe)) {
				support.set(origin, "supported");
				return {
					...probe,
					url: item.url,
					finalUrl: item.url,
					sourceUrl: probe.finalUrl,
				};
			}
			if (probe.ok || probe.failureKind !== "timeout") {
				support.set(origin, "unsupported");
			}
		}
	}
	let result = await fetchText(
		item.url,
		config,
		preferredMarkdownAccept,
		conditional,
		allowUrl,
	);
	if (
		result.ok &&
		!result.notModified &&
		!result.document &&
		isMarkdownLike(result) &&
		!hasMarkdownBody(result.body)
	) {
		result = await fetchText(
			item.url,
			config,
			undefined,
			conditional,
			allowUrl,
		);
	}
	return result;
}

export function fetchMany(
	urls: DiscoveredUrl[],
	config: PipelineConfig,
	conditionalFor?: (item: DiscoveredUrl) => ConditionalRequest | undefined,
	allowUrl?: FetchUrlGate,
): Promise<FetchedUrl[]> {
	return runBounded(
		urls,
		{
			concurrency: config.concurrency,
			perOrigin: config.perOrigin,
			key: (item) => new URL(item.url).origin,
		},
		(item) => fetchDiscovered(item, config, conditionalFor, allowUrl),
	);
}

async function fetchDiscovered(
	item: DiscoveredUrl,
	config: PipelineConfig,
	conditionalFor?: (item: DiscoveredUrl) => ConditionalRequest | undefined,
	allowUrl?: FetchUrlGate,
): Promise<FetchedUrl> {
	const discovery: Pick<FetchedUrl, "source" | "wasSeed" | "metadata"> = {
		source: item.source,
	};
	if (item.wasSeed) discovery.wasSeed = true;
	if (item.metadata) discovery.metadata = item.metadata;
	if (
		item.fetched &&
		!item.fetched.ok &&
		item.fetched.error === "blocked by robots.txt"
	) {
		return { ...discovery, result: item.fetched };
	}
	const result =
		item.fetched ??
		(await fetchCandidate(item, config, conditionalFor?.(item), allowUrl));
	return { ...discovery, result };
}

function usableAlternate(probe: FetchResult) {
	if (!probe.ok) return false;
	if (probe.notModified) return true;
	if (probe.document) return false;
	const type = probe.contentType.split(";")[0]?.trim() ?? "";
	if (type ? !markdownContentType.test(type) : !isMarkdownLike(probe)) {
		return false;
	}
	return hasMarkdownBody(probe.body);
}

function supportFor(config: PipelineConfig) {
	let support = supportByConfig.get(config);
	if (!support) {
		support = new Map();
		supportByConfig.set(config, support);
	}
	return support;
}

async function allowed(url: string, gate: FetchUrlGate | undefined) {
	if (!gate) return true;
	try {
		return await gate(url);
	} catch {
		return false;
	}
}
