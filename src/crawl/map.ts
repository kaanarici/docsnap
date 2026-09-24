import { candidateKey } from "../core/identity.ts";
import type { DiscoverySource } from "../core/types.ts";
import { startDiscovery } from "../discover/index.ts";
import { type CrawlOptions, resolveCrawlSettings } from "../settings.ts";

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
