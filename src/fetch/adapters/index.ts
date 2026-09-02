import type { FetchResult, PipelineConfig } from "../../core/types.ts";
import { doccAdapter } from "./docc.ts";
import { writersideAdapter } from "./writerside.ts";

export type AdapterContext = {
	config: PipelineConfig;
	userAgent: string;
	cookie?: string;
	allowUrl?: (url: string) => boolean | Promise<boolean>;
	signal?: AbortSignal;
};

// A site adapter recognizes one documentation generator from a fetched HTML
// page and replaces the result with something the extractor reads better:
// enriched HTML, or Markdown built from the generator's own data route.
export type SiteAdapter = {
	name: "writerside" | "docc";
	apply(
		result: FetchResult,
		context: AdapterContext,
	): Promise<FetchResult | undefined>;
};

const adapters: SiteAdapter[] = [writersideAdapter, doccAdapter];

export async function applyAdapters(
	result: FetchResult,
	context: AdapterContext,
): Promise<FetchResult> {
	if (
		!result.ok ||
		result.notModified ||
		result.document ||
		!/html/i.test(result.contentType)
	) {
		return result;
	}
	for (const adapter of adapters) {
		context.signal?.throwIfAborted();
		const replaced = await adapter.apply(result, context);
		if (replaced) return { ...replaced, adapter: adapter.name };
	}
	return result;
}
