import type {
	ConditionalRequest,
	DiscoveredUrl,
	PipelineConfig,
} from "../core/types.ts";
import { classifyDiscoveryResource } from "../core/url.ts";
import { fetchCandidate } from "../fetch/candidate.ts";
import type { Robots } from "./robots.ts";
import { normalizeDiscoveryResourceUrl, normalizeUrl } from "./url.ts";

export function seedInputUrl(raw: string) {
	const resource = classifyDiscoveryResource(raw);
	if (resource) return resource.url;
	const normalized = normalizeUrl(raw) ?? normalizeDiscoveryResourceUrl(raw);
	return normalized ? withRequestedSearch(raw, normalized) : raw;
}

// The supplied page is always attempted; robots.txt only gates the Markdown
// alternate docsnap chooses on its own.
export async function pageOnlyDiscovery(
	config: PipelineConfig,
	inputSeed: string,
	seedRobots: Robots,
	pageConditional?: ConditionalRequest,
): Promise<DiscoveredUrl[]> {
	const pageSeed = withRequestedSearch(config.seedUrl, inputSeed);
	const item: DiscoveredUrl = { url: pageSeed, source: "seed", wasSeed: true };
	const fetched = await fetchCandidate(
		item,
		config,
		pageConditional,
		undefined,
		(url) => seedRobots.allowed(url),
	);
	return [{ ...item, fetched }];
}

export function seedFirstCorpus(
	seed: DiscoveredUrl,
	corpus: DiscoveredUrl[],
	config: PipelineConfig,
	limit = config.max,
): DiscoveredUrl[] {
	const seedMetadata =
		seed.metadata ?? corpus.find((item) => item.url === seed.url)?.metadata;
	const first: DiscoveredUrl = { ...seed };
	if (seedMetadata) first.metadata = seedMetadata;
	const out: DiscoveredUrl[] = [first];
	const seen = new Set([seed.url]);
	for (const item of corpus) {
		if (seen.has(item.url)) continue;
		if (config.maxExplicit && out.length >= limit) break;
		seen.add(item.url);
		out.push(item);
	}
	return out;
}

export function withRequestedSearch(raw: string, normalized: string) {
	try {
		const requested = new URL(raw);
		if (!requested.search) return normalized;
		const seed = new URL(normalized);
		seed.search = requested.search;
		return seed.href;
	} catch {
		return normalized;
	}
}
