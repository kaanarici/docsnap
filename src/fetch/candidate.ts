import { mediaType } from "../core/media.ts";
import { awaitWithSignal } from "../core/parallel.ts";
import { hasMarkdownBody } from "../core/text.ts";
import {
	type DiscoveredUrl,
	type FetchResult,
	isNotModified,
	type NotModified,
	type Settings,
} from "../core/types.ts";
import { isDocumentPath, normalizeUrl } from "../core/url.ts";
import { isMarkdownLike } from "./body.ts";
import {
	type FetchUrlGate,
	fetchText,
	preferredMarkdownAccept,
} from "./fetcher.ts";
import type { Conditional } from "./validators.ts";

type AlternateSupport = "supported" | "unsupported";

const supportBySettings = new WeakMap<
	Settings,
	Map<string, AlternateSupport | Promise<void>>
>();
const markdownContentType = /markdown|mdx|text\/plain/i;

export function markdownAlternateUrl(raw: string): string | undefined {
	const url = URL.parse(raw);
	if (!url) return undefined;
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
	return normalizeUrl(url.href);
}

export type CandidateOptions = {
	// Gates redirects of the requested page.
	gate?: FetchUrlGate | undefined;
	// Gates the guessed Markdown alternate; defaults to gate.
	alternateGate?: FetchUrlGate | undefined;
	// An already-fetched response to return when no alternate is usable.
	fallback?: FetchResult;
};

// Fetch the requested URL directly unless Markdown preference is explicit.
// Recovery may probe an alternate while retaining the already-fetched fallback;
// a failed probe must not download the original response a second time.
export function fetchCandidate(
	item: Pick<DiscoveredUrl, "url">,
	settings: Settings,
	options?: CandidateOptions,
): Promise<FetchResult>;
// A conditional fetch may learn that the source has not changed.
export function fetchCandidate(
	item: Pick<DiscoveredUrl, "url">,
	settings: Settings,
	options: CandidateOptions,
	conditional: Conditional | undefined,
): Promise<FetchResult | NotModified>;
export async function fetchCandidate(
	item: Pick<DiscoveredUrl, "url">,
	settings: Settings,
	options: CandidateOptions = {},
	conditional?: Conditional,
): Promise<FetchResult | NotModified> {
	const { gate, alternateGate = gate, fallback } = options;
	if (!settings.preferMarkdown && !fallback)
		return fetchNegotiated(item.url, settings, gate, conditional);
	const alternate = markdownAlternateUrl(item.url);
	if (alternate) {
		const origin = new URL(item.url).origin;
		const support = supportFor(settings);
		const pending = support.get(origin);
		if (pending instanceof Promise) {
			await awaitWithSignal(pending, settings.signal);
			return fetchCandidate(item, settings, options, conditional);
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
				if (await allowed(alternate, alternateGate)) {
					const probe = await fetchText(
						alternate,
						settings,
						{
							accept: preferredMarkdownAccept,
							gate,
							followRouteFallbacks: false,
						},
						conditional,
					);
					if (isNotModified(probe)) {
						if (support.get(origin) !== "unsupported")
							support.set(origin, "supported");
						return { ...probe, url: item.url };
					}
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
	return fallback ?? fetchNegotiated(item.url, settings, gate, conditional);
}

async function fetchNegotiated(
	url: string,
	settings: Settings,
	gate: FetchUrlGate | undefined,
	conditional: Conditional | undefined,
): Promise<FetchResult | NotModified> {
	// Rendering every page in Chrome needs the HTML page itself.
	if (settings.render === "always")
		return fetchText(url, settings, { gate }, conditional);
	let result = await fetchText(
		url,
		settings,
		{ gate, accept: preferredMarkdownAccept },
		conditional,
	);
	if (
		!isNotModified(result) &&
		result.ok &&
		!result.document &&
		isMarkdownLike(result) &&
		!hasMarkdownBody(result.body)
	) {
		result = await fetchText(url, settings, { gate }, conditional);
	}
	return result;
}

function usableAlternate(probe: FetchResult) {
	if (!probe.ok || probe.document) return false;
	const type = mediaType(probe.contentType);
	if (type ? !markdownContentType.test(type) : !isMarkdownLike(probe)) {
		return false;
	}
	return hasMarkdownBody(probe.body);
}

function supportFor(settings: Settings) {
	let support = supportBySettings.get(settings);
	if (!support) {
		support = new Map();
		supportBySettings.set(settings, support);
	}
	return support;
}

// Whether the gate lets the guessed alternate be probed. One that cannot
// decide, as when robots.txt did not load before the run was cancelled,
// allows no guess: the alternate is optional, and the requested page goes
// through its own checks.
async function allowed(url: string, gate: FetchUrlGate | undefined) {
	if (!gate) return true;
	try {
		return await gate(url);
	} catch {
		return false;
	}
}
