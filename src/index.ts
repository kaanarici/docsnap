import { parseHTML as parseWithLinkedom } from "linkedom";
import type { FetchResult } from "./core/types.ts";
import { fetchText } from "./fetch/fetcher.ts";
import { type FetchOptions, resolveSettings } from "./settings.ts";

export type {
	ArchiveOptions,
	ArchiveResult,
	ArchiveRun,
	HistoryEntry,
} from "./archive/archive.ts";
export { archive, at, history } from "./archive/archive.ts";
export type { ScheduleWhen } from "./command/args.ts";
export { InputError, type InputErrorCode } from "./core/errors.ts";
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
export type { CrawlRun, CrawlSummary } from "./crawl/crawl.ts";
export { crawl } from "./crawl/crawl.ts";
export { type MapResult, map } from "./crawl/map.ts";
export type { ReadOptions } from "./read/read.ts";
export { read } from "./read/read.ts";
export type { CalendarEntry } from "./schedule/calendar.ts";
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
} from "./schedule/launchd.ts";
export {
	addSchedule,
	listSchedules,
	planSchedule,
	removeSchedule,
	runScheduleNow,
} from "./schedule/launchd.ts";
export type { CrawlOptions, FetchOptions } from "./settings.ts";
export { defaultPlugins } from "./settings.ts";
export type { FolderOptions, FolderSummary } from "./write/folder.ts";
export { writeFolder } from "./write/folder.ts";
export type { Format, PageJson } from "./write/formats.ts";
export {
	formats,
	markdownTables,
	pageJson,
	plainText,
	render,
} from "./write/formats.ts";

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
	return { document, window };
}
