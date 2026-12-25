import type { OpenPageCache, PageCache } from "../core/cache.ts";
import { candidateKey, identityKeys } from "../core/identity.ts";
import type {
	CrawlSettings,
	DiscoveredUrl,
	FailureKind,
	Page,
	PageFailure,
	ReadResult,
} from "../core/types.ts";
import { type DiscoverySession, startDiscovery } from "../discover/index.ts";
import { pathAllowed } from "../discover/scope.ts";
import { extractionIdentity } from "../extract/versions.ts";
import { laterRetry } from "../fetch/retry.ts";
import { loadedRobots, resourceAllowed } from "../fetch/robots.ts";
import { inspect } from "../read/inspect.ts";
import { type Inspection, toPage } from "../read/page.ts";
import {
	type ChromeSession,
	type ChromeSummary,
	chromeSummary,
	closeChromeSession,
	crawlChromeBudgetMs,
	createChromeSession,
} from "../render/session.ts";
import { type CrawlOptions, resolveCrawlSettings } from "../settings.ts";
import { type CrawlQueue, crawlQueue } from "./queue.ts";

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
	complete: boolean;
	maxReached: boolean;
	discoveryTruncated: boolean;
	// Set when a site rate-limited the crawl: it got no more requests, and
	// it may have named when to come back.
	rateLimited?: { retryAt?: string };
	// Why the URL the crawl started from could not be read.
	seedFailure?: { error: string; failureKind: FailureKind; status: number };
	// Set when the seed origin's robots.txt could not be read. Discovered
	// pages were then never tried, so the crawl cannot be complete.
	robots?: { origin: string; unavailable: string };
	// How many pages each plugin threw on; they were read without it.
	pluginFailures?: Record<string, number>;
	render?: ChromeSummary;
};

// A crawl reads its pages once, as the run is iterated or through pages(),
// which can read them with a cache. summary settles when that reading ends.
export type CrawlRun = AsyncIterable<ReadResult> & {
	readonly settings: CrawlSettings;
	// Settles once discovery has read the seed, before any page arrives.
	readonly discovery: Promise<{ seed: string; scope: string }>;
	readonly summary: Promise<CrawlSummary>;
	// The pages, read with a cache of pages an earlier crawl read: the crawl
	// asks their servers whether they changed instead of downloading them
	// again, and stores every page it reads.
	pages(options?: { cache?: OpenPageCache }): AsyncGenerator<ReadResult, void>;
};

// Failures that say nothing about whether the page still exists.
const transientFailures = new Set<FailureKind>(["fetch", "timeout", "http"]);

export function crawl(url: string, options: CrawlOptions = {}): CrawlRun {
	const settings = resolveCrawlSettings(url, options);
	// Discovery starts now, so callers can place output before the pages
	// arrive.
	const session = startDiscovery(settings);
	const discovery = session.then(({ seed, scope }) => ({ seed, scope }));
	// Reading the pages throws what a failed discovery rejects with, so a
	// caller that reads them need not await this.
	discovery.catch(() => {});
	const summary = Promise.withResolvers<CrawlSummary>();
	// The summary rejects when the pages stop before the end: with what
	// reading them threw, or because the caller stopped reading. A caller
	// that only reads the pages need not await it, so its rejection must not
	// go unhandled; awaiting the summary still rejects.
	summary.promise.catch(() => {});
	let taken = false;
	const take = (open?: OpenPageCache) => {
		if (taken) throw new Error("A crawl reads its pages once");
		taken = true;
		return readRun(settings, session, open, summary);
	};
	return {
		settings,
		discovery,
		summary: summary.promise,
		pages: ({ cache } = {}) => take(cache),
		[Symbol.asyncIterator]: () => take(),
	};
}

// The crawl's pages, read with the cache open gives, if any, and the
// summary settled when they end. The cache opens once discovery has found
// the seed, before any page is read.
async function* readRun(
	settings: CrawlSettings,
	session: Promise<DiscoverySession>,
	open: OpenPageCache | undefined,
	summary: {
		resolve(summary: CrawlSummary): void;
		reject(error: unknown): void;
	},
): AsyncGenerator<ReadResult, void> {
	try {
		const discovered = await session;
		const cache = await open?.(extractionIdentity(settings));
		summary.resolve(yield* readPages(settings, discovered, cache));
	} catch (error) {
		summary.reject(error);
		throw error;
	} finally {
		// Settled already, unless iteration was abandoned before the end.
		summary.reject(
			new Error("Crawl iteration stopped before the crawl finished"),
		);
	}
}

// What a crawl run keeps while it reads: its settings and discovery, the
// reads in flight, what it has captured, and its running summary.
type Crawl = {
	settings: CrawlSettings;
	session: DiscoverySession;
	cache: PageCache | undefined;
	chrome: ChromeSession;
	queue: CrawlQueue;
	// Reads in flight, by the order they started in.
	active: Map<number, Promise<Read>>;
	started: number;
	// The page each identity key was captured as, by its URL.
	captured: Map<string, string>;
	// URLs asked for, and where they led.
	reached: Set<string>;
	// Whether the folder's pages discovery missed have been asked for.
	revisited: boolean;
	summary: CrawlSummary;
	// A failure that says nothing about whether its page still exists.
	transient: boolean;
	// Sitemap URLs discovery is still reading, until the crawl has them.
	pending: Promise<void> | undefined;
};
type Read = { id: number; item: DiscoveredUrl; inspection: Inspection };

// Reads pages as the queue releases them, up to the concurrency and the
// page limit, and yields each one as it settles.
async function* readPages(
	settings: CrawlSettings,
	session: DiscoverySession,
	cache: PageCache | undefined,
): AsyncGenerator<ReadResult, CrawlSummary> {
	const crawl: Crawl = {
		settings,
		session,
		cache,
		chrome: createChromeSession(
			crawlChromeBudgetMs(settings, Math.min(settings.max, 100)),
		),
		queue: crawlQueue(
			session.frontier,
			settings.perOrigin,
			settings.concurrency,
		),
		active: new Map(),
		started: 0,
		captured: new Map(),
		reached: new Set(),
		revisited: false,
		summary: {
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
		},
		transient: false,
		pending: session.pending,
	};
	const { active, queue, summary } = crawl;
	try {
		for (;;) {
			settings.signal?.throwIfAborted();
			startReads(crawl);
			if (active.size === 0) {
				if (crawl.pending) {
					await crawl.pending;
					crawl.pending = undefined;
				} else if (!(await revisit(crawl))) break;
				continue;
			}
			const { id, item, inspection } = await Promise.race(active.values());
			active.delete(id);
			queue.finished(item);
			follow(session, inspection);
			summary.discoveryTruncated ||= Boolean(inspection.resources.truncated);
			const result = await settleRead(crawl, item, inspection);
			if (result) yield result;
		}
	} finally {
		// Abandoned iteration: let in-flight reads finish before Chrome closes.
		await Promise.allSettled(active.values());
		await closeChromeSession(crawl.chrome);
	}
	return finish(crawl);
}

// Starts reads until the concurrency or the page limit is reached, or the
// queue has nothing that may start now.
function startReads(crawl: Crawl) {
	const { settings, active, summary, queue, cache, chrome } = crawl;
	const gate = (url: string) => resourceAllowed(url, settings);
	while (
		active.size < settings.concurrency &&
		summary.pages + active.size < settings.max
	) {
		const item = queue.next();
		if (!item) return;
		const id = crawl.started++;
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
}

// Asks for the pages the folder holds that this crawl did not come across: a
// link that is gone does not mean its page is. An incomplete crawl removes
// nothing, so it need not ask, and robots.txt may close a page to it.
// Returns whether there was any to ask for.
async function revisit(crawl: Crawl): Promise<boolean> {
	const { cache, queue, reached, settings } = crawl;
	if (crawl.revisited || !cache || !(await complete(crawl))) return false;
	crawl.revisited = true;
	const missed: DiscoveredUrl[] = [];
	for (const url of cache.pages.keys()) {
		if (!pathAllowed(url, settings)) cache.gone(url);
		else if (!reached.has(url) && (await resourceAllowed(url, settings)))
			missed.push({ url, source: "revisit" });
	}
	queue.revisit(missed);
	return missed.length > 0;
}

// Tells the folder what a read says about a page it holds, at the URL the
// read asked for or the one it led to. The page is gone when that URL says
// so itself, or leads for good to one that does. It has moved when its URL
// leads for good to another page, or to one with the same content, and when
// the crawl read it under another URL. Anything else, such as a login page
// or a blank one, does not say whether the page still exists.
function settleEarlier(
	{ cache, captured }: Crawl,
	url: string,
	record: Inspection["record"],
) {
	const contentHash = cache?.pages.get(url);
	if (!cache || contentHash === undefined) return;
	const forGood =
		record.redirects.length > 0 &&
		record.redirects.every(
			({ type, status }) =>
				type === "refresh" || status === 301 || status === 308,
		);
	if (!record.ok) {
		if (
			record.failureKind === "not_found" &&
			(forGood || record.finalUrl === url)
		)
			cache.gone(url);
		return;
	}
	const read = identityKeys(record).map((key) => captured.get(key));
	const now = read.find((page) => page !== undefined) ?? record.finalUrl;
	const same =
		candidateKey(record.finalUrl) === candidateKey(url) ||
		record.contentHash === contentHash ||
		forGood;
	if (same && now !== url) cache.gone(url, now);
}

// What a read yields: its failure, counted; its page, unless another URL
// already led to it; or nothing.
async function settleRead(
	crawl: Crawl,
	item: DiscoveredUrl,
	inspection: Inspection,
): Promise<ReadResult | undefined> {
	const { summary, captured, reached, cache } = crawl;
	const { record, resources } = inspection;
	for (const url of new Set([item.url, record.finalUrl])) {
		reached.add(url);
		settleEarlier(crawl, url, record);
	}
	for (const { plugin } of record.pluginFailures ?? []) {
		summary.pluginFailures ??= {};
		summary.pluginFailures[plugin] = (summary.pluginFailures[plugin] ?? 0) + 1;
	}
	if (!record.ok) {
		countFailure(summary, record, item.wasSeed === true);
		if (record.status === 429) crawl.queue.rateLimited(item);
		if (transientFailures.has(record.failureKind)) crawl.transient = true;
		return { ...record, contentTrust: "unverified_web" };
	}
	const keys = identityKeys(record);
	if (keys.some((key) => captured.has(key))) {
		summary.duplicates++;
		return undefined;
	}
	for (const key of keys) captured.set(key, record.finalUrl);
	summary.pages++;
	if (inspection.reused) summary.reused++;
	const page = inspection.reused ?? toPage(record, inspection);
	if (cache && inspection.contentType && cacheable(page))
		await cache.store({
			page,
			resources,
			contentType: inspection.contentType,
		});
	return page;
}

// The summary, once every read has settled: whether the crawl reached
// everything it found, and what stopped it if not.
async function finish(crawl: Crawl): Promise<CrawlSummary> {
	const { settings, session, summary, queue } = crawl;
	const robots = await seedRobots(crawl);
	if (robots?.unavailable)
		summary.robots = {
			origin: new URL(session.seed).origin,
			unavailable: robots.unavailable,
		};
	// The limit matters only if it left pages unread.
	summary.maxReached = !queue.exhausted() && summary.pages >= settings.max;
	summary.discoveryTruncated ||= session.frontier.truncated;
	const render = chromeSummary(crawl.chrome);
	if (render) summary.render = render;
	summary.complete = await complete(crawl);
	return summary;
}

// Whether the crawl has read everything it found, and nothing kept it from
// finding or reading more.
async function complete(crawl: Crawl): Promise<boolean> {
	const { session, summary, queue } = crawl;
	const render = chromeSummary(crawl.chrome);
	return (
		queue.exhausted() &&
		!summary.discoveryTruncated &&
		!session.frontier.truncated &&
		!summary.rateLimited &&
		!(await seedRobots(crawl))?.unavailable &&
		!crawl.transient &&
		!queue.skipped &&
		!render?.truncated &&
		!render?.unavailable
	);
}

const seedRobots = ({ session, settings }: Crawl) =>
	loadedRobots(new URL(session.seed).origin, settings);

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
		const retryAt = laterRetry(summary.rateLimited?.retryAt, record.retryAt);
		summary.rateLimited = retryAt ? { retryAt } : {};
	}
	summary.failed++;
	summary.byFailureKind[failureKind] =
		(summary.byFailureKind[failureKind] ?? 0) + 1;
}

// A page one response made can be reused while that response is unchanged;
// a Chrome render or a plugin's page drew on other requests.
function cacheable(page: Page) {
	return (
		page.byteSource !== "chrome" &&
		page.plugin === undefined &&
		page.pluginFailures === undefined
	);
}
