import type { CachedPage, OpenPageCache, PageCache } from "../core/cache.ts";
import { identityKeys } from "../core/identity.ts";
import type {
	CrawlSettings,
	DiscoveredUrl,
	FailureKind,
	Page,
	PageFailure,
	PageResources,
	ReadResult,
} from "../core/types.ts";
import { type DiscoverySession, startDiscovery } from "../discover/index.ts";
import { extractionIdentity } from "../extract/versions.ts";
import { laterRetry } from "../fetch/retry.ts";
import { loadedRobots, resourceAllowed } from "../fetch/robots.ts";
import { inspect } from "../read/inspect.ts";
import { type Inspection, toPage } from "../read/page.ts";
import {
	type ChromeSummary,
	chromeSummary,
	closeChromeSession,
	crawlChromeBudgetMs,
	createChromeSession,
} from "../render/session.ts";
import { type CrawlOptions, resolveCrawlSettings } from "../settings.ts";
import { crawlQueue } from "./queue.ts";

export type CrawlSummary = {
	seedUrl: string;
	// The path prefix the crawl stayed under.
	scope: string;
	pages: number;
	// Pages whose server said they had not changed, reused from the cache.
	reused: number;
	failed: number;
	duplicates: number;
	byFailureKind: Partial<Record<FailureKind, number>>;
	// Every page in scope was reached and read without a transient failure.
	// Only a complete crawl may be trusted to show that a page is gone.
	complete: boolean;
	maxReached: boolean;
	discoveryTruncated: boolean;
	stopReason?: "rate_limited";
	retryAt?: string;
	// Why the URL the crawl started from could not be read.
	seedFailure?: { error: string; failureKind: FailureKind; status: number };
	// Set when the seed origin's robots.txt could not be read. Discovered
	// pages were then never tried, so the crawl cannot be complete.
	robots?: { origin: string; unavailable: string };
	render?: ChromeSummary;
};

// Pages arrive as they are read. Iterate to drive the crawl; summary settles
// when iteration ends.
export type CrawlRun = AsyncIterable<ReadResult> & {
	readonly settings: CrawlSettings;
	// Settles once discovery has read the seed, before any page arrives.
	readonly discovery: Promise<{ seed: string; scope: string }>;
	readonly summary: Promise<CrawlSummary>;
	// Before iterating: pages an earlier crawl read. The crawl asks their
	// servers whether they changed instead of downloading them again, and
	// stores every page it reads.
	useCache(open: OpenPageCache): void;
};

// Failures that say nothing about whether the page still exists.
const transientFailures = new Set<FailureKind>(["fetch", "timeout", "http"]);

export function crawl(url: string, options: CrawlOptions = {}): CrawlRun {
	const settings = resolveCrawlSettings(url, options);
	// Discovery starts now, so callers can place output before iterating.
	const session = startDiscovery(settings);
	const discovery = session.then(({ seed, scope }) => ({ seed, scope }));
	discovery.catch(() => {});
	let settle: (summary: CrawlSummary) => void = () => {};
	let fail: (error: unknown) => void = () => {};
	const summary = new Promise<CrawlSummary>((resolve, reject) => {
		settle = resolve;
		fail = reject;
	});
	summary.catch(() => {});
	let openCache: OpenPageCache | undefined;
	const pages = (async function* () {
		let settled = false;
		try {
			const cache = await openCache?.(extractionIdentity(settings));
			settle(yield* run(settings, await session, cache));
			settled = true;
		} catch (error) {
			settled = true;
			fail(error);
			throw error;
		} finally {
			// Iteration abandoned early: the crawl never finished.
			if (!settled)
				fail(new Error("Crawl iteration stopped before the crawl finished"));
		}
	})();
	return {
		settings,
		discovery,
		summary,
		useCache: (open) => {
			openCache = open;
		},
		[Symbol.asyncIterator]: () => pages,
	};
}

// Reads pages as the queue releases them, up to the concurrency and the
// page limit, and yields each one as it settles.
async function* run(
	settings: CrawlSettings,
	session: DiscoverySession,
	cache: PageCache | undefined,
): AsyncGenerator<ReadResult, CrawlSummary> {
	const chrome = createChromeSession(
		crawlChromeBudgetMs(settings, Math.min(settings.max, 100)),
	);
	const gate = (url: string) => resourceAllowed(url, settings);
	const queue = crawlQueue(session.frontier, settings.perOrigin);
	const captured = new Set<string>();
	const summary: CrawlSummary = {
		seedUrl: settings.seedUrl,
		scope: session.scope,
		pages: 0,
		reused: 0,
		failed: 0,
		duplicates: 0,
		byFailureKind: {},
		complete: false,
		maxReached: false,
		discoveryTruncated: false,
	};
	let transient = false;
	type Done = { id: number; item: DiscoveredUrl; inspection: Inspection };
	const active = new Map<number, Promise<Done>>();
	let nextId = 0;
	const startReads = () => {
		while (
			active.size < settings.concurrency &&
			summary.pages + active.size < settings.max
		) {
			const item = queue.next();
			if (!item) return;
			const id = nextId++;
			const task = inspect(item, settings, {
				chrome,
				...(item.wasSeed ? {} : { gate }),
				alternateGate: gate,
				filters: settings,
				extraction: { purpose: "crawl" },
				...(cache ? { cache } : {}),
			}).then((inspection) => ({ id, item, inspection }));
			active.set(id, task);
		}
	};
	// What a read yields: its failure, counted; its page, unless another URL
	// already led to it; or nothing.
	const settle = async (
		item: DiscoveredUrl,
		inspection: Inspection,
	): Promise<ReadResult | undefined> => {
		const { record, resources } = inspection;
		if (!record.ok) {
			countFailure(summary, record, item.wasSeed === true);
			if (record.status === 429) queue.rateLimited(item);
			if (transientFailures.has(record.failureKind)) transient = true;
			return { ...record, contentTrust: "unverified_web" };
		}
		const keys = identityKeys(record);
		if (keys.some((key) => captured.has(key))) {
			summary.duplicates++;
			return undefined;
		}
		for (const key of keys) captured.add(key);
		summary.pages++;
		if (inspection.reused) summary.reused++;
		const page = inspection.reused ?? toPage(record, inspection);
		if (cache && inspection.contentType && cacheable(page))
			await cache.store(cachedPage(page, resources, inspection.contentType));
		return page;
	};

	try {
		for (;;) {
			settings.signal?.throwIfAborted();
			startReads();
			if (active.size === 0) {
				if (!session.pending) break;
				await session.pending;
				delete session.pending;
				continue;
			}
			const { id, item, inspection } = await Promise.race(active.values());
			active.delete(id);
			queue.finished(item);
			follow(session, inspection);
			summary.discoveryTruncated ||= Boolean(inspection.resources.truncated);
			const result = await settle(item, inspection);
			if (result) yield result;
		}
	} finally {
		// Abandoned iteration: let in-flight reads finish before Chrome closes.
		await Promise.allSettled(active.values());
		await closeChromeSession(chrome);
	}
	const exhausted = queue.exhausted();
	const origin = new URL(session.seed).origin;
	const robots = await loadedRobots(origin, settings);
	if (robots?.unavailable)
		summary.robots = { origin, unavailable: robots.unavailable };
	// The limit matters only if it left pages unread.
	summary.maxReached = !exhausted && summary.pages >= settings.max;
	summary.discoveryTruncated ||= session.frontier.truncated;
	const render = chromeSummary(chrome);
	if (render) summary.render = render;
	summary.complete =
		exhausted &&
		!summary.discoveryTruncated &&
		!summary.stopReason &&
		!summary.robots &&
		!transient &&
		!queue.skipped &&
		!render?.truncated &&
		!render?.unavailable;
	return summary;
}

// Feeds the links a read found to discovery: the page's own, what else the
// response linked to, and its rel=next page.
function follow(session: DiscoverySession, inspection: Inspection) {
	const { record, resources } = inspection;
	if (record.ok) session.frontier.observeLinks(record.finalUrl, record.links);
	session.frontier.observeLinks(record.finalUrl, resources.links);
	if (resources.next)
		session.frontier.observeLinks(record.finalUrl, [resources.next]);
}

// Counts a failure, and what it says about the crawl: why its seed could
// not be read, and until when a site asked for no more requests.
function countFailure(
	summary: CrawlSummary,
	record: PageFailure,
	wasSeed: boolean,
) {
	const { error, failureKind, status } = record;
	if (wasSeed) summary.seedFailure ??= { error, failureKind, status };
	if (status === 429) {
		summary.stopReason = "rate_limited";
		const retryAt = laterRetry(summary.retryAt, record.retryAt);
		if (retryAt) summary.retryAt = retryAt;
	}
	summary.failed++;
	summary.byFailureKind[failureKind] =
		(summary.byFailureKind[failureKind] ?? 0) + 1;
}

// A page one response made can be reused while that response is unchanged;
// a Chrome render or a plugin's page drew on other requests.
function cacheable(page: Page) {
	return page.byteSource !== "chrome" && page.plugin === undefined;
}

// The page without what belongs to this run, or to a read's captures.
function cachedPage(
	page: Page,
	resources: PageResources,
	contentType: string,
): CachedPage {
	const {
		source: _,
		wasSeed: __,
		fetchedAt: ___,
		raw: ____,
		screenshot: _____,
		pdf: ______,
		section: _______,
		...kept
	} = page;
	const { next, truncated } = resources;
	return {
		page: kept,
		resources: {
			...(next ? { next } : {}),
			...(truncated ? { truncated } : {}),
		},
		contentType,
	};
}
