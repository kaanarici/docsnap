import type { PageCache } from "../core/cache.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import {
	type CrawlSettings,
	type DiscoveredUrl,
	type FetchedUrl,
	type FetchResult,
	isNotModified,
	type PageResources,
	type Settings,
} from "../core/types.ts";
import { normalizeUrl } from "../core/url.ts";
import { pathAllowed } from "../discover/scope.ts";
import { type ExtractionOptions, extractPage } from "../extract/html.ts";
import { isMarkdownLike } from "../fetch/body.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import {
	type FetchUrlGate,
	fetchText,
	pluginContext,
} from "../fetch/fetcher.ts";
import { failed, filteredNonPageResult } from "../fetch/result.ts";
import type { CaptureRequest } from "../render/chromium.ts";
import {
	type ChromeSession,
	chromeStopped,
	needsChrome,
	renderChromePage,
	skipChrome,
} from "../render/session.ts";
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
	const input: FetchedUrl = {
		source: item.source,
		...(item.wasSeed ? { wasSeed: true as const } : {}),
		result: admitted(source.result, item.wasSeed === true, context),
	};
	const extraction: ExtractionOptions = {
		...context.extraction,
		ocr: settings.ocr,
		signal: settings.signal,
		plugins: {
			list: settings.plugins,
			context: pluginContext(settings, context.gate),
		},
	};
	const inspection = await extractRecovering(
		input,
		item,
		settings,
		context,
		extraction,
	);
	if (inspection.reused) return inspection;
	if (input.result.ok) inspection.contentType = input.result.contentType;
	await renderAsked(inspection, input, settings, context, extraction);
	return inspection;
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
// its cache instead.
async function extractRecovering(
	input: FetchedUrl,
	item: DiscoveredUrl,
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
): Promise<Inspection> {
	const { cache, gate } = context;
	const read = async () =>
		(cache && (await identical(cache, input.result, item))) ??
		(await extractInput(input, extraction));
	let inspection = await read();
	if (
		!inspection.reused &&
		!inspection.record.ok &&
		inspection.record.failureKind === "empty" &&
		negotiatedMarkdown(input.result)
	) {
		// A site's Markdown export can be empty where its HTML page is not
		// (Next.js versioned docs export only frontmatter).
		const html = await fetchText(input.result.url, settings, { gate });
		if (html.ok && !isMarkdownLike(html)) {
			input.result = admitted(html, item.wasSeed === true, context);
			inspection = await read();
		}
	}
	const { record } = inspection;
	if (
		!record.ok &&
		(record.failureKind === "app_shell" || record.failureKind === "empty") &&
		input.result.ok &&
		!settings.preferMarkdown &&
		extraction.fragment === undefined
	) {
		// An unreadable page may still publish its content as Markdown, next
		// to where it landed: a listed page.md that 404s can fall back to
		// page/, whose own page.md exists.
		const alternate = await fetchCandidate(
			{ url: input.result.finalUrl },
			settings,
			{
				gate,
				alternateGate: context.alternateGate ?? gate,
				fallback: input.result,
			},
		);
		if (alternate !== input.result) {
			input.result = alternate;
			inspection = await read();
		}
	}
	return inspection;
}

// Chrome reads pages only when asked to (auto: app shells; always: every
// page). A screenshot or PDF is itself a request for Chrome, and one that
// could not be captured says why.
async function renderAsked(
	inspection: Inspection,
	input: FetchedUrl,
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
) {
	const wantsCapture = Boolean(
		context.capture?.screenshot || context.capture?.pdf,
	);
	const renderable =
		input.result.ok &&
		!input.result.document &&
		/html/i.test(input.result.contentType);
	if (
		renderable &&
		(wantsCapture ||
			settings.render === "always" ||
			(settings.render === "auto" && needsChrome(inspection.record)))
	) {
		await renderInto(inspection, input, settings, context, extraction);
	}
	if (context.keepRaw && input.result.ok)
		inspection.raw ??= input.result.document ?? input.result.body;
	if (!wantsCapture) return;
	const reason =
		inspection.captureError ??
		(!renderable
			? "the page is not HTML"
			: context.chrome.unavailable
				? `Chrome unavailable: ${context.chrome.unavailable}`
				: "the Chrome render was skipped");
	inspection.capture ??= {};
	const capture = inspection.capture;
	for (const [key, label] of [
		["screenshot", "Screenshot"],
		["pdf", "PDF"],
	] as const)
		if (context.capture?.[key] && !capture[key]) {
			capture.warnings ??= [];
			capture.warnings.push(`${label} unavailable: ${reason}`);
		}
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

async function extractInput(
	input: FetchedUrl,
	extraction: ExtractionOptions,
): Promise<Inspection> {
	let resources: PageResources = { links: [] };
	const record = await extractPage(
		input,
		(value) => {
			resources = value;
		},
		extraction,
	);
	return { record, resources };
}

async function renderInto(
	inspection: Inspection,
	input: FetchedUrl,
	settings: Settings,
	context: InspectContext,
	extraction: ExtractionOptions,
) {
	const { chrome } = context;
	if (chromeStopped(chrome)) {
		skipChrome(
			chrome,
			1,
			chrome.unavailable ? undefined : (chrome.stopReason ?? "no_recovery"),
		);
		return;
	}
	const rendered = await renderChromePage(
		chrome,
		input,
		settings,
		context.capture,
	);
	if (!rendered) {
		skipChrome(chrome, 1);
		return;
	}
	if (!rendered.ok) {
		chrome.failed++;
		chrome.misses++;
		if (context.capture)
			inspection.captureError = `Chrome render failed: ${rendered.error.slice(0, 300)}`;
		if (!inspection.record.ok) {
			inspection.record.error = `client render: ${rendered.error.slice(0, 300)}`;
			if (rendered.kind === "timeout")
				inspection.record.failureKind = "timeout";
		}
		return;
	}
	chrome.rendered++;
	if (rendered.capture) inspection.capture = rendered.capture;
	const page: FetchedUrl = {
		...input,
		result: admitted(rendered.result, input.wasSeed === true, context),
	};
	const renderedInspection = await extractInput(page, extraction);
	const record = renderedInspection.record;
	if (!record.ok) {
		chrome.misses++;
		if (!page.result.ok || extraction.fragment !== undefined)
			inspection.record = record;
		return;
	}
	chrome.recovered++;
	chrome.misses = 0;
	record.byteSource = "chrome";
	const links = [
		...new Set([
			...inspection.resources.links,
			...(inspection.resources.next ? [inspection.resources.next] : []),
			...renderedInspection.resources.links,
		]),
	];
	inspection.resources = {
		...renderedInspection.resources,
		links: links.slice(0, maxLinksPerPage),
		truncated:
			inspection.resources.truncated ||
			renderedInspection.resources.truncated ||
			links.length > maxLinksPerPage,
	};
	inspection.record = record;
	if (context.keepRaw && rendered.result.ok)
		inspection.raw = rendered.result.body;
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
