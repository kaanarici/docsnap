import type { CachedPage, PageCache } from "../core/cache.ts";
import type {
	CrawlSettings,
	DiscoveredUrl,
	FetchResult,
	NotModified,
	Page,
	Validators,
} from "../core/types.ts";
import { pathAllowed } from "../discover/scope.ts";
import type { Inspection } from "./page.ts";

// A crawl reuses a page it read before when the page's server says it has
// not changed, or sends the same bytes again.

// The cached page, as this run found it: its server says its source has
// not changed since the page was read.
export async function revalidated(
	cache: PageCache,
	unchanged: NotModified,
	item: DiscoveredUrl,
	filters: Pick<CrawlSettings, "include" | "exclude"> | undefined,
): Promise<Inspection | undefined> {
	const cached = await cache.revalidated(unchanged.finalUrl);
	if (!cached) return undefined;
	// Where it landed may be outside this crawl's filters.
	if (filters && !item.wasSeed && !pathAllowed(cached.page.finalUrl, filters))
		return undefined;
	return reused(cached, item, unchanged);
}

// The cached page read from the same bytes this response carries.
export async function identical(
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
