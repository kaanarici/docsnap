import type { PageCache } from "../core/cache.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import {
	type CrawlSettings,
	type DiscoveredUrl,
	type FetchedUrl,
	type FetchResult,
	isNotModified,
	type Settings,
} from "../core/types.ts";
import { normalizeUrl } from "../core/url.ts";
import { pathAllowed } from "../discover/scope.ts";
import { type ExtractionOptions, extractPage } from "../extract/page.ts";
import { isMarkdownLike } from "../fetch/body.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import {
	type FetchUrlGate,
	fetchText,
	pluginContext,
} from "../fetch/fetcher.ts";
import { failed, filteredNonPageResult } from "../fetch/result.ts";
import {
	type ChromeSession,
	needsChrome,
	renderChromePage,
	renderRecovered,
} from "../render/session.ts";
import type { CaptureRequest } from "../render/snapshot.ts";
import type { Inspection } from "./page.ts";
import { identical, revalidated } from "./reuse.ts";

export type InspectContext = {
	chrome: ChromeSession;
	// Robots gate for pages DocSnap chose itself; the explicit seed has none.
	gate?: FetchUrlGate;
	// Robots gate for a guessed Markdown alternate; defaults to gate. A crawl
	// gates the seed's alternate too, since DocSnap chose that URL itself.
	alternateGate?: FetchUrlGate;
	// Crawl path filters, applied to where a discovered page finally landed.
	filters?: Pick<CrawlSettings, "include" | "exclude">;
	extraction?: ExtractionOptions;
	keepRaw?: boolean;
	capture?: CaptureRequest;
	// Pages an earlier crawl read: an unchanged one is reused, not fetched.
	cache?: PageCache;
};

// Fetches a URL unless discovery already did, extracts it, retries an
// unreadable page through its Markdown alternate, and renders app shells
// (or every page, with render "always") in local Chrome.
export async function inspect(
	item: DiscoveredUrl,
	settings: Settings,
	context: InspectContext,
): Promise<Inspection> {
	const source = await fetchSource(item, settings, context);
	if ("reused" in source) return source.reused;
	const extraction: ExtractionOptions = {
		...context.extraction,
		ocr: settings.ocr,
		signal: settings.signal,
		plugins: {
			list: settings.plugins,
			context: pluginContext(settings, context.gate),
		},
	};
	const first: FetchedUrl = {
		source: item.source,
		...(item.wasSeed ? { wasSeed: true as const } : {}),
		result: admitted(source.result, item.wasSeed === true, context),
	};
	const read = await extractRecovering(
		first,
		item,
		settings,
		context,
		extraction,
	);
	if (read.inspection.reused) return read.inspection;
	const { result } = read.input;
	return renderAsked(
		result.ok
			? { ...read.inspection, contentType: result.contentType }
			: read.inspection,
		{ read: read.input, fetched: first },
		settings,
		context,
		extraction,
	);
}

// What discovery fetched, or a fresh fetch. With a cache the fetch is
// conditional, and a page its server says is unchanged comes back whole.
async function fetchSource(
	item: DiscoveredUrl,
	settings: Settings,
	context: InspectContext,
): Promise<{ result: FetchResult } | { reused: Inspection }> {
	if (item.fetched) return { result: item.fetched };
	const { cache, gate } = context;
	if (cache) {
		const fetched = await fetchCandidate(item, settings, { gate }, (url) =>
			cache.validators(url),
		);
		if (!isNotModified(fetched)) return { result: fetched };
		const reused = await revalidated(cache, fetched, item, context.filters);
		if (reused) return { reused };
	}
	// A page the cache could not give back is fetched in full.
	return { result: await fetchCandidate(item, settings, { gate }) };
}

// Extracts the page. A negotiated Markdown export that is empty is read
// again as HTML, and a page that is still unreadable through its Markdown
// alternate. A source a crawl read before, byte for byte, comes back from
// its cache instead. Returns the input the page was finally read from.
async function extractRecovering(
	first: FetchedUrl,
	item: DiscoveredUrl,
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
): Promise<{ inspection: Inspection; input: FetchedUrl }> {
	const { cache, gate } = context;
	const read = async (
		input: FetchedUrl,
	): Promise<{ inspection: Inspection; input: FetchedUrl }> => ({
		input,
		inspection:
			(cache && (await identical(cache, input.result, item))) ??
			(await extractPage(input, extraction)),
	});
	let current = await read(first);
	const { inspection, input } = current;
	if (
		!inspection.reused &&
		!inspection.record.ok &&
		inspection.record.failureKind === "empty" &&
		negotiatedMarkdown(input.result)
	) {
		// A site's Markdown export can be empty where its HTML page is not
		// (Next.js versioned docs export only frontmatter).
		const html = await fetchText(input.result.url, settings, { gate });
		if (html.ok && !isMarkdownLike(html))
			current = await read({
				...input,
				result: admitted(html, item.wasSeed === true, context),
			});
	}
	const { record } = current.inspection;
	const { result } = current.input;
	if (
		!record.ok &&
		(record.failureKind === "app_shell" || record.failureKind === "empty") &&
		result.ok &&
		!settings.preferMarkdown &&
		extraction.fragment === undefined
	) {
		// An unreadable page may still publish its content as Markdown, next
		// to where it landed: a listed page.md that 404s can fall back to
		// page/, whose own page.md exists.
		const alternate = await fetchCandidate({ url: result.finalUrl }, settings, {
			gate,
			alternateGate: context.alternateGate ?? gate,
			fallback: result,
		});
		if (alternate !== result)
			current = await read({ ...current.input, result: alternate });
	}
	return current;
}

// Chrome reads pages only when asked to (auto: app shells; always: every
// page). A screenshot or PDF is itself a request for Chrome, and one that
// could not be captured says why.
async function renderAsked(
	inspection: Inspection,
	// The input the page was read from, and the response first fetched for
	// it, which differ when the page was read through its Markdown copy.
	inputs: { read: FetchedUrl; fetched: FetchedUrl },
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
): Promise<Inspection> {
	const { capture } = context;
	const captures = Boolean(capture?.screenshot || capture?.pdf);
	const wantsChrome =
		captures ||
		settings.render === "always" ||
		(settings.render === "auto" && needsChrome(inspection.record));
	let result = inspection;
	if (wantsChrome && renderable(inputs.read))
		result = await renderInChrome(
			inspection,
			inputs.read,
			settings,
			context,
			extraction,
		);
	else if (captures && renderable(inputs.fetched)) {
		// Captures show the page as a browser shows it, even when its text
		// came from its Markdown copy, which stays the page's text.
		const rendered = await renderInChrome(
			inspection,
			inputs.fetched,
			settings,
			context,
			extraction,
		);
		if (rendered.captures)
			result = { ...inspection, captures: rendered.captures };
	} else if (wantsChrome)
		result = uncaptured(inspection, capture, "the page is not HTML");
	const { result: source } = inputs.read;
	if (context.keepRaw && source.ok && result.raw === undefined)
		result = { ...result, raw: source.document ?? source.body };
	return result;
}

// Whether Chrome can render the input: an HTML response.
function renderable({ result }: FetchedUrl): boolean {
	return result.ok && !result.document && /html/i.test(result.contentType);
}

// The page as Chrome rendered it, when the render gives it something to
// read; otherwise the page as it was, with what the render said. Either
// way, with each capture asked for, or why it is missing.
async function renderInChrome(
	inspection: Inspection,
	input: FetchedUrl,
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
): Promise<Inspection> {
	const { chrome, capture } = context;
	const rendered = await renderChromePage(chrome, input, settings, capture);
	if (!rendered)
		return uncaptured(
			inspection,
			capture,
			chrome.unavailable
				? `Chrome unavailable: ${chrome.unavailable}`
				: "the Chrome render was skipped",
		);
	if (!rendered.ok) {
		const error = rendered.error.slice(0, 300);
		const { record } = inspection;
		return uncaptured(
			record.ok
				? inspection
				: {
						...inspection,
						record: {
							...record,
							error: `client render: ${error}`,
							...(rendered.kind === "timeout"
								? { failureKind: "timeout" as const }
								: {}),
						},
					},
			capture,
			`Chrome render failed: ${error}`,
		);
	}
	const captured = rendered.captures
		? { ...inspection, captures: rendered.captures }
		: inspection;
	const page: FetchedUrl = {
		...input,
		result: admitted(rendered.result, input.wasSeed === true, context),
	};
	const read = await extractPage(page, extraction);
	renderRecovered(chrome, read.record.ok);
	if (!read.record.ok)
		return !page.result.ok || extraction.fragment !== undefined
			? { ...captured, record: read.record }
			: captured;
	const links = [
		...new Set([
			...inspection.resources.links,
			...(inspection.resources.next ? [inspection.resources.next] : []),
			...read.resources.links,
		]),
	];
	// Plugins that failed on the response Chrome replaced failed on this read.
	const pluginFailures = [
		...(inspection.record.pluginFailures ?? []),
		...(read.record.pluginFailures ?? []),
	];
	return {
		...captured,
		record: {
			...read.record,
			byteSource: "chrome",
			...(pluginFailures.length ? { pluginFailures } : {}),
		},
		resources: {
			...read.resources,
			links: links.slice(0, maxLinksPerPage),
			truncated:
				inspection.resources.truncated ||
				read.resources.truncated ||
				links.length > maxLinksPerPage,
		},
		...(context.keepRaw && rendered.result.ok
			? { raw: rendered.result.body }
			: {}),
	};
}

// The inspection with each capture asked for missing, for the same reason.
function uncaptured(
	inspection: Inspection,
	capture: CaptureRequest | undefined,
	reason: string,
): Inspection {
	if (!capture?.screenshot && !capture?.pdf) return inspection;
	const missing = { ok: false as const, error: reason };
	return {
		...inspection,
		captures: {
			...(capture.screenshot ? { screenshot: missing } : {}),
			...(capture.pdf ? { pdf: missing } : {}),
		},
	};
}

// The result, unless the crawl's path filters exclude where it landed.
function admitted(
	result: FetchResult,
	wasSeed: boolean,
	context: InspectContext,
): FetchResult {
	return context.filters
		? rejectFiltered(result, wasSeed, context.filters)
		: result;
}

// A discovered page that redirected outside the crawl's path filters, or to
// a URL that is not a page, is not captured.
function rejectFiltered(
	result: FetchResult,
	wasSeed: boolean,
	filters: Pick<CrawlSettings, "include" | "exclude">,
): FetchResult {
	if (!result.ok) return result;
	if (!wasSeed && !pathAllowed(result.finalUrl, filters)) {
		return failed(
			result.url,
			result.finalUrl,
			result.status,
			"redirected to a path excluded by crawl filters",
			"blocked",
			result.redirects,
		);
	}
	if (normalizeUrl(result.finalUrl)) return result;
	return filteredNonPageResult(result, true);
}

// Markdown the server chose through content negotiation for a URL that
// did not ask for a Markdown file.
function negotiatedMarkdown(result: FetchResult) {
	return (
		result.ok &&
		!result.document &&
		!result.sourceUrl &&
		isMarkdownLike(result) &&
		!/\.(?:md|mdx|txt)$/i.test(new URL(result.url).pathname)
	);
}
