import { awaitWithSignal } from "../core/parallel.ts";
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
	Map<string, AlternateSupport | Promise<void>>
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

// Fetch the requested URL directly unless Markdown preference is explicit.
// Recovery may probe an alternate while retaining the already-fetched fallback;
// a failed probe must not download the original response a second time.
export async function fetchCandidate(
	item: DiscoveredUrl,
	config: PipelineConfig,
	conditional?: ConditionalRequest,
	allowUrl?: FetchUrlGate,
	alternateAllowed: FetchUrlGate | undefined = allowUrl,
	fallback?: FetchResult,
): Promise<FetchResult> {
	if (!config.preferMarkdown && !fallback)
		return fetchNegotiated(item.url, config, conditional, allowUrl);
	const alternate = markdownAlternateUrl(item.url);
	if (alternate) {
		const origin = new URL(item.url).origin;
		const support = supportFor(config);
		const pending = support.get(origin);
		if (pending instanceof Promise) {
			await awaitWithSignal(pending, config.signal);
			return fetchCandidate(
				item,
				config,
				conditional,
				allowUrl,
				alternateAllowed,
				fallback,
			);
		}
		if (pending !== "unsupported") {
			let release = () => {};
			if (pending === undefined) {
				support.set(
					origin,
					new Promise<void>((resolve) => {
						release = resolve;
					}),
				);
			}
			try {
				if (await allowed(alternate, alternateAllowed)) {
					const probe = await fetchText(
						alternate,
						config,
						preferredMarkdownAccept,
						conditional,
						allowUrl,
						{ followRouteFallbacks: false },
					);
					if (usableAlternate(probe)) {
						if (support.get(origin) !== "unsupported")
							support.set(origin, "supported");
						return {
							...probe,
							url: item.url,
							finalUrl: item.url,
							sourceUrl: probe.finalUrl,
						};
					}
					support.set(origin, "unsupported");
				}
			} finally {
				if (support.get(origin) instanceof Promise) support.delete(origin);
				release();
			}
		}
	}
	return fallback ?? fetchNegotiated(item.url, config, conditional, allowUrl);
}

export async function fetchNegotiated(
	url: string,
	config: PipelineConfig,
	conditional?: ConditionalRequest,
	allowUrl?: FetchUrlGate,
): Promise<FetchResult> {
	let result = await fetchText(
		url,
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
		result = await fetchText(url, config, undefined, conditional, allowUrl);
	}
	return result;
}

export async function fetchDiscovered(
	item: DiscoveredUrl,
	config: PipelineConfig,
	conditionalFor?: (item: DiscoveredUrl) => ConditionalRequest | undefined,
	allowUrl?: FetchUrlGate,
): Promise<FetchedUrl> {
	const discovery: Pick<FetchedUrl, "source" | "wasSeed"> = {
		source: item.source,
	};
	if (item.wasSeed) discovery.wasSeed = true;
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
