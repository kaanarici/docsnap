import { parseHTML as parseWithLinkedom } from "linkedom";
import { candidateKey } from "./core/identity.ts";
import {
	type CrawlOptions,
	type FetchOptions,
	resolveCrawlSettings,
	resolveSettings,
} from "./core/settings.ts";
import type { DiscoverySource, FetchResult } from "./core/types.ts";
import { startDiscovery } from "./discover/index.ts";
import { fetchText } from "./fetch/fetcher.ts";

export type {
	ArchiveOptions,
	ArchiveResult,
	ArchiveRun,
	HistoryEntry,
} from "./archive/archive.ts";
export { archive, at, history } from "./archive/archive.ts";
export type { CalendarEntry, ScheduleWhen } from "./archive/calendar.ts";
export type {
	CommandResult,
	Launchctl,
	LaunchdOptions,
	ScheduledArchive,
	ScheduleList,
	ScheduleOptions,
	SchedulePlan,
	ScheduleRef,
	ScheduleStatus,
} from "./archive/schedule.ts";
export {
	addSchedule,
	listSchedules,
	planSchedule,
	removeSchedule,
	runScheduleNow,
} from "./archive/schedule.ts";
export { InputError } from "./core/errors.ts";
export type { CrawlOptions, FetchOptions } from "./core/settings.ts";
export { defaultPlugins } from "./core/settings.ts";
export type {
	FailureKind,
	FetchResult,
	FragmentSelection,
	Image,
	Page,
	PageSection,
	Plugin,
	PluginContext,
	PluginPage,
	ReadFailure,
	ReadResult,
	RenderMode,
} from "./core/types.ts";
export type { CrawlRun, CrawlSummary } from "./crawl.ts";
export { crawl } from "./crawl.ts";
export type { ReadOptions } from "./read.ts";
export { read } from "./read.ts";
export type { FolderOptions, FolderSummary } from "./write/folder.ts";
export { writeFolder } from "./write/folder.ts";
export type { Format } from "./write/formats.ts";
export {
	formats,
	markdownTables,
	pageJson,
	plainText,
	render,
} from "./write/formats.ts";

export type MapResult = {
	seed: string;
	scope: string;
	urls: Array<{ url: string; source: DiscoverySource }>;
	truncated: boolean;
};

// The URLs a crawl starts from: the seed, its llms.txt and sitemap
// entries, and the seed page's links, without reading any of them.
export async function map(
	url: string,
	options: CrawlOptions = {},
): Promise<MapResult> {
	const settings = resolveCrawlSettings(url, options);
	const session = await startDiscovery(settings);
	await session.pending;
	const urls: MapResult["urls"] = [];
	// One entry per page: a page listed as page.md and as page/ appears once,
	// in the form a crawl would fetch first.
	const seen = new Set<string>();
	// One more page than the limit shows the limit cut the list short.
	let more = false;
	for (
		let batch = session.frontier.take(256);
		batch.length && !more;
		batch = session.frontier.take(256)
	) {
		for (const item of batch) {
			const key = candidateKey(item.url);
			if (seen.has(key)) continue;
			seen.add(key);
			if (urls.length === settings.max) {
				more = true;
				break;
			}
			urls.push({ url: item.url, source: item.source });
		}
	}
	return {
		seed: session.seed,
		scope: session.scope,
		urls,
		truncated: more || session.frontier.truncated,
	};
}

// A raw fetch with every public-network safety check: the building block for
// a custom scraper that wants bytes, not Markdown.
export function fetchUrl(
	url: string,
	options: FetchOptions & { accept?: string } = {},
): Promise<FetchResult> {
	const { accept, ...rest } = options;
	return fetchText(url, resolveSettings(rest), accept ? { accept } : {});
}

// A DOM for HTML a scraper fetched itself, from the parser DocSnap reads
// pages with. It is bundled, so the types are DocSnap's own.
export function parseHTML(html: string): {
	document: Document;
	window: Window;
} {
	const { document, window } = parseWithLinkedom(html);
	return {
		document: document as unknown as Document,
		window: window as unknown as Window,
	};
}
