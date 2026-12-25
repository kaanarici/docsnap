import type { CaptureKind, Page, PageResources, Validators } from "./types.ts";

// A page an earlier crawl read, without what belongs to that run: how it
// was found and when. Its links include every link discovery found on it;
// resources keep the rest. A plugin's page drew on other requests, a page
// a plugin failed on should meet that plugin again, and a crawl selects no
// fragments, so none of them is ever cached.
export type CachedPage = {
	page: Omit<
		Page,
		| "source"
		| "wasSeed"
		| "fetchedAt"
		| "raw"
		| CaptureKind
		| "section"
		| "plugin"
		| "pluginFailures"
		| "selection"
	>;
	resources: Pick<PageResources, "next" | "truncated">;
	// The content type of the response the page was read from.
	contentType: string;
};

// The bytes a page was read from, as its sourceHash and content type name
// them.
export type SourceIdentity = { sourceHash: string; contentType: string };

// Pages an earlier crawl read, for one extraction setup. A crawl asks each
// page's server whether it changed since, reuses the pages that did not,
// and stores every page it reads.
export type PageCache = {
	// The pages the folder holds, by URL, with their contentHash.
	readonly pages: ReadonlyMap<string, string>;
	// Says one of those pages is gone, and the URL of the page that took its
	// place, if one did. A page the crawl neither reads nor says this about
	// may still exist, so the folder keeps it.
	gone(url: string, movedTo?: string): void;
	// The validators of the response a cached page was read from.
	validators(url: string): Validators | undefined;
	// The cached page read from url, whose server says it has not changed
	// since the validators.
	revalidated(url: string): Promise<CachedPage | undefined>;
	// The cached page read from url, if it was read from these same bytes.
	identical(
		url: string,
		source: SourceIdentity,
	): Promise<CachedPage | undefined>;
	store(page: CachedPage): Promise<void>;
};

// Opens the cache for pages extracted the way extraction describes: DocSnap
// and extractor versions and the settings that change what a page yields.
export type OpenPageCache = (extraction: string) => Promise<PageCache>;
