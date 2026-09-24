import { InputError } from "../core/errors.ts";
import { hashContent } from "../core/hash.ts";
import { maxLinksPerPage } from "../core/limits.ts";
import { markdownImages } from "../core/markdown.ts";
import {
	type CachedPage,
	type CrawlSettings,
	type DiscoveredUrl,
	type FetchedUrl,
	type FetchResult,
	isNotModified,
	type NotModified,
	type Page,
	type PageCache,
	type PageRecord,
	type PageResources,
	type ReadResult,
	type Settings,
	type Validators,
} from "../core/types.ts";
import { normalizeUrl } from "../core/url.ts";
import { pathAllowed } from "../discover/scope.ts";
import { sectionMarkdown, sectionsOf } from "../extract/headings.ts";
import { type ExtractionOptions, extractPage } from "../extract/html.ts";
import { markdownPublicLinks, publicHrefs } from "../extract/page-record.ts";
import { isMarkdownLike } from "../fetch/body.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import {
	type FetchUrlGate,
	fetchText,
	pluginContext,
} from "../fetch/fetcher.ts";
import { failed, filteredNonPageResult } from "../fetch/result.ts";
import type { CaptureRequest, RenderCapture } from "../render/chromium.ts";
import {
	type ChromeSession,
	chromeStopped,
	closeChromeSession,
	createChromeSession,
	needsChrome,
	readChromeBudgetMs,
	renderChromePage,
	skipChrome,
} from "../render/session.ts";
import { type FetchOptions, publicUrl, resolveSettings } from "../settings.ts";

export type ReadOptions = FetchOptions & {
	// Return one heading and its subsections; IDs appear in sections.
	section?: string;
	// Return one exact source element (definition, list item, heading).
	fragment?: string;
	// Keep the fetched source on the page as raw: text, or a document's or
	// image's bytes.
	raw?: boolean;
	// Capture the rendered page with local Chrome.
	screenshot?: boolean;
	pdf?: boolean;
};

export type Inspection = {
	record: PageRecord;
	resources: PageResources;
	raw?: string | Uint8Array;
	capture?: RenderCapture;
	// Why the Chrome render behind a requested capture failed.
	captureError?: string;
	// The page, whole from the cache: its server said it had not changed,
	// or sent the same bytes.
	reused?: Page;
	// The content type of the response a page was read from.
	contentType?: string;
};

type InspectContext = {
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

// Reads one URL into a page: Markdown plus the sections, links, and images
// derived from it. Nothing is written to disk.
export async function read(
	url: string,
	options: ReadOptions = {},
): Promise<ReadResult> {
	const { section, fragment } = options;
	validateSelection(section, fragment);
	const settings = resolveSettings(options);
	const seedUrl = publicUrl(url);
	const chrome = createChromeSession(
		readChromeBudgetMs(settings, Boolean(options.screenshot || options.pdf)),
	);
	const item: DiscoveredUrl = { url: seedUrl, source: "seed", wasSeed: true };
	try {
		// Fragments, screenshots, and PDFs need the HTML page, not the
		// Markdown a site may serve when asked for it.
		if (fragment !== undefined || options.screenshot || options.pdf) {
			item.fetched = await fetchText(seedUrl, settings, {
				accept: "text/html,application/xhtml+xml;q=0.9",
			});
		}
		const capture = {
			...(options.screenshot ? { screenshot: true } : {}),
			...(options.pdf ? { pdf: true } : {}),
		};
		const inspection = await inspect(item, settings, {
			chrome,
			extraction: {
				purpose: "read",
				...(fragment === undefined ? {} : { fragment }),
			},
			...(options.raw ? { keepRaw: true } : {}),
			...(Object.keys(capture).length ? { capture } : {}),
		});
		settings.signal?.throwIfAborted();
		const record = inspection.record;
		if (!record.ok)
			return {
				...record,
				contentTrust: "unverified_web",
				...(chrome.unavailable && record.failureKind === "app_shell"
					? {
							error: `${record.error}; Chrome unavailable: ${chrome.unavailable}`,
						}
					: {}),
			};
		if (section === undefined) return toPage(record, inspection);
		const selected = sectionMarkdown(record.markdown, section);
		if (selected === undefined)
			return {
				ok: false,
				url: record.url,
				finalUrl: record.finalUrl,
				status: record.status,
				source: record.source,
				wasSeed: true,
				redirects: record.redirects,
				fetchedAt: record.fetchedAt,
				error: `Section not found: ${section}`,
				failureKind: "extract",
				contentTrust: "unverified_web",
			};
		const { links, truncated } = markdownPublicLinks(selected, record.finalUrl);
		const narrowed = {
			...record,
			markdown: selected,
			contentHash: hashContent(selected),
			links,
		};
		delete narrowed.linksTruncated;
		if (truncated) narrowed.linksTruncated = true;
		return { ...toPage(narrowed, inspection), section };
	} finally {
		await closeChromeSession(chrome);
	}
}

// Fetches a URL unless discovery already did, extracts it, retries an
// unreadable page through its Markdown alternate, and renders app shells
// (or every page, with render "always") in local Chrome.
export async function inspect(
	item: DiscoveredUrl,
	settings: Settings,
	context: InspectContext,
): Promise<Inspection> {
	let result = item.fetched;
	const { cache } = context;
	if (!result && cache) {
		const fetched = await fetchCandidate(
			item,
			settings,
			{ gate: context.gate },
			(url) => cache.validators(url),
		);
		if (!isNotModified(fetched)) result = fetched;
		else {
			const reused = await revalidated(cache, fetched, item, context.filters);
			if (reused) return reused;
		}
	}
	// A page the cache could not give back is fetched in full.
	result ??= await fetchCandidate(item, settings, { gate: context.gate });
	const input: FetchedUrl = {
		source: item.source,
		...(item.wasSeed ? { wasSeed: true as const } : {}),
		result: context.filters
			? rejectFiltered(result, item.wasSeed === true, context.filters)
			: result,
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
	// A source this crawl read before, byte for byte, is not extracted again.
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
		const html = await fetchText(input.result.url, settings, {
			gate: context.gate,
		});
		if (html.ok && !isMarkdownLike(html)) {
			input.result = context.filters
				? rejectFiltered(html, item.wasSeed === true, context.filters)
				: html;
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
				gate: context.gate,
				alternateGate: context.alternateGate ?? context.gate,
				fallback: input.result,
			},
		);
		if (alternate !== input.result) {
			input.result = alternate;
			inspection = await read();
		}
	}
	if (inspection.reused) return inspection;
	if (input.result.ok) inspection.contentType = input.result.contentType;
	const wantsCapture = Boolean(
		context.capture?.screenshot || context.capture?.pdf,
	);
	const renderable =
		input.result.ok &&
		!input.result.document &&
		/html/i.test(input.result.contentType);
	// Chrome reads pages only when asked to (auto: app shells; always:
	// every page). A screenshot or PDF is itself a request for Chrome.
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
	if (wantsCapture) {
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
	return inspection;
}

// The cached page, as this run found it: its server says its source has
// not changed since the page was read.
async function revalidated(
	cache: PageCache,
	unchanged: NotModified,
	item: DiscoveredUrl,
	filters: InspectContext["filters"],
): Promise<Inspection | undefined> {
	const cached = await cache.revalidated(unchanged.finalUrl);
	if (!cached) return undefined;
	// Where it landed may be outside this crawl's filters.
	if (filters && !item.wasSeed && !pathAllowed(cached.page.finalUrl, filters))
		return undefined;
	return reused(cached, item, unchanged);
}

// The cached page read from the same bytes this response carries.
async function identical(
	cache: PageCache,
	result: FetchResult,
	item: DiscoveredUrl,
): Promise<Inspection | undefined> {
	if (!result.ok || !result.sourceHash) return undefined;
	const cached = await cache.identical(result.sourceUrl ?? result.finalUrl, {
		sourceHash: result.sourceHash,
		contentType: result.contentType,
	});
	return (
		cached &&
		reused(cached, item, {
			url: result.url,
			status: result.status,
			redirects: result.redirects ?? [],
			fetchedAt: result.fetchedAt ?? new Date().toISOString(),
			...(result.validators ? { validators: result.validators } : {}),
		})
	);
}

// A cached page, with what this run's fetch found: how it was reached,
// when, and the validators its server sent this time.
function reused(
	cached: CachedPage,
	item: DiscoveredUrl,
	fetch: Pick<NotModified, "url" | "redirects" | "fetchedAt"> & {
		status?: number;
		validators?: Validators;
	},
): Inspection {
	const { validators: _, ...kept } = cached.page;
	const page: Page = {
		...kept,
		url: fetch.url,
		...(fetch.status ? { status: fetch.status } : {}),
		source: item.source,
		...(item.wasSeed ? { wasSeed: true } : {}),
		redirects: fetch.redirects,
		fetchedAt: fetch.fetchedAt,
		...(fetch.validators ? { validators: fetch.validators } : {}),
	};
	// The page's links hold every link found on it.
	return {
		record: page,
		resources: { links: [], ...cached.resources },
		reused: page,
		contentType: cached.contentType,
	};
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
	const page: FetchedUrl = context.filters
		? {
				...input,
				result: rejectFiltered(
					rendered.result,
					input.wasSeed === true,
					context.filters,
				),
			}
		: { ...input, result: rendered.result };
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

export function toPage(
	record: Extract<PageRecord, { ok: true }>,
	inspection: Pick<Inspection, "raw" | "capture">,
): Page {
	const found = markdownImages(record.markdown, maxLinksPerPage + 1);
	const images = found.slice(0, maxLinksPerPage).flatMap((image) => {
		const resolved = publicHrefs([image.url], record.finalUrl, 1)[0];
		return resolved ? [{ url: resolved, alt: image.alt }] : [];
	});
	const page: Page = {
		...record,
		// Discovery keeps every link it can follow; a page lists only the
		// public ones, as it does its images, for readers that follow them.
		links: publicHrefs(record.links, record.finalUrl, maxLinksPerPage),
		contentTrust: "unverified_web",
		sections: sectionsOf(record.markdown),
		images,
	};
	if (found.length > maxLinksPerPage) page.imagesTruncated = true;
	if (inspection.capture?.warnings?.length)
		page.qualityReasons = [
			...record.qualityReasons,
			...inspection.capture.warnings,
		];
	if (inspection.raw !== undefined) page.raw = inspection.raw;
	if (inspection.capture?.screenshot)
		page.screenshot = inspection.capture.screenshot;
	if (inspection.capture?.pdf) page.pdf = inspection.capture.pdf;
	return page;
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

function validateSelection(section?: string, fragment?: string) {
	if (section !== undefined && fragment !== undefined)
		throw new InputError("--section and --fragment are mutually exclusive");
	if (
		fragment !== undefined &&
		(!fragment || fragment.length > 1024 || /[\s{}#<>"']/.test(fragment))
	)
		throw new InputError(
			"fragment must be an exact source ID without #, whitespace, quotes, or markup",
		);
	if (
		section !== undefined &&
		(!section || section.length > 1024 || /[\s{}#]/.test(section))
	)
		throw new InputError(
			"section must be a heading ID without # or whitespace",
		);
}
