import { candidateKey, identityKeys } from "../core/identity.ts";
import type {
	CachedPage,
	CrawlSettings,
	DiscoveredUrl,
	FailureKind,
	OpenPageCache,
	Page,
	PageCache,
	PageResources,
	ReadResult,
} from "../core/types.ts";
import { type DiscoverySession, startDiscovery } from "../discover/index.ts";
import { extractionIdentity } from "../extract/versions.ts";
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

async function* run(
	settings: CrawlSettings,
	session: DiscoverySession,
	cache: PageCache | undefined,
): AsyncGenerator<ReadResult, CrawlSummary> {
	const chrome = createChromeSession(
		crawlChromeBudgetMs(settings, Math.min(settings.max, 100)),
	);
	const gate = (url: string) => resourceAllowed(url, settings);
	const seen = new Set<string>();
	const captured = new Set<string>();
	const rateLimited = new Set<string>();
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
	const active = new Map<number, { origin: string; task: Promise<Done> }>();
	let nextId = 0;

	const originOf = (item: DiscoveredUrl) => new URL(item.url).origin;
	const busy = (origin: string) => {
		let count = 0;
		for (const entry of active.values()) if (entry.origin === origin) count++;
		return count >= settings.perOrigin;
	};
	// URLs whose origin is at its concurrency limit wait here, in order.
	const waiting: DiscoveredUrl[] = [];
	const nextUnseen = (): DiscoveredUrl | undefined => {
		for (;;) {
			const [item] = session.frontier.take(1);
			if (!item) return undefined;
			const key = candidateKey(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			if (!rateLimited.has(originOf(item))) return item;
			transient = true;
		}
	};
	const takeNext = (): DiscoveredUrl | undefined => {
		for (let index = 0; index < waiting.length; ) {
			const item = waiting[index]!;
			// A rate-limited origin gets no new requests, queued or not.
			if (rateLimited.has(originOf(item))) {
				waiting.splice(index, 1);
				transient = true;
			} else if (!busy(originOf(item))) return waiting.splice(index, 1)[0];
			else index++;
		}
		for (let item = nextUnseen(); item; item = nextUnseen()) {
			if (!busy(originOf(item))) return item;
			waiting.push(item);
		}
		return undefined;
	};
	const start = (item: DiscoveredUrl) => {
		const id = nextId++;
		const task = inspect(item, settings, {
			chrome,
			...(item.wasSeed ? {} : { gate }),
			alternateGate: gate,
			filters: settings,
			extraction: { purpose: "crawl" },
			...(cache ? { cache } : {}),
		}).then((inspection) => ({ id, item, inspection }));
		active.set(id, { origin: originOf(item), task });
	};

	try {
		for (;;) {
			settings.signal?.throwIfAborted();
			while (
				active.size < settings.concurrency &&
				summary.pages + active.size < settings.max
			) {
				const item = takeNext();
				if (!item) break;
				start(item);
			}
			if (active.size === 0) {
				if (!session.pending) break;
				await session.pending;
				delete session.pending;
				continue;
			}
			const { id, item, inspection } = await Promise.race(
				[...active.values()].map((entry) => entry.task),
			);
			active.delete(id);
			const { record, resources } = inspection;
			if (record.ok)
				session.frontier.observeLinks(record.finalUrl, record.links);
			session.frontier.observeLinks(record.finalUrl, resources.links);
			if (resources.next)
				session.frontier.observeLinks(record.finalUrl, [resources.next]);
			summary.discoveryTruncated ||= Boolean(resources.truncated);
			if (!record.ok) {
				if (item.wasSeed)
					summary.seedFailure ??= {
						error: record.error,
						failureKind: record.failureKind,
						status: record.status,
					};
				if (record.status === 429) {
					rateLimited.add(originOf(item));
					summary.stopReason = "rate_limited";
					if (
						record.retryAt &&
						(!summary.retryAt ||
							Date.parse(record.retryAt) > Date.parse(summary.retryAt))
					)
						summary.retryAt = record.retryAt;
				}
				if (transientFailures.has(record.failureKind)) transient = true;
				summary.failed++;
				summary.byFailureKind[record.failureKind] =
					(summary.byFailureKind[record.failureKind] ?? 0) + 1;
				yield { ...record, contentTrust: "unverified_web" };
				continue;
			}
			const keys = identityKeys(record);
			if (keys.some((key) => captured.has(key))) {
				summary.duplicates++;
				continue;
			}
			for (const key of keys) captured.add(key);
			summary.pages++;
			if (inspection.reused) summary.reused++;
			const page = inspection.reused ?? toPage(record, inspection);
			if (cache && inspection.contentType && cacheable(page))
				await cache.store(cachedPage(page, resources, inspection.contentType));
			yield page;
		}
	} finally {
		// Abandoned iteration: let in-flight reads finish before Chrome closes.
		await Promise.allSettled([...active.values()].map((entry) => entry.task));
		await closeChromeSession(chrome);
	}
	const exhausted = waiting.length === 0 && nextUnseen() === undefined;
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
		!render?.truncated &&
		!render?.unavailable;
	return summary;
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
